import { type Kysely, sql } from '@hozon/db'
import type { HubStore } from '@kumiai/hub-protocol'
import { toB64U } from '@sozai/codec'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { createHubStoreDefinition, getHubStore } from '../src/index.js'
import { createHubStore } from '../src/store.js'
import type { HubTables } from '../src/tables.js'
import { chainFixture, chainRotationsFixture, DID, rotationFixture } from './chainFixtures.js'
import { type Backend, backends, hubTables, icuBackend } from './databases.js'

const databases: Array<{ name: string; backend: Backend }> = backends().map((backend) => ({
  name: backend.name,
  backend,
}))
const icu = icuBackend()
if (icu != null) {
  databases.push({ name: 'postgres-icu', backend: icu })
}

function readWorkCounter(tables: Kysely<HubTables>) {
  const queries: Array<{
    sql: string
    parameters: ReadonlyArray<unknown>
    source: string
    rows: number
    explain(prefix: string): Promise<Array<unknown>>
  }> = []
  const selected = new WeakMap<object, (typeof queries)[number]>()
  const plugin: Parameters<Kysely<HubTables>['withPlugin']>[0] = {
    transformQuery({ node, queryId }) {
      if (node.kind === 'SelectQueryNode') {
        const compiled = tables.getExecutor().compileQuery(node, queryId)
        const query = {
          sql: compiled.sql,
          parameters: compiled.parameters,
          source: JSON.stringify(node.from),
          rows: 0,
          async explain(prefix: string) {
            const result = await tables.executeQuery({
              ...compiled,
              sql: `${prefix} ${compiled.sql}`,
            })
            return result.rows
          },
        }
        queries.push(query)
        selected.set(queryId, query)
      }
      return node
    },
    async transformResult({ queryId, result }) {
      const query = selected.get(queryId)
      if (query != null) query.rows = result.rows.length
      return result
    },
  }
  return { plugin, queries }
}

function normaliseSQL(value: string): string {
  return value
    .replaceAll('"', '')
    .replace(/\b\w+_(hub_[a-z_]+)/g, '$1')
    .toLowerCase()
}

function postgresPlanConditions({
  value,
  relation = '',
}: {
  value: unknown
  relation?: string
}): Array<{ relation: string; condition: string }> {
  if (value == null || typeof value !== 'object') return []
  const entries = Object.entries(value)
  const alias = entries.find(([key]) => key === 'Alias')?.[1]
  const ownRelation = typeof alias === 'string' ? normaliseSQL(alias) : relation
  return entries.flatMap(([key, child]) => {
    if (
      ['Index Cond', 'Recheck Cond', 'Filter', 'Join Filter', 'Hash Cond', 'Merge Cond'].includes(
        key,
      ) &&
      typeof child === 'string'
    ) {
      return [{ relation: ownRelation, condition: normaliseSQL(child) }]
    }
    return postgresPlanConditions({ value: child, relation: ownRelation })
  })
}

function rowCounter() {
  const tables = [
    'hub_chains',
    'hub_chain_proofs',
    'hub_chain_proof_nodes',
    'hub_chain_nodes',
    'hub_chain_heads',
  ]
  const counts = new Map<string, number>()
  const selected = new WeakMap<object, Array<string>>()
  const plugin: Parameters<Kysely<HubTables>['withPlugin']>[0] = {
    transformQuery({ node, queryId }) {
      if (node.kind === 'SelectQueryNode') {
        const encoded = JSON.stringify(node)
        selected.set(
          queryId,
          tables.filter((table) => encoded.includes(`${table}"`)),
        )
      }
      return node
    },
    async transformResult({ queryId, result }) {
      for (const table of selected.get(queryId) ?? []) {
        counts.set(table, (counts.get(table) ?? 0) + result.rows.length)
      }
      return result
    },
  }
  return { plugin, counts, rows: (table: string) => counts.get(table) ?? 0 }
}

