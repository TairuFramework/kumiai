import type { Kysely } from '@hozon/db'
import { afterEach, describe, expect, inject, test } from 'vitest'

import { createHubStoreDefinition, getHubStore } from '../src/index.js'
import type { HubStoreOptions } from '../src/store.js'
import type { HubTables } from '../src/tables.js'
import { chainFixture, DID } from './chainFixtures.js'
import { backends, createPostgresBackend, hubTables } from './databases.js'

const icuURL = inject('postgresICUURL')
const runners = backends()
if (icuURL != null) runners.push(createPostgresBackend(async () => icuURL))

async function removals(tables: Kysely<HubTables>) {
  return await tables.selectFrom('hub_removed_frames').selectAll().orderBy('sequence_id').execute()
}

describe.each(runners)('removed log frames ($name)', (backend) => {
  afterEach(() => backend.cleanup())

  async function setup(options: HubStoreOptions = {}) {
    const db = await backend.open()
    db.register(createHubStoreDefinition(options))
    const store = await getHubStore(db)
    const tables = await hubTables(db)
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
    return { store, tables, topicID, nodeID: fixture.root.nodeID, publish }
  }

  test.each(['trim', 'depth', 'purge'] as const)(
    '%s records only tagged log removals with original timestamps',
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
      const expected = operation === 'purge' ? [first, second] : [first]
      expect(await removals(tables)).toEqual(
        expected.map(({ sequenceID }) => ({
          topic_id: topicID,
          node_id: nodeID,
          sequence_id: sequenceID,
          stored_at: now,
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

  test.each([undefined, 10])(
    'purge prunes using original timestamps and monotonically advances the floor (retention %s)',
    async (tombstoneRetention) => {
      let now = 1_800_000_000_000
      const { store, tables, topicID, publish } = await setup({
        now: () => now,
        tombstoneRetention,
      })
      const first = await publish()
      const second = await publish()
      now += 1000
      await store.trim({ topicID, before: '999999999999' })
      now += (tombstoneRetention ?? 2_592_000) * 1000 - 1000
      await store.purge({ olderThan: 0 })
      expect(await removals(tables)).toHaveLength(2)
      now += 1
      await store.purge({ olderThan: 0 })
      expect(await removals(tables)).toEqual([])
      expect(
        await tables
          .selectFrom('hub_topics')
          .select('tombstone_floor')
          .where('topic_id', '=', topicID)
          .executeTakeFirst(),
      ).toEqual({ tombstone_floor: second.sequenceID })
      await tables
        .insertInto('hub_removed_frames')
        .values({ topic_id: topicID, node_id: 'root', sequence_id: first.sequenceID, stored_at: 0 })
        .execute()
      await store.purge({ olderThan: 0 })
      expect(
        await tables
          .selectFrom('hub_topics')
          .select('tombstone_floor')
          .where('topic_id', '=', topicID)
          .executeTakeFirst(),
      ).toEqual({ tombstone_floor: second.sequenceID })
    },
  )
})
