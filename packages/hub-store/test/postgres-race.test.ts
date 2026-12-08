import { type HozonDB, type Kysely, sql } from '@hozon/db'
import {
  HeadMismatchError,
  type HubStore,
  type RegisterChainParams,
  TopicInUseError,
} from '@kumiai/hub-protocol'
import { afterEach, describe, expect, test } from 'vitest'

import { createHubStoreDefinition, getHubStore, type HubStoreOptions } from '../src/index.js'
import { createHubStore } from '../src/store.js'
import type { HubTables } from '../src/tables.js'
import { backends, hubTables } from './databases.js'

const postgres = backends().find((backend) => backend.name === 'postgres')

describe.skipIf(postgres == null)('HubStore CAS atomicity (separate Postgres connections)', () => {
  afterEach(async () => {
    await postgres?.cleanup()
  })

  async function freshStores(
    count: number,
    options: HubStoreOptions = {},
  ): Promise<Array<HubStore>> {
    if (postgres == null) throw new Error('Postgres is unavailable')
    const open = await postgres.createReopenable()
    const definition = createHubStoreDefinition({ maxRetention: 3600, ...options })
    const dbs: Array<HozonDB> = []
    for (let i = 0; i < count; i++) {
      const db = open()
      db.register(definition)
      dbs.push(db)
    }
    const stores: Array<HubStore> = []
    for (const db of dbs) {
      stores.push(await getHubStore(db))
    }
    return stores
  }

  test('N publishers racing at the same head: exactly one append is accepted', async () => {
    const N = 8
    const stores = await freshStores(N + 1)
    const topicID = 'topic:race'
    const seeder = stores[N]
    if (seeder == null) throw new Error('expected a seeder store')

    const seed = await seeder.publish({
      senderDID: 'did:seed',
      topicID,
      payload: new Uint8Array([0]),
      retain: 'log',
      expectedHead: null,
    })
    const head0 = seed.sequenceID

    const results = await Promise.allSettled(
      stores.slice(0, N).map((store, i) => {
        return store.publish({
          senderDID: `did:racer-${i}`,
          topicID,
          payload: new Uint8Array([i + 1]),
          retain: 'log',
          expectedHead: head0,
        })
      }),
    )

    const accepted = results.filter((r) => r.status === 'fulfilled')
    const rejected = results.filter((r) => r.status === 'rejected')

    expect(accepted).toHaveLength(1)
    expect(rejected).toHaveLength(N - 1)
    for (const r of rejected) {
      expect((r as PromiseRejectedResult).reason).toBeInstanceOf(HeadMismatchError)
    }

    await seeder.subscribe({ subscriberDID: 'did:reader', topicID })
    const topic = await seeder.fetchTopic({ subscriberDID: 'did:reader', topicID })
    expect(topic.messages).toHaveLength(2)
    const winnerSeq = (accepted[0] as PromiseFulfilledResult<{ sequenceID: string }>).value
      .sequenceID
    expect(topic.head).toBe(winnerSeq)
    expect(topic.messages[1]?.sequenceID).toBe(winnerSeq)
  }, 30000)

  test.each([true, false])('concurrent retries resolve with one append (CAS %s)', async (cas) => {
    const stores = await freshStores(8)
    const reader = stores[0]
    if (reader == null) throw new Error('expected a reader store')
    const topicID = 'topic:dedup-race'
    const seed = await reader.publish({
      senderDID: 'did:sender',
      topicID,
      payload: new Uint8Array([0]),
      retain: 'log',
    })
    const results = await Promise.allSettled(
      stores.map((store) =>
        store.publish({
          senderDID: 'did:sender',
          topicID,
          payload: new Uint8Array([1]),
          retain: 'log',
          publishID: 'same-publish',
          expectedHead: cas ? seed.sequenceID : undefined,
        }),
      ),
    )
    expect(results.filter((result) => result.status === 'rejected')).toEqual([])
    const accepted = results.flatMap((result) =>
      result.status === 'fulfilled' ? [result.value] : [],
    )
    expect(accepted.filter((result) => !result.deduped)).toHaveLength(1)
    expect(accepted.filter((result) => result.deduped)).toHaveLength(7)
    expect(new Set(accepted.map((result) => result.sequenceID)).size).toBe(1)
    await reader.subscribe({ subscriberDID: 'did:reader', topicID })
    const fetched = await reader.fetchTopic({ subscriberDID: 'did:reader', topicID })
    expect(fetched.messages).toHaveLength(2)
    expect(fetched.head).toBe(accepted[0]?.sequenceID)
  })

  test('log publishes with depth eviction run alongside trim and purge without deadlock', async () => {
    const [publisher, sweeper] = await freshStores(2, { maxDepth: 2 })
    if (publisher == null || sweeper == null) throw new Error('expected two stores')
    const topicID = 'topic:sweep'
    const publishCount = 1500

    let publishing = true
    const sweeping = (async () => {
      const failures: Array<unknown> = []
      while (publishing) {
        try {
          await sweeper.trim({ topicID, before: '999999999999' })
          await sweeper.purge({ olderThan: 0 })
        } catch (error) {
          failures.push(error)
          if (failures.length >= 5) break
        }
        await new Promise((resolve) => setTimeout(resolve, 2))
      }
      return failures
    })()

    const publishFailures: Array<unknown> = []
    for (let start = 0; start < publishCount; start += 25) {
      const batch = await Promise.allSettled(
        Array.from({ length: 25 }, (_, i) => {
          return publisher.publish({
            senderDID: 'did:publisher',
            topicID,
            payload: new Uint8Array([(start + i) % 256]),
            retain: 'log',
          })
        }),
      )
      for (const result of batch) {
        if (result.status === 'rejected') publishFailures.push(result.reason)
      }
    }
    publishing = false

    expect(publishFailures).toEqual([])
    expect(await sweeping).toEqual([])
  }, 120000)
})