describe.each(databases)('bounded chain reads ($name)', ({ name, backend }) => {
  afterEach(() => backend.cleanup())

  test('legacy unbound-only query excludes held rows before its limit', async () => {
    const db = await backend.open()
    db.register(createHubStoreDefinition())
    const store = await getHubStore(db)
    const tables = await hubTables(db)
    const { chain, root, topicIDs } = chainFixture()
    await store.registerChain({ chain, root })
    await store.recordProof({ chainID: chain.chainID, did: DID, nodeID: root.nodeID })
    const topicID = topicIDs[2]
    await store.bindTopics({ chainID: chain.chainID, did: DID, topicIDs: [topicID] })
    const recipientDID = 'did:key:recipient'
    await store.subscribe({
      subscriberDID: recipientDID,
      topicID,
      chain: { chainID: chain.chainID, kind: 'member' },
    })
    const rows = Array.from({ length: 120 }, (_, index) => ({
      sequence_id: String(index + 1).padStart(12, '0'),
      sender_did: DID,
      topic_id: topicID,
      payload: new Uint8Array([1]),
      stored_at: 1,
      retain: 'mailbox',
      node_id: root.nodeID,
    }))
    await tables.insertInto('hub_messages').values(rows).execute()
    await tables
      .insertInto('hub_deliveries')
      .values(rows.map(({ sequence_id }) => ({ sequence_id, recipient_did: recipientDID })))
      .execute()
    await tables.updateTable('hub_sequence').set({ counter: 120 }).where('id', '=', 0).execute()
    await store.subscribe({ subscriberDID: recipientDID, topicID: 'unbound' })
    const visible = await store.publish({
      senderDID: DID,
      topicID: 'unbound',
      payload: new Uint8Array([1]),
    })
    const counter = readWorkCounter(tables)
    const reader = createHubStore({ db: tables.withPlugin(counter.plugin), adapter: db.adapter })
    const page = await reader.fetch({ recipientDID, unboundOnly: true, limit: 50 })
    console.info('Legacy SQL work counts', {
      backend: name,
      held: 120,
      queries: counter.queries.length,
      loadedRows: counter.queries[0]?.rows,
    })
    expect(page.messages.map((message) => message.sequenceID)).toEqual([visible.sequenceID])
    expect(page.hasMore).toBeUndefined()
    expect(counter.queries).toHaveLength(1)
    expect(counter.queries[0]?.rows).toBe(1)
    expect(normaliseSQL(counter.queries[0]?.sql ?? '')).toContain(
      'hub_chain_bindings.topic_id is null',
    )
  })

  test('ordinary reads do not materialise trees or H', async () => {
    const db = await backend.open()
    db.register(createHubStoreDefinition())
    const tables = await hubTables(db)
    const setup = createHubStore({ db: tables, adapter: db.adapter })
    const counter = readWorkCounter(tables)
    const counts = new Map<string, number>()
    let heldNodeID: string | undefined
    let oldest: string | undefined
    const observations: Array<unknown> = []
    for await (const { chain, topicIDs, rotation, nodeCount } of chainRotationsFixture({
      store: setup,
      tables,
      signBulkNodes: false,
    })) {
      const chainID = chain.chainID
      const topicID = topicIDs[2]
      if (heldNodeID == null) {
        const root = await setup.getNode({ chainID, nodeID: chain.rootID })
        if (root == null) throw new Error('Missing root')
        const rootHead = await tables
          .selectFrom('hub_chain_heads')
          .select('seq')
          .where('chain_id', '=', chainID)
          .where('node_id', '=', root.nodeID)
          .executeTakeFirstOrThrow()
        const held = rotationFixture({ chain, parent: root, seed: 230, expectedHead: rootHead.seq })
        await setup.publish(held)
        heldNodeID = held.chain.child.nodeID
        await setup.subscribe({ subscriberDID: DID, topicID, chain: { chainID, kind: 'member' } })
      }
      const proof = await setup.getProof({ chainID, did: DID })
      const version = await setup.getChainVersion({ chainID })
      if (proof == null || version == null) throw new Error('Missing authority')
      expect(
        await tables
          .selectFrom('hub_chain_proof_nodes')
          .select('node_id')
          .where('chain_id', '=', chainID)
          .where('did', '=', DID)
          .execute(),
      ).toHaveLength(nodeCount)
      const { counter: start } = await tables
        .selectFrom('hub_sequence')
        .select('counter')
        .where('id', '=', 0)
        .executeTakeFirstOrThrow()
      const sequenceID = (offset: number) => String(start + offset).padStart(12, '0')
      const visible = Array.from({ length: 6 }, (_, index) => sequenceID(nodeCount + index + 1))
      oldest ??= visible[0]
      const rows = Array.from({ length: nodeCount + 6 }, (_, index) => ({
        sequence_id: sequenceID(index + 1),
        sender_did: DID,
        topic_id: topicID,
        payload: new Uint8Array([1]),
        stored_at: Math.floor(Date.now() / 1000),
        retain: 'log',
        node_id:
          index < nodeCount
            ? heldNodeID
            : index % 2 === nodeCount % 2
              ? rotation.chain.child.nodeID
              : chain.rootID,
      }))
      await tables.insertInto('hub_messages').values(rows).execute()
      await tables
        .insertInto('hub_deliveries')
        .values(rows.map((row) => ({ sequence_id: row.sequence_id, recipient_did: DID })))
        .execute()
      await tables
        .updateTable('hub_sequence')
        .set({ counter: start + rows.length })
        .where('id', '=', 0)
        .execute()
      const exactRemoved = sequenceID(nodeCount + 7)
      const unionRemoved = sequenceID(nodeCount + 8)
      await tables
        .insertInto('hub_node_removals')
        .values([
          {
            topic_id: topicID,
            node_id: rotation.chain.child.nodeID,
            removed_through: exactRemoved,
          },
          { topic_id: topicID, node_id: chain.rootID, removed_through: unionRemoved },
          { topic_id: topicID, node_id: heldNodeID, removed_through: sequenceID(nodeCount + 9) },
        ])
        .onConflict((oc) =>
          oc.columns(['topic_id', 'node_id']).doUpdateSet((eb) => ({
            removed_through: eb.ref('excluded.removed_through'),
          })),
        )
        .execute()
      await tables
        .updateTable('hub_sequence')
        .set({ counter: start + rows.length + 3 })
        .where('id', '=', 0)
        .execute()
      if (backend.name === 'postgres') {
        await sql`ANALYZE ${sql.table('hub_messages')}, ${sql.table('hub_deliveries')}, ${sql.table('hub_chain_proof_nodes')}, ${sql.table('hub_node_removals')}`.execute(
          tables,
        )
      }
      const expectView = { version, proof: { did: DID, revision: proof.revision } }
      const requestedLimit = 2
      for (const mode of ['union', 'exact', 'metadata', 'metadata-exact', 'pending']) {
        const reader: HubStore = createHubStore({
          db: tables.withPlugin(counter.plugin),
          adapter: db.adapter,
        })
        const view = vi.spyOn(reader, 'getChainView')
        for (const warmth of ['cold', 'warm']) {
          counter.queries.length = 0
          const exact = mode === 'exact' || mode === 'metadata-exact'
          const metadata = mode.startsWith('metadata')
          const read = {
            chainID,
            expect: expectView,
            ...(exact ? { node: rotation.chain.child.nodeID } : {}),
          }
          if (mode === 'pending') {
            const page = await reader.fetchPending({
              recipientDID: DID,
              chainID,
              expect: expectView,
              from: sequenceID(1),
              limit: requestedLimit,
            })
            expect(page.messages.map((message) => message.sequenceID)).toEqual(visible.slice(0, 2))
            expect(page).toMatchObject({ cursor: visible[1], hasMore: true })
          } else {
            const exactPage = await reader.fetchTopic({
              subscriberDID: DID,
              topicID,
              read,
              after: metadata ? (warmth === 'cold' ? exactRemoved : unionRemoved) : sequenceID(0),
              limit: metadata ? 0 : requestedLimit,
            })
            if (!metadata) expect(exactPage.messages).toHaveLength(requestedLimit)
            expect(exactPage.messages.map((message) => message.sequenceID)).toEqual(
              metadata ? [] : exact ? [visible[0], visible[2]] : visible.slice(0, 2),
            )
            expect(exactPage).toMatchObject({
              head: exact ? exactRemoved : unionRemoved,
              oldest: exact ? visible[0] : oldest,
              gap: !metadata || (warmth === 'cold' && !exact),
            })
          }
          const history = counter.queries.filter((query) =>
            query.source.includes('hub_chain_proof_nodes'),
          )
          const unboundedProofHistorySelects = history.filter(
            (query) => !/"node_id" = /.test(query.sql),
          ).length
          const perFrameProofQueries = Math.max(0, history.length - (exact ? 1 : 0))
          for (const query of history) {
            expect(query.rows).toBeLessThanOrEqual(1)
            expect(query.sql).toMatch(/"chain_id" = /)
            expect(query.sql).toMatch(/"did" = /)
          }
          const categories = {
            membership: history,
            bounds: counter.queries.filter(
              (query) => query.source.includes('hub_messages') && /select min\(/.test(query.sql),
            ),
            removals: counter.queries.filter((query) => query.source.includes('hub_node_removals')),
            page: counter.queries.filter(
              (query) => query.source.includes('hub_messages') && /order by/.test(query.sql),
            ),
            pending: counter.queries.filter((query) => query.source.includes('hub_deliveries')),
          }
          expect(categories.bounds).toHaveLength(mode === 'pending' ? 0 : 1)
          expect(categories.removals).toHaveLength(mode === 'pending' ? 0 : 1)
          expect(categories.page).toHaveLength(mode === 'pending' ? 0 : 1)
          expect(categories.pending).toHaveLength(mode === 'pending' ? 1 : 0)
          for (const query of [
            ...categories.bounds,
            ...categories.removals,
            ...categories.page,
            ...categories.pending,
          ]) {
            const sql = normaliseSQL(query.sql)
            expect(sql).toMatch(/from hub_chain_proof_nodes as p where p\.chain_id = /)
            expect(sql).toMatch(/and p\.did = /)
            const table = query.source.includes('hub_node_removals')
              ? 'hub_node_removals'
              : 'hub_messages'
            expect(sql).toContain(`and p.node_id = ${table}.node_id`)
            if (mode === 'pending') {
              expect(sql).toContain('p.chain_id = hub_chain_bindings.chain_id')
              expect(sql).toContain('p.did = hub_deliveries.recipient_did')
              expect(sql).toMatch(/hub_deliveries\.recipient_did = /)
            } else {
              expect(sql).toMatch(/(?:hub_messages\.)?topic_id = /)
              if (exact) expect(sql).toMatch(new RegExp(`and ${table}\\.node_id = [?$]`))
            }
          }
          expect(counter.queries.flatMap((query) => query.parameters).some(Array.isArray)).toBe(
            false,
          )
          const pageRows = counter.queries.findLast((query) =>
            query.source.includes(mode === 'pending' ? 'hub_deliveries' : 'hub_messages'),
          )?.rows
          expect(pageRows).toBeLessThanOrEqual(
            mode === 'pending' ? requestedLimit + 1 : metadata ? 0 : requestedLimit,
          )
          const authoritySummaryRows = counter.queries
            .filter((query) => query.source.includes('hub_chain_proofs'))
            .reduce((total, query) => total + query.rows, 0)
          const getChainViewCalls = view.mock.calls.length
          expect([getChainViewCalls, unboundedProofHistorySelects, perFrameProofQueries]).toEqual([
            0, 0, 0,
          ])
          expect(authoritySummaryRows).toBeLessThanOrEqual(1)
          expect(counter.queries.some((query) => query.source.includes('hub_chain_nodes'))).toBe(
            false,
          )
          const key = `${warmth}:${mode}`
          const queryCountAt10 = counts.get(key) ?? counter.queries.length
          counts.set(key, queryCountAt10)
          expect(counter.queries.length).toBe(queryCountAt10)
          if (nodeCount === 1000) {
            const queryCountAt1000 = counter.queries.length
            expect(queryCountAt1000).toBe(queryCountAt10)
            observations.push({ warmth, mode, queries: queryCountAt1000, authoritySummaryRows })
            if (warmth === 'cold' && !metadata) {
              const plans: Array<unknown> = []
              for (const [category, queries] of Object.entries(categories)) {
                for (const query of queries) {
                  const explained = await query.explain(
                    backend.name === 'node-sqlite' ? 'EXPLAIN QUERY PLAN' : 'EXPLAIN (FORMAT JSON)',
                  )
                  expect(explained.length).toBeGreaterThan(0)
                  if (backend.name === 'postgres') {
                    const conditions = postgresPlanConditions({ value: explained })
                    const access = (table: string) =>
                      conditions
                        .filter(
                          ({ relation, condition }) =>
                            relation === table || condition.includes(`${table}.`),
                        )
                        .map(({ condition }) => condition)
                        .join(' ')
                    const membership = `${access('p')} ${access('hub_chain_proof_nodes')}`
                    for (const column of ['chain_id', 'did', 'node_id']) {
                      expect(membership).toMatch(new RegExp(`\\b${column}\\s*=`))
                    }
                    if (category === 'page' && exact) {
                      expect(access('hub_messages')).toMatch(/\btopic_id\s*=/)
                      expect(access('hub_messages')).toMatch(/\bnode_id\s*=/)
                      expect(access('hub_messages')).toMatch(/\bsequence_id\s*>/)
                    }
                    if (category === 'pending') {
                      expect(access('hub_deliveries')).toMatch(/\brecipient_did\s*=/)
                    }
                  }
                  plans.push({ category, sql: query.sql, plan: explained })
                }
              }
              console.info('Bound read query plans', JSON.stringify({ backend: name, mode, plans }))
            }
          }
        }
      }
    }
    console.info('Bound read work counts', JSON.stringify(observations))
  })

  test.each(['member', 'commit'] as const)(
    'corrupt %s tags are excluded before pagination and metadata without extra queries',
    async (kind) => {
      const db = await backend.open()
      db.register(createHubStoreDefinition())
      const store = await getHubStore(db)
      const tables = await hubTables(db)
      const { chain, root, topicIDs } = chainFixture()
      const chainID = chain.chainID
      await store.registerChain({ chain, root })
      await store.recordProof({ chainID, did: DID, nodeID: root.nodeID })
      const topicID = kind === 'member' ? topicIDs[2] : chain.commitTopicID
      if (kind === 'member') await store.bindTopics({ chainID, did: DID, topicIDs: [topicID] })
      await store.subscribe({
        subscriberDID: 'did:key:recipient',
        topicID,
        chain: { chainID, kind },
      })
      await store.recordProof({ chainID, did: 'did:key:recipient', nodeID: root.nodeID })
      const ids: Array<string> = []
      for (let index = 0; index < 5; index++) {
        const published =
          kind === 'member'
            ? await store.publish({
                senderDID: DID,
                topicID,
                payload: new Uint8Array([index]),
                retain: 'log',
                chain: { chainID, kind: 'member', nodeID: root.nodeID },
              })
            : await store.publish(
                rotationFixture({
                  chain,
                  parent: root,
                  seed: 30 + index,
                  expectedHead: ids.at(-1) ?? null,
                }),
              )
        ids.push(published.sequenceID)
      }
      const proof = await store.getProof({ chainID, did: 'did:key:recipient' })
      const version = await store.getChainVersion({ chainID })
      if (proof == null || version == null) throw new Error('Missing reader authority')
      const expectView = { version, proof: { did: proof.did, revision: proof.revision } }
      let queries = 0
      const plugin: Parameters<Kysely<HubTables>['withPlugin']>[0] = {
        transformQuery({ node }) {
          if (node.kind === 'SelectQueryNode') queries++
          return node
        },
        async transformResult({ result }) {
          return result
        },
      }
      const reader = createHubStore({ db: tables.withPlugin(plugin), adapter: db.adapter })
      const params = {
        subscriberDID: proof.did,
        topicID,
        read: { chainID, expect: expectView },
        limit: 2,
      }
      await reader.fetchTopic(params)
      const baseline = queries
      for (const [index, tag] of [
        [0, null],
        [2, 'foreign-node'],
        [4, null],
      ] as const) {
        const id = ids[index]
        if (id == null) throw new Error('Missing corrupt fixture row')
        await tables
          .updateTable('hub_messages')
          .set({ node_id: tag })
          .where('sequence_id', '=', id)
          .execute()
      }
      queries = 0
      const result = await reader.fetchTopic(params)
      expect(queries).toBe(baseline)
      expect(result.messages.map((message) => message.sequenceID)).toEqual([ids[1], ids[3]])
      expect(result.oldest).toBe(ids[1])
      expect(result.head).toBe(kind === 'member' ? ids[3] : ids[4])
      expect(result.gap).toBe(false)
      const pending = await reader.fetchPending({
        recipientDID: proof.did,
        chainID,
        expect: expectView,
        limit: 1,
      })
      expect(pending.messages.map((message) => message.sequenceID)).toEqual([ids[1]])
      expect(pending).toMatchObject({ cursor: ids[1], hasMore: true })
      expect((await store.fetch({ recipientDID: proof.did })).messages).toHaveLength(5)
    },
  )

  test('member, rendezvous and rotation replay reads stay bounded as the chain grows', async () => {
    const db = await backend.open()
    db.register(createHubStoreDefinition())
    const tables = await hubTables(db)
    const counter = rowCounter()
    const setup = createHubStore({ db: tables, adapter: db.adapter })
    const store = createHubStore({ db: tables.withPlugin(counter.plugin), adapter: db.adapter })
    let checked = 0
    for await (const fixture of chainRotationsFixture({ store: setup, tables })) {
      const { chain, topicIDs, nodeCount, rotation, result } = fixture
      if ([10, 100, 1000].includes(nodeCount)) {
        const nodes = await tables
          .selectFrom('hub_chain_nodes')
          .select(['key', 'node_id'])
          .where('chain_id', '=', chain.chainID)
          .execute()
        expect(nodes).toHaveLength(nodeCount)
        expect(new Set(nodes.map((node) => toB64U(node.key))).size).toBe(nodeCount)
        expect((await setup.getProof({ chainID: chain.chainID, did: DID }))?.epochProven).toBe(true)
        counter.counts.clear()
        await store.publish({
          senderDID: DID,
          topicID: topicIDs[2],
          payload: new Uint8Array([1]),
          retain: 'log',
          chain: { kind: 'member', chainID: chain.chainID, nodeID: rotation.chain.child.nodeID },
        })
        expect(counter.rows('hub_chain_proofs')).toBe(0)
        expect(counter.rows('hub_chain_proof_nodes')).toBe(1)
        expect(counter.rows('hub_chains')).toBeLessThanOrEqual(1)
        expect.soft(counter.rows('hub_chain_nodes')).toBeLessThanOrEqual(1)
        expect.soft(counter.rows('hub_chain_heads')).toBe(0)
        counter.counts.clear()
        await store.publish({
          senderDID: DID,
          topicID: topicIDs[1],
          payload: new Uint8Array([2]),
          chain: { kind: 'rendezvous', chainID: chain.chainID },
        })
        expect(counter.rows('hub_chain_proofs')).toBe(1)
        expect(counter.rows('hub_chains')).toBeLessThanOrEqual(1)
        expect.soft(counter.rows('hub_chain_nodes')).toBe(0)
        expect.soft(counter.rows('hub_chain_heads')).toBe(0)
        checked++
      }
      if (nodeCount === 1000) {
        counter.counts.clear()
        expect(await store.publish(rotation)).toMatchObject({
          sequenceID: result.sequenceID,
          deduped: true,
        })
        expect.soft(counter.rows('hub_chain_nodes')).toBeLessThanOrEqual(2)
      }
    }
    expect(checked).toBe(3)
  }, 120_000)
})
