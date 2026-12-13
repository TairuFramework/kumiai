import type { Kysely } from '@hozon/db'
import { afterEach, describe, expect, test } from 'vitest'

import { createHubStoreDefinition, getHubStore } from '../src/index.js'
import type { HubStoreOptions } from '../src/store.js'
import { createHubStore } from '../src/store.js'
import type { HubTables } from '../src/tables.js'
import { chainFixture, DID } from './chainFixtures.js'
import { backends, hubTables, icuBackend } from './databases.js'

const runners = backends()
const icu = icuBackend()
if (icu != null) runners.push(icu)

async function removals(tables: Kysely<HubTables>) {
  return await tables
    .selectFrom('hub_node_removals')
    .selectAll()
    .orderBy('removed_through')
    .execute()
}

describe.each(runners)('removed log frames ($name)', (backend) => {
  afterEach(() => backend.cleanup())

  async function setup(options: HubStoreOptions = {}) {
    const open = await backend.createReopenable()
    const db = open()
    const observerDB = open()
    observerDB.register(createHubStoreDefinition(options))
    await getHubStore(observerDB)
    db.register(createHubStoreDefinition(options))
    const store = await getHubStore(db)
    const tables = await hubTables(db)
    const observer = await hubTables(observerDB)
    const fixture = chainFixture()
    await store.registerChain(fixture)
    await store.recordProof({
      chainID: fixture.chain.chainID,
      did: DID,
      nodeID: fixture.root.nodeID,
    })
    const topicID = fixture.topicIDs[2]
    await store.bindTopics({ chainID: fixture.chain.chainID, did: DID, topicIDs: [topicID] })
    const chain = {
      chainID: fixture.chain.chainID,
      kind: 'member' as const,
      nodeID: fixture.root.nodeID,
    }
    await store.subscribe({ topicID, subscriberDID: 'did:key:bob', chain })
    const publish = (retain: 'log' | 'mailbox' = 'log') => {
      return store.publish({
        topicID,
        senderDID: DID,
        retain,
        payload: new Uint8Array([1]),
        chain,
      })
    }
    return {
      db,
      store,
      tables,
      observer,
      topicID,
      chainID: fixture.chain.chainID,
      nodeID: fixture.root.nodeID,
      publish,
    }
  }

  test.each(['trim', 'depth', 'purge'] as const)(
    'removal maximum updates are atomic and monotone (%s rollback)',
    async (operation) => {
      const { db, store, tables, observer, topicID, chainID, nodeID, publish } = await setup({
        maxDepth: 1,
      })
      const first = await publish()
      const before = await observer.selectFrom('hub_messages').selectAll().execute()
      const deliveries = await observer.selectFrom('hub_deliveries').selectAll().execute()
      expect(deliveries).toHaveLength(1)
      let wroteMaximum = false
      const failure = new Error('abort after watermark before deletion')
      const selected = new WeakSet<object>()
      const plugin: Parameters<Kysely<HubTables>['withPlugin']>[0] = {
        transformQuery({ node, queryId }) {
          if (node.kind === 'InsertQueryNode' && JSON.stringify(node).includes('hub_node_removals'))
            selected.add(queryId)
          if (node.kind === 'DeleteQueryNode' && JSON.stringify(node).includes('hub_deliveries')) {
            throw failure
          }
          return node
        },
        async transformResult({ queryId, result }) {
          if (selected.has(queryId)) wroteMaximum = true
          return result
        },
      }
      const target = createHubStore({
        db: tables.withPlugin(plugin),
        adapter: db.adapter,
        options: { maxDepth: 1 },
      })
      const attempt = () => {
        if (operation === 'trim') return target.trim({ topicID, before: '999999999999' })
        if (operation === 'purge') return target.purge({ olderThan: 0 })
        return target.publish({
          senderDID: DID,
          topicID,
          payload: new Uint8Array([2]),
          retain: 'log',
          publishID: 'rolled-back-depth',
          chain: { chainID, kind: 'member', nodeID },
        })
      }
      await expect(attempt()).rejects.toThrow(failure)
      expect(wroteMaximum).toBe(true)
      expect(await removals(observer)).toEqual([])
      expect(await observer.selectFrom('hub_messages').selectAll().execute()).toEqual(before)
      expect(await observer.selectFrom('hub_deliveries').selectAll().execute()).toEqual(deliveries)
      expect(await observer.selectFrom('hub_publish_ids').selectAll().execute()).toEqual([])
      if (operation === 'trim') await store.trim({ topicID, before: '999999999999' })
      else if (operation === 'purge') await store.purge({ olderThan: 0 })
      else await publish()
      expect(await removals(tables)).toEqual([
        { topic_id: topicID, node_id: nodeID, removed_through: first.sequenceID },
      ])
      expect(
        await tables
          .selectFrom('hub_messages')
          .select('sequence_id')
          .where('sequence_id', '=', first.sequenceID)
          .execute(),
      ).toEqual([])
    },
  )

  test.each(['trim', 'depth', 'purge'] as const)(
    '%s coalesces tagged log removals into permanent maxima',
    async (operation) => {
      const now = 1_800_000_000_000
      const { store, tables, topicID, nodeID, publish } = await setup({
        now: () => now,
        maxDepth: operation === 'depth' ? 1 : 1000,
      })
      const first = await publish()
      const mailbox = await publish('mailbox')
      const second = await publish()
      if (operation === 'trim') await store.trim({ topicID, before: second.sequenceID })
      if (operation === 'purge') await store.purge({ olderThan: 0 })
      const expected = operation === 'purge' ? [second] : [first]
      expect(await removals(tables)).toEqual(
        expected.map(({ sequenceID }) => ({
          topic_id: topicID,
          node_id: nodeID,
          removed_through: sequenceID,
        })),
      )
      expect(
        await tables
          .selectFrom('hub_messages')
          .select('sequence_id')
          .where('sequence_id', '=', first.sequenceID)
          .execute(),
      ).toEqual([])
      if (operation !== 'purge')
        expect(
          (await store.fetch({ recipientDID: 'did:key:bob' })).messages.map(
            (message) => message.sequenceID,
          ),
        ).toContain(mailbox.sequenceID)
      await store.publish({
        topicID: 'unbound',
        senderDID: DID,
        retain: 'log',
        payload: new Uint8Array([2]),
      })
      await store.trim({ topicID: 'unbound', before: '999999999999' })
      expect(await removals(tables)).toHaveLength(expected.length)
    },
  )

  test.each(['ack', 'unsubscribe'] as const)(
    '%s never records mailbox tombstones',
    async (operation) => {
      const { store, tables, topicID, publish } = await setup()
      const mailbox = await publish('mailbox')
      await publish()
      if (operation === 'ack')
        await store.ack({ recipientDID: 'did:key:bob', sequenceIDs: [mailbox.sequenceID] })
      else await store.unsubscribe({ subscriberDID: 'did:key:bob', topicID })
      expect(await removals(tables)).toEqual([])
      expect(await tables.selectFrom('hub_messages').select('retain').execute()).toEqual([
        { retain: 'log' },
      ])
    },
  )

  test('a lower later removal never lowers the node maximum', async () => {
    const { store, tables, topicID, nodeID, publish } = await setup()
    const first = await publish()
    const last = await publish()
    await store.trim({ topicID, before: '999999999999' })
    await tables
      .insertInto('hub_messages')
      .values({
        topic_id: topicID,
        node_id: nodeID,
        sequence_id: first.sequenceID,
        sender_did: DID,
        payload: new Uint8Array([1]),
        payload_size: 1,
        stored_at: 0,
        retain: 'log',
      })
      .execute()
    await store.trim({ topicID, before: '999999999999' })
    expect(await removals(tables)).toEqual([
      { topic_id: topicID, node_id: nodeID, removed_through: last.sequenceID },
    ])
  })

  test('loss maxima survive the former horizon', async () => {
    let now = 1_800_000_000_000
    const { store, tables, topicID, nodeID, publish } = await setup({ now: () => now })
    await publish()
    const last = await publish()
    await store.trim({ topicID, before: '999999999999' })
    const expected = [{ topic_id: topicID, node_id: nodeID, removed_through: last.sequenceID }]
    expect(await removals(tables)).toEqual(expected)
    now += 31 * 24 * 60 * 60 * 1000
    await store.purge({ olderThan: 0 })
    expect(await removals(tables)).toEqual(expected)
  })
})
