import type { Kysely } from '@hozon/db'
import { toB64U } from '@sozai/codec'
import { afterEach, describe, expect, inject, test } from 'vitest'

import { createHubStoreDefinition } from '../src/index.js'
import { createHubStore } from '../src/store.js'
import type { HubTables } from '../src/tables.js'
import { chainRotationsFixture, DID } from './chainFixtures.js'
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
        expect((await setup.getProof({ chainID: chain.chainID, did: DID }))?.latestNode).toBe(
          rotation.chain.child.nodeID,
        )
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
