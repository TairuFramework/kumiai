import type { Kysely } from '@hozon/db'
import { toB64U } from '@sozai/codec'
import { afterEach, describe, expect, inject, test } from 'vitest'

import { createHubStoreDefinition, getHubStore } from '../src/index.js'
import { createHubStore } from '../src/store.js'
import type { HubTables } from '../src/tables.js'
import { chainFixture, chainRotationsFixture, DID, rotationFixture } from './chainFixtures.js'
import { type Backend, backends, createPostgresBackend, hubTables } from './databases.js'

const icuURL = inject('postgresICUURL')
const databases: Array<{ name: string; backend: Backend }> = backends().map((backend) => ({
  name: backend.name,
  backend,
}))
if (icuURL != null) {
  databases.push({ name: 'postgres-icu', backend: createPostgresBackend(async () => icuURL) })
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

describe.each(databases)('bounded chain reads ($name)', ({ backend }) => {
  afterEach(() => backend.cleanup())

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