describe.skipIf(postgres == null)('topic binding atomicity (separate Postgres connections)', () => {
  afterEach(async () => {
    await postgres?.cleanup()
  })

  function fixture(): RegisterChainParams {
    const key = new Uint8Array(32).fill(1)
    return {
      chain: {
        chainID: 'chain:race',
        genesis: key,
        genesisKey: key,
        rendezvousKey: key,
        initialControllerKey: null,
        controllerKey: null,
        controllerSeq: 0,
        handoverCount: 0,
        rootID: 'root',
        commitTopicID: 'topic:commit',
        rendezvousTopicID: 'topic:rendezvous',
      },
      root: {
        chainID: 'chain:race',
        nodeID: 'root',
        key,
        epoch: 0,
        parentID: null,
        committerDID: null,
        publishID: null,
        acceptedSeq: null,
        rotation: null,
        handover: null,
        handoverKey: null,
        state: 'live',
        adoptedChild: null,
      },
    }
  }

  test.each(['publish', 'subscribe'] as const)(
    '%s cannot commit between the occupancy check and binding insert',
    async (writer) => {
      if (postgres == null) throw new Error('Postgres is unavailable')
      const open = await postgres.createReopenable()
      const bindingDB = open()
      const writerDB = open()
      const observerDB = open()
      for (const db of [bindingDB, writerDB, observerDB]) db.register(createHubStoreDefinition())
      const bindingTables = await hubTables(bindingDB)
      const writerTables = await hubTables(writerDB)
      const observerTables = await hubTables(observerDB)
      const input = fixture()
      const topicID = writer === 'publish' ? input.chain.commitTopicID : 'topic:member'
      const setup = createHubStore({ db: bindingTables, adapter: bindingDB.adapter })
      if (writer === 'subscribe') {
        await setup.registerChain(input)
        await setup.recordProof({ chainID: input.chain.chainID, did: 'did:member', nodeID: 'root' })
      }
      expect(
        await bindingTables
          .selectFrom('hub_topics')
          .selectAll()
          .where('topic_id', '=', topicID)
          .execute(),
      ).toEqual([])
      const reached = Promise.withResolvers<void>()
      const released = Promise.withResolvers<void>()
      const selected = new WeakSet<object>()
      let paused = false
      const plugin: Parameters<Kysely<HubTables>['withPlugin']>[0] = {
        transformQuery({ node, queryId }) {
          const encoded = JSON.stringify(node)
          if (
            node.kind === 'SelectQueryNode' &&
            encoded.includes('hub_subscriptions') &&
            encoded.includes(topicID)
          )
            selected.add(queryId)
          return node
        },
        async transformResult({ queryId, result }) {
          if (selected.has(queryId) && !paused) {
            paused = true
            reached.resolve()
            await released.promise
          }
          return result
        },
      }
      const binder = createHubStore({
        db: bindingTables.withPlugin(plugin),
        adapter: bindingDB.adapter,
      })
      const binding = (
        writer === 'publish'
          ? binder.registerChain(input)
          : binder.bindTopics({
              chainID: input.chain.chainID,
              did: 'did:member',
              topicIDs: [topicID],
            })
      ).then(() => 'bound' as const)
      void binding.catch(reached.reject)
      await reached.promise
      const closed = Promise.withResolvers<void>()
      const ready = Promise.withResolvers<{ store: HubStore; pid: number }>()
      const connection = writerTables.connection().execute(async (db) => {
        const pid = (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(db)).rows[0]
          ?.pid
        if (pid == null) throw new Error('Expected writer PID')
        ready.resolve({ store: createHubStore({ db, adapter: writerDB.adapter }), pid })
        await closed.promise
      })
      void connection.catch(ready.reject)
      try {
        const { store, pid } = await ready.promise
        let committed = false
        let bindingAtCommit: Awaited<ReturnType<HubStore['getTopicBinding']>> = null
        const writing = (
          writer === 'publish'
            ? store.publish({
                topicID,
                senderDID: 'did:writer',
                payload: new Uint8Array([1]),
                retain: 'log',
              })
            : store.subscribe({ topicID, subscriberDID: 'did:writer' })
        ).then(async () => {
          bindingAtCommit = await setup.getTopicBinding({ topicID })
          committed = true
        })
        await expect
          .poll(
            async () => {
              if (committed) return true
              const result = await sql<{ blocked: boolean }>`select exists (
            select 1 from pg_stat_activity where pid = ${pid} and wait_event_type = 'Lock'
            and cardinality(pg_blocking_pids(pid)) > 0
          ) as blocked`.execute(observerTables)
              return result.rows[0]?.blocked === true
            },
            { timeout: 5000 },
          )
          .toBe(true)
        released.resolve()
        const result = await binding.catch((error: unknown) => error)
        await writing
        if (result === 'bound') {
          expect(bindingAtCommit).toEqual({
            chainID: input.chain.chainID,
            kind: writer === 'publish' ? 'commit' : 'member',
          })
        } else {
          expect(result).toBeInstanceOf(TopicInUseError)
          expect(await setup.getTopicBinding({ topicID })).toBeNull()
        }
      } finally {
        released.resolve()
        await binding.catch(() => {})
        closed.resolve()
        await connection
      }
    },
  )

  test.each([
    { writer: 'publish', isolation: 'read committed' },
    { writer: 'subscribe', isolation: 'read committed' },
    { writer: 'publish', isolation: 'repeatable read' },
    { writer: 'subscribe', isolation: 'repeatable read' },
  ] as const)(
    '$writer committed after the chain snapshot cannot be missed ($isolation)',
    async ({ writer, isolation }) => {
      if (postgres == null) throw new Error('Postgres is unavailable')
      const open = await postgres.createReopenable()
      const bindingDB = open()
      const writerDB = open()
      for (const db of [bindingDB, writerDB]) db.register(createHubStoreDefinition())
      const bindingTables = await hubTables(bindingDB)
      const writerTables = await hubTables(writerDB)
      const input = fixture()
      const topicID = writer === 'publish' ? input.chain.commitTopicID : 'topic:member'
      const setup = createHubStore({ db: bindingTables, adapter: bindingDB.adapter })
      if (writer === 'subscribe') {
        await setup.registerChain(input)
        await setup.recordProof({ chainID: input.chain.chainID, did: 'did:member', nodeID: 'root' })
      }
      function barrier(table: string, kind: string) {
        const reached = Promise.withResolvers<void>()
        const released = Promise.withResolvers<void>()
        const selected = new WeakSet<object>()
        let paused = false
        const plugin: Parameters<Kysely<HubTables>['withPlugin']>[0] = {
          transformQuery({ node, queryId }) {
            if (node.kind === kind && JSON.stringify(node).includes(table)) selected.add(queryId)
            return node
          },
          async transformResult({ queryId, result }) {
            if (selected.has(queryId) && !paused) {
              paused = true
              reached.resolve()
              await released.promise
            }
            return result
          },
        }
        return { reached, released, plugin }
      }
      const writerCut = barrier(
        writer === 'publish' ? 'hub_messages' : 'hub_subscriptions',
        'InsertQueryNode',
      )
      const chainCut = barrier('hub_chains', 'SelectQueryNode')
      const store = createHubStore({
        db: writerTables.withPlugin(writerCut.plugin),
        adapter: writerDB.adapter,
      })
      const writing =
        writer === 'publish'
          ? store.publish({
              topicID,
              senderDID: 'did:writer',
              payload: new Uint8Array([1]),
              retain: 'log',
            })
          : store.subscribe({ topicID, subscriberDID: 'did:writer' })
      void writing.catch(writerCut.reached.reject)
      await writerCut.reached.promise
      const binding = bindingTables
        .withPlugin(chainCut.plugin)
        .transaction()
        .setIsolationLevel(isolation)
        .execute(async (db) => {
          const binder = createHubStore({ db, adapter: bindingDB.adapter })
          if (writer === 'publish') await binder.registerChain(input)
          else
            await binder.bindTopics({
              chainID: input.chain.chainID,
              did: 'did:member',
              topicIDs: [topicID],
            })
        })
        .then(
          () => null,
          (error: unknown) => error,
        )
      try {
        await chainCut.reached.promise
        writerCut.released.resolve()
        await writing
        chainCut.released.resolve()
        const error = await binding
        if (isolation === 'repeatable read') expect(error).toMatchObject({ code: '40001' })
        else expect(error).toBeInstanceOf(TopicInUseError)
        expect(await setup.getTopicBinding({ topicID })).toBeNull()
        if (writer === 'publish') {
          expect(await setup.getChain({ chainID: input.chain.chainID })).toBeNull()
          await expect(setup.registerChain(input)).rejects.toThrow(TopicInUseError)
        } else {
          expect(await setup.getSubscribers({ topicID })).toEqual(['did:writer'])
          await expect(
            setup.bindTopics({
              chainID: input.chain.chainID,
              did: 'did:member',
              topicIDs: [topicID],
            }),
          ).rejects.toThrow(TopicInUseError)
        }
      } finally {
        writerCut.released.resolve()
        chainCut.released.resolve()
        await writing
        await binding
      }
    },
  )
})
