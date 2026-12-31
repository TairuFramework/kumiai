import { AdapterErrors } from '@hozon/adapter'
import { type HozonDB, type Kysely, sql } from '@hozon/db'
import { hubKeyPairFromSeed } from '@kumiai/hub-chain'
import {
  ControllerStaleError,
  HeadMismatchError,
  type HubErrorReason,
  HubErrors,
  type HubStore,
  InvalidStatementError,
  ProofRequiredError,
  type RegisterChainParams,
  StaleEpochError,
  SupersededError,
  TopicInUseError,
} from '@kumiai/hub-protocol'
import { toB64U } from '@sozai/codec'
import { isPublicError } from '@sozai/error'
import { afterEach, describe, expect, test } from 'vitest'

import { createHubStoreDefinition, getHubStore, type HubStoreOptions } from '../src/index.js'
import { createHubStore } from '../src/store.js'
import type { HubTables } from '../src/tables.js'
import { chainFixture, DID, rotationFixture } from './chainFixtures.js'
import { backends, hubTables } from './databases.js'

function hasStoreRefusal(reason: HubErrorReason) {
  const { code } = HubErrors.params(reason)
  return (error: unknown) =>
    error instanceof Error &&
    isPublicError(error) &&
    error.code === code &&
    HubErrors.isDirect(error, reason)
}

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

  test('guarded reads cannot create subscriptions on a different connection before binding', async () => {
    const [writer, reader] = await freshStores(2)
    if (writer == null || reader == null) throw new Error('Missing stores')
    const data = chainFixture()
    const chainID = data.chain.chainID
    const topicID = data.chain.commitTopicID
    await expect(
      reader.subscribe({ subscriberDID: DID, topicID, requireBound: chainID }),
    ).rejects.toSatisfy(hasStoreRefusal('TOPIC_NOT_BOUND'))
    await expect(
      reader.fetchTopic({ subscriberDID: DID, topicID, requireBound: chainID }),
    ).rejects.toSatisfy(hasStoreRefusal('TOPIC_NOT_BOUND'))
    expect(await writer.getSubscribers({ topicID })).toEqual([])
    await writer.registerChain(data)
    await expect(
      reader.subscribe({ subscriberDID: DID, topicID, requireBound: 'other-chain' }),
    ).rejects.toSatisfy(hasStoreRefusal('TOPIC_NOT_BOUND'))
    await expect(
      reader.fetchTopic({ subscriberDID: DID, topicID, requireBound: chainID }),
    ).rejects.toSatisfy(hasStoreRefusal('PROOF_REQUIRED'))
    expect(await writer.getSubscribers({ topicID })).toEqual([])
  })

  test('getChain reads a snapshot while another transaction holds the chain row for update', async () => {
    if (postgres == null) throw new Error('Postgres is unavailable')
    const open = await postgres.createReopenable()
    const writerDB = open()
    const readerDB = open()
    for (const db of [writerDB, readerDB]) db.register(createHubStoreDefinition())
    const writer = await hubTables(writerDB)
    const reader = await hubTables(readerDB)
    const store = createHubStore({ db: writer, adapter: writerDB.adapter })
    const data = chainFixture()
    await store.registerChain(data)
    const expected = await store.getChain({ chainID: data.chain.chainID })
    await writer.transaction().execute(async (trx) => {
      await trx
        .selectFrom('hub_chains')
        .selectAll()
        .where('chain_id', '=', data.chain.chainID)
        .forUpdate()
        .executeTakeFirstOrThrow()
      await reader
        .transaction()
        .setIsolationLevel('repeatable read')
        .execute(async (snapshot) => {
          await sql`SET LOCAL lock_timeout = '500ms'`.execute(snapshot)
          const reading = createHubStore({ db: snapshot, adapter: readerDB.adapter })
          expect(await reading.getChain({ chainID: data.chain.chainID })).toEqual(expected)
        })
    })
  })

  test('equal topics in separate table prefixes do not share topic fences', async () => {
    if (postgres == null) throw new Error('Postgres is unavailable')
    const firstDB = await postgres.open()
    const secondDB = await postgres.open()
    for (const db of [firstDB, secondDB]) db.register(createHubStoreDefinition())
    const firstTables = await hubTables(firstDB)
    const secondTables = await hubTables(secondDB)
    const topicID = 'topic:independent-prefixes'
    await firstTables.transaction().execute(async (first) => {
      await createHubStore({ db: first, adapter: firstDB.adapter }).subscribe({
        subscriberDID: DID,
        topicID,
      })
      await secondTables.transaction().execute(async (second) => {
        await sql`SET LOCAL lock_timeout = '1s'`.execute(second)
        await expect(
          createHubStore({ db: second, adapter: secondDB.adapter }).subscribe({
            subscriberDID: DID,
            topicID,
          }),
        ).resolves.toEqual(expect.any(String))
      })
    })
  })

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
        version: 1,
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
        delegation: null,
        handover: null,
        handoverKey: null,
        state: 'live',
        adoptedChild: null,
      },
    }
  }

  test.each(['no fence row', 'an existing fence row and no occupancy'])(
    'a subscription racing a bind on a topic with %s is never missed',
    async (fence) => {
      if (postgres == null) throw new Error('Postgres is unavailable')
      const open = await postgres.createReopenable()
      const bindingDB = open()
      const writerDB = open()
      for (const db of [bindingDB, writerDB]) db.register(createHubStoreDefinition())
      const bindingTables = await hubTables(bindingDB)
      const writerTables = await hubTables(writerDB)
      const input = fixture()
      const topicID = 'topic:member'
      const setup = createHubStore({ db: bindingTables, adapter: bindingDB.adapter })
      await setup.registerChain(input)
      await setup.recordProof({ chainID: input.chain.chainID, did: 'did:member', nodeID: 'root' })
      if (fence !== 'no fence row') {
        await bindingTables
          .insertInto('hub_topic_fences')
          .values({ topic_id: topicID, touched: 0 })
          .execute()
      }
      const cut = queryBarrier({ table: 'hub_chains', kind: 'SelectQueryNode' })
      const binding = bindingTables
        .withPlugin(cut.plugin)
        .transaction()
        .setIsolationLevel('repeatable read')
        .execute(async (db) => {
          await createHubStore({ db, adapter: bindingDB.adapter }).bindTopics({
            chainID: input.chain.chainID,
            did: 'did:member',
            topicIDs: [topicID],
          })
        })
        .then(
          () => null,
          (error: unknown) => error,
        )
      void binding.then((error) => {
        if (error != null) cut.reached.reject(error)
      })
      try {
        await cut.reached.promise
        await createHubStore({ db: writerTables, adapter: writerDB.adapter }).subscribe({
          topicID,
          subscriberDID: 'did:writer',
        })
        cut.released.resolve()
        const error = await binding
        expect(error).not.toBeNull()
        if (!(error instanceof TopicInUseError))
          expect(AdapterErrors.is(error, 'TRANSACTION_CONFLICT')).toBe(true)
        expect(await setup.getTopicBinding({ topicID })).toBeNull()
        expect(await setup.getSubscribers({ topicID })).toEqual(['did:writer'])
      } finally {
        cut.released.resolve()
        await binding
      }
    },
  )

  test('binds on different topics do not block a publish on a third topic', async () => {
    if (postgres == null) throw new Error('Postgres is unavailable')
    const open = await postgres.createReopenable()
    const bindingDB = open()
    const writerDB = open()
    for (const db of [bindingDB, writerDB]) db.register(createHubStoreDefinition())
    const bindingTables = await hubTables(bindingDB)
    const writerTables = await hubTables(writerDB)
    const input = fixture()
    const setup = createHubStore({ db: bindingTables, adapter: bindingDB.adapter })
    await setup.registerChain(input)
    await setup.recordProof({ chainID: input.chain.chainID, did: 'did:member', nodeID: 'root' })
    await bindingTables.transaction().execute(async (db) => {
      await createHubStore({ db, adapter: bindingDB.adapter }).bindTopics({
        chainID: input.chain.chainID,
        did: 'did:member',
        topicIDs: ['topic:A', 'topic:B'],
      })
      await writerTables.transaction().execute(async (writer) => {
        await sql`SET LOCAL lock_timeout = '1s'`.execute(writer)
        await expect(
          createHubStore({ db: writer, adapter: writerDB.adapter }).publish({
            topicID: 'topic:C',
            senderDID: 'did:writer',
            payload: new Uint8Array([1]),
            retain: 'log',
          }),
        ).resolves.toMatchObject({ outcome: 'inserted' })
      })
    })
  })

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
        const writing = (
          writer === 'publish'
            ? store.publish({
                topicID,
                senderDID: 'did:writer',
                payload: new Uint8Array([1]),
                retain: 'log',
              })
            : store.subscribe({ topicID, subscriberDID: 'did:writer' })
        )
          .then(async () => {
            committed = true
            return null
          })
          .catch((error: unknown) => {
            committed = true
            return error
          })
        let waitingQuery: string | undefined
        await expect
          .poll(
            async () => {
              if (committed) return true
              const result = await sql<{
                query: string
              }>`select query from pg_stat_activity where pid = ${pid} and wait_event_type = 'Lock'
            and cardinality(pg_blocking_pids(pid)) > 0
          `.execute(observerTables)
              waitingQuery = result.rows[0]?.query
              return waitingQuery != null
            },
            { timeout: 5000 },
          )
          .toBe(true)
        expect(waitingQuery).toContain('hub_topic_fences')
        released.resolve()
        const result = await binding.catch((error: unknown) => error)
        const writeError = await writing
        if (result === 'bound') {
          expect(writeError).toBeInstanceOf(ProofRequiredError)
          expect(await setup.getSubscribers({ topicID })).not.toContain('did:writer')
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
      const writerCut = queryBarrier({
        table: writer === 'publish' ? 'hub_messages' : 'hub_subscriptions',
        kind: 'InsertQueryNode',
      })
      const chainCut = queryBarrier({ table: 'hub_chains', kind: 'SelectQueryNode' })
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
        if (isolation === 'repeatable read')
          expect(AdapterErrors.is(error, 'TRANSACTION_CONFLICT')).toBe(true)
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

type QueryBarrierParams = {
  table: string
  kind: string
  contains?: string
}

function queryBarrier({ table, kind, contains }: QueryBarrierParams) {
  const reached = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  const selected = new WeakSet<object>()
  let paused = false
  const plugin: Parameters<Kysely<HubTables>['withPlugin']>[0] = {
    transformQuery({ node, queryId }) {
      if (
        node.kind === kind &&
        JSON.stringify(node).includes(table) &&
        (contains == null || JSON.stringify(node).includes(contains))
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
  return { reached, released, plugin }
}

type AuthorityRaceParams = {
  first: (store: HubStore) => Promise<unknown>
  second: (store: HubStore) => Promise<unknown>
  firstRead?: string
  firstKind?: string
  secondLock?: 'share' | 'update'
  secondQuery?: RegExp
  firstTables: Kysely<HubTables>
  secondTables: Kysely<HubTables>
  observer: Kysely<HubTables>
  adapter: HozonDB['adapter']
}

type RaceResult = { ok: true; value: unknown } | { ok: false; error: unknown }

async function outcome(operation: Promise<unknown>): Promise<RaceResult> {
  return await operation.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  )
}

async function authorityRace({
  first,
  second,
  firstRead = 'hub_chain_heads',
  firstKind = 'SelectQueryNode',
  secondLock = 'update',
  secondQuery,
  firstTables,
  secondTables,
  observer,
  adapter,
}: AuthorityRaceParams) {
  const { reached, released, plugin } = queryBarrier({
    table: firstRead,
    kind: firstKind,
  })
  const firstRun = outcome(first(createHubStore({ db: firstTables.withPlugin(plugin), adapter })))
  void firstRun.then((result) => {
    if (!result.ok) reached.reject(result.error)
  })
  const closed = Promise.withResolvers<void>()
  const ready = Promise.withResolvers<{ store: HubStore; pid: number }>()
  const connection = secondTables.connection().execute(async (db) => {
    const row = (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(db)).rows[0]
    if (row == null) throw new Error('Expected writer PID')
    ready.resolve({ store: createHubStore({ db, adapter }), pid: row.pid })
    await closed.promise
  })
  void connection.catch(ready.reject)
  let secondRun: Promise<RaceResult> | undefined
  try {
    await reached.promise
    const { store, pid } = await ready.promise
    let completed = false
    secondRun = outcome(second(store)).then((result) => {
      completed = true
      return result
    })
    let waitingQuery: string | undefined
    await expect
      .poll(
        async () => {
          if (completed) return true
          const row = (
            await sql<{ query: string }>`select query
        from pg_stat_activity where pid = ${pid} and wait_event_type = 'Lock'
        and cardinality(pg_blocking_pids(pid)) > 0
      `.execute(observer)
          ).rows[0]
          waitingQuery = row?.query
          return row != null
        },
        { timeout: 5000 },
      )
      .toBe(true)
    expect(waitingQuery).toMatch(
      secondQuery ??
        new RegExp(
          String.raw`select \* from "[^"]*hub_chains" where "chain_id" = \$1 for ${secondLock}$`,
        ),
    )
    released.resolve()
    return await Promise.all([firstRun, secondRun])
  } finally {
    released.resolve()
    await firstRun
    await secondRun
    closed.resolve()
    await connection
  }
}

describe.skipIf(postgres == null)(
  'chain authority atomicity (separate Postgres connections)',
  () => {
    afterEach(async () => {
      await postgres?.cleanup()
    })

    async function setup() {
      if (postgres == null) throw new Error('Postgres is unavailable')
      const open = await postgres.createReopenable()
      const firstDB = open()
      const secondDB = open()
      const observerDB = open()
      for (const db of [firstDB, secondDB, observerDB]) db.register(createHubStoreDefinition())
      const firstTables = await hubTables(firstDB)
      const secondTables = await hubTables(secondDB)
      const observer = await hubTables(observerDB)
      const store = createHubStore({ db: firstTables, adapter: firstDB.adapter })
      const data = chainFixture()
      await store.registerChain(data)
      await store.recordProof({ chainID: data.chain.chainID, did: DID, nodeID: data.root.nodeID })
      await store.recordProof({
        chainID: data.chain.chainID,
        did: 'did:key:witness',
        nodeID: data.root.nodeID,
      })
      const node = (nodeID: string) => store.getNode({ chainID: data.chain.chainID, nodeID })
      const frames = async () => {
        const rows = await observer
          .selectFrom('hub_messages')
          .selectAll()
          .orderBy('sequence_id')
          .execute()
        return rows.map((row) => ({ ...row, payload: new Uint8Array(row.payload) }))
      }
      const race = (
        operations: Pick<
          AuthorityRaceParams,
          'first' | 'second' | 'firstRead' | 'firstKind' | 'secondLock' | 'secondQuery'
        >,
      ) => {
        return authorityRace({
          ...operations,
          firstTables,
          secondTables,
          observer,
          adapter: firstDB.adapter,
        })
      }
      const controller = (target: HubStore, childID: string) => {
        return target.adoptByController({
          chainID: data.chain.chainID,
          parentID: data.root.nodeID,
          childID,
          controllerKey: data.chain.controllerKey,
          seq: 1,
        })
      }
      const assertController = async (seq: number, key = data.chain.controllerKey) => {
        expect(await store.getChain({ chainID: data.chain.chainID })).toMatchObject({
          chain: { controllerSeq: seq, controllerKey: key },
          controllerKey: key,
        })
      }
      return {
        ...data,
        store,
        node,
        frames,
        race,
        controller,
        assertController,
        firstTables,
        secondTables,
        observer,
        adapter: firstDB.adapter,
      }
    }

    test.each([true, false])(
      'removal maximum updates are atomic and monotone (lower first: %s)',
      async (lowerFirst) => {
        const { store, chain, root, topicIDs, race, observer } = await setup()
        const topicID = topicIDs[2]
        await store.bindTopics({ chainID: chain.chainID, did: DID, topicIDs: [topicID] })
        const ids: Array<string> = []
        for (let value = 0; value < 3; value++)
          ids.push(
            (
              await store.publish({
                senderDID: DID,
                topicID,
                payload: new Uint8Array([value]),
                retain: 'log',
                chain: { chainID: chain.chainID, kind: 'member', nodeID: root.nodeID },
              })
            ).sequenceID,
          )
        const lower = ids[1]
        const last = ids[2]
        if (lower == null || last == null) throw new Error('Missing removal positions')
        const results = await race({
          first: (target) => target.trim({ topicID, before: lowerFirst ? lower : '999999999999' }),
          second: async (target) => {
            expect(await observer.selectFrom('hub_node_removals').selectAll().execute()).toEqual([])
            expect(
              await observer
                .selectFrom('hub_messages')
                .select('sequence_id')
                .orderBy('sequence_id')
                .execute(),
            ).toEqual(ids.map((sequenceID) => ({ sequence_id: sequenceID })))
            await target.trim({ topicID, before: lowerFirst ? '999999999999' : lower })
          },
          firstRead: 'hub_node_removals',
          firstKind: 'InsertQueryNode',
          secondQuery: /hub_topics.*for update$/,
        })
        expect(results.map((result) => result.ok)).toEqual([true, true])
        expect(await observer.selectFrom('hub_node_removals').selectAll().execute()).toEqual([
          { topic_id: topicID, node_id: root.nodeID, removed_through: last },
        ])
        expect(await observer.selectFrom('hub_messages').selectAll().execute()).toEqual([])
      },
    )

    test('a later publisher cannot expose a higher sequence while an earlier one is uncommitted', async () => {
      const { store, firstTables, secondTables, observer, adapter } = await setup()
      const recipientDID = 'did:key:recipient'
      const topics = ['topic:earlier', 'topic:later'] as const
      for (const topicID of topics) await store.subscribe({ topicID, subscriberDID: recipientDID })
      const earlierCut = queryBarrier({ table: 'hub_sequence', kind: 'UpdateQueryNode' })
      const earlier = createHubStore({
        db: firstTables.withPlugin(earlierCut.plugin),
        adapter,
      }).publish({
        topicID: topics[0],
        senderDID: DID,
        payload: new Uint8Array([1]),
      })
      void earlier.catch(earlierCut.reached.reject)
      const closed = Promise.withResolvers<void>()
      const ready = Promise.withResolvers<{ store: HubStore; pid: number }>()
      const connection = secondTables.connection().execute(async (db) => {
        const row = (await sql<{ pid: number }>`select pg_backend_pid() as pid`.execute(db)).rows[0]
        if (row == null) throw new Error('Expected publisher PID')
        ready.resolve({ store: createHubStore({ db, adapter }), pid: row.pid })
        await closed.promise
      })
      void connection.catch(ready.reject)
      let later: Promise<unknown> | undefined
      try {
        await earlierCut.reached.promise
        const writer = await ready.promise
        later = writer.store.publish({
          topicID: topics[1],
          senderDID: DID,
          payload: new Uint8Array([2]),
        })
        void later.catch(() => {})
        let waitingQuery: string | undefined
        await expect
          .poll(
            async () => {
              const result = await sql<{ query: string }>`select query from pg_stat_activity
            where pid = ${writer.pid} and wait_event_type = 'Lock'
            and cardinality(pg_blocking_pids(pid)) > 0`.execute(observer)
              waitingQuery = result.rows[0]?.query
              return waitingQuery != null
            },
            { timeout: 5000 },
          )
          .toBe(true)
        expect(waitingQuery).toContain('hub_sequence')
        const reader = createHubStore({ db: observer, adapter })
        expect((await reader.fetch({ recipientDID })).messages).toEqual([])
        earlierCut.released.resolve()
        const first = await earlier
        const second = await later
        expect(second).toMatchObject({ outcome: 'inserted' })
        const fetched = await reader.fetch({ recipientDID })
        expect(fetched.messages).toHaveLength(2)
        expect(fetched.messages[0]?.sequenceID).toBe(first.sequenceID)
        expect(BigInt(fetched.messages[1]?.sequenceID ?? 0)).toBeGreaterThan(
          BigInt(first.sequenceID),
        )
        expect(fetched.messages.map((message) => message.topicID)).toEqual(topics)
      } finally {
        earlierCut.released.resolve()
        await Promise.allSettled([earlier, later])
        closed.resolve()
        await connection
      }
    })

    test('concurrent member publishes on one chain do not wait on each other', async () => {
      const { store, chain, topicIDs, firstTables, secondTables, adapter } = await setup()
      await store.bindTopics({ chainID: chain.chainID, did: DID, topicIDs: topicIDs.slice(2) })
      const chainCut = queryBarrier({ table: 'hub_chains', kind: 'SelectQueryNode' })
      const sequenceCut = queryBarrier({ table: 'hub_sequence', kind: 'UpdateQueryNode' })
      const publish = (target: HubStore, topicID: string) =>
        target.publish({
          topicID,
          senderDID: DID,
          payload: new Uint8Array([1]),
          retain: 'log',
          chain: { kind: 'member', chainID: chain.chainID, nodeID: chain.rootID },
        })
      const earlier = publish(
        createHubStore({ db: firstTables.withPlugin(chainCut.plugin), adapter }),
        topicIDs[2],
      )
      void earlier.catch(chainCut.reached.reject)
      let later: Promise<unknown> | undefined
      try {
        await chainCut.reached.promise
        later = publish(
          createHubStore({ db: secondTables.withPlugin(sequenceCut.plugin), adapter }),
          topicIDs[3],
        )
        let allocated = false
        void sequenceCut.reached.promise.then(() => {
          allocated = true
        })
        void later.catch(() => {})
        await expect.poll(() => allocated, { timeout: 5000 }).toBe(true)
        sequenceCut.released.resolve()
        await later
        chainCut.released.resolve()
        await earlier
      } finally {
        chainCut.released.resolve()
        sequenceCut.released.resolve()
        await Promise.allSettled([earlier, later])
      }
    })

    test('concurrent rotations from one parent serialise on the path head', async () => {
      const { chain, root, node, frames, race, assertController } = await setup()
      const first = rotationFixture({ chain, parent: root })
      const second = rotationFixture({ chain, parent: root, seed: 21 })
      const results = await race({
        first: (store) => store.publish(first),
        second: (store) => store.publish(second),
      })
      expect(results[0]?.ok).toBe(true)
      expect(results[1]).toMatchObject({ ok: false, error: expect.any(HeadMismatchError) })
      const persisted = await frames()
      expect(persisted).toHaveLength(1)
      expect(persisted[0]).toMatchObject({ node_id: root.nodeID, payload: first.payload })
      expect(await node(first.chain.child.nodeID)).toEqual({
        ...first.chain.child,
        acceptedSeq: persisted[0]?.sequence_id,
      })
      expect(await node(second.chain.child.nodeID)).toBeNull()
      expect(await node(root.nodeID)).toEqual(root)
      await assertController(0)
    })

    describe.each([true, false])('adoption first: %s', (adoptionFirst) => {
      test('adoption and rotation from the parent serialise', async () => {
        const { chain, root, store, node, frames, race, controller, assertController } =
          await setup()
        const child = rotationFixture({ chain, parent: root })
        const accepted = await store.publish(child)
        const sibling = rotationFixture({
          chain,
          parent: root,
          seed: 21,
          expectedHead: accepted.sequenceID,
        })
        const adoption = (target: HubStore) => controller(target, child.chain.child.nodeID)
        const rotation = (target: HubStore) => target.publish(sibling)
        const results = await race({
          first: adoptionFirst ? adoption : rotation,
          second: adoptionFirst ? rotation : adoption,
        })
        expect(results[0]?.ok).toBe(true)
        expect(results[1]).toMatchObject(
          adoptionFirst ? { ok: false, error: expect.any(SupersededError) } : { ok: true },
        )
        expect(await node(root.nodeID)).toEqual({
          ...root,
          state: 'superseded',
          adoptedChild: child.chain.child.nodeID,
        })
        expect(await node(child.chain.child.nodeID)).toEqual({
          ...child.chain.child,
          acceptedSeq: accepted.sequenceID,
        })
        const persisted = await frames()
        expect(persisted).toHaveLength(adoptionFirst ? 1 : 2)
        expect(persisted.every((frame) => frame.node_id === root.nodeID)).toBe(true)
        expect(await node(sibling.chain.child.nodeID)).toEqual(
          adoptionFirst
            ? null
            : { ...sibling.chain.child, state: 'dead', acceptedSeq: persisted[1]?.sequence_id },
        )
        await assertController(1)
      })

      test('adoption and member publish at the parent serialise', async () => {
        const {
          chain,
          root,
          topicIDs,
          store,
          node,
          frames,
          race,
          controller,
          assertController,
          firstTables,
        } = await setup()
        await store.bindTopics({ chainID: chain.chainID, did: DID, topicIDs: [topicIDs[2]] })
        const child = rotationFixture({ chain, parent: root })
        const accepted = await store.publish(child)
        const adoption = (target: HubStore) => controller(target, child.chain.child.nodeID)
        const original = await store.publish({
          topicID: topicIDs[2],
          senderDID: DID,
          payload: new Uint8Array([41]),
          retain: 'log',
          publishID: 'before-adoption',
          chain: { kind: 'member', chainID: chain.chainID, nodeID: root.nodeID },
        })
        const publish = (target: HubStore) =>
          target.publish({
            topicID: topicIDs[2],
            senderDID: DID,
            payload: new Uint8Array([42]),
            retain: 'log',
            publishID: 'racing-member',
            chain: { kind: 'member', chainID: chain.chainID, nodeID: chain.rootID },
          })
        const results = await race({
          first: adoptionFirst ? adoption : publish,
          second: adoptionFirst ? publish : adoption,
          firstRead: adoptionFirst ? 'hub_chain_heads' : 'hub_chain_nodes',
          secondLock: adoptionFirst ? 'share' : 'update',
        })
        expect(results[0]?.ok).toBe(true)
        expect(results[1]).toMatchObject(
          adoptionFirst ? { ok: false, error: expect.any(StaleEpochError) } : { ok: true },
        )
        expect(await node(root.nodeID)).toEqual({
          ...root,
          state: 'superseded',
          adoptedChild: child.chain.child.nodeID,
        })
        expect(await node(child.chain.child.nodeID)).toEqual({
          ...child.chain.child,
          acceptedSeq: accepted.sequenceID,
        })
        const persisted = await frames()
        expect(persisted).toHaveLength(adoptionFirst ? 2 : 3)
        if (!adoptionFirst)
          expect(persisted[2]).toMatchObject({
            topic_id: topicIDs[2],
            node_id: root.nodeID,
            payload: new Uint8Array([42]),
          })
        const beforeRetry = await frames()
        expect(
          await store.publish({
            topicID: topicIDs[2],
            senderDID: DID,
            payload: new Uint8Array([41]),
            retain: 'log',
            publishID: 'before-adoption',
            chain: { kind: 'member', chainID: chain.chainID, nodeID: root.nodeID },
          }),
        ).toMatchObject({
          sequenceID: original.sequenceID,
          nodeID: root.nodeID,
          deduped: true,
          storedBytes: 0,
        })
        expect(await frames()).toEqual(beforeRetry)
        const claims = await firstTables
          .selectFrom('hub_publish_ids')
          .selectAll()
          .where('publish_id', '=', 'racing-member')
          .execute()
        expect(claims).toHaveLength(adoptionFirst ? 0 : 1)
        await assertController(1)
      })

      test('adoption and binding with only a parent proof serialise', async () => {
        const { chain, root, topicIDs, store, race, controller, firstTables } = await setup()
        const child = rotationFixture({ chain, parent: root })
        await store.publish(child)
        const adoption = (target: HubStore) => controller(target, child.chain.child.nodeID)
        const binding = (target: HubStore) =>
          target.bindTopics({ chainID: chain.chainID, did: DID, topicIDs: topicIDs.slice(2) })
        const results = await race({
          first: adoptionFirst ? adoption : binding,
          second: adoptionFirst ? binding : adoption,
          firstRead: adoptionFirst ? 'hub_chain_heads' : 'hub_chain_proof_nodes',
        })
        expect(results[0]?.ok).toBe(true)
        expect(results[1]).toMatchObject(
          adoptionFirst ? { ok: false, error: expect.any(StaleEpochError) } : { ok: true },
        )
        for (const topicID of topicIDs.slice(2))
          expect(await store.getTopicBinding({ topicID })).toEqual(
            adoptionFirst ? null : { chainID: chain.chainID, kind: 'member' },
          )
        expect(
          await firstTables.selectFrom('hub_messages').select('sequence_id').execute(),
        ).toHaveLength(1)
        expect(await firstTables.selectFrom('hub_publish_ids').selectAll().execute()).toEqual([])
      })
    })

    describe.each([true, false])('controller first: %s', (controllerFirst) => {
      test('controller and witness adoption of different children', async () => {
        const { chain, root, store, node, frames, race, controller, assertController } =
          await setup()
        const nextKey = hubKeyPairFromSeed(new Uint8Array(32).fill(50)).publicKey
        const first = rotationFixture({ chain, parent: root, handoverKey: nextKey })
        const a = await store.publish(first)
        const witnessKey = hubKeyPairFromSeed(new Uint8Array(32).fill(51)).publicKey
        const second = rotationFixture({
          chain,
          parent: root,
          seed: 21,
          expectedHead: a.sequenceID,
          handoverKey: witnessKey,
        })
        const b = await store.publish(second)
        const adopting = (target: HubStore) => controller(target, first.chain.child.nodeID)
        const witnessing = (target: HubStore) =>
          target.recordProof({
            chainID: chain.chainID,
            did: 'did:key:witness',
            nodeID: second.chain.child.nodeID,
          })
        const results = await race({
          first: controllerFirst ? adopting : witnessing,
          second: controllerFirst ? witnessing : adopting,
        })
        expect(results[0]?.ok).toBe(true)
        expect(results[1]).toMatchObject(
          controllerFirst
            ? { ok: true, value: { live: false } }
            : { ok: false, error: expect.any(ControllerStaleError) },
        )
        expect(await node(root.nodeID)).toEqual({
          ...root,
          state: 'superseded',
          adoptedChild: controllerFirst ? first.chain.child.nodeID : second.chain.child.nodeID,
        })
        expect(await node(first.chain.child.nodeID)).toEqual({
          ...first.chain.child,
          acceptedSeq: a.sequenceID,
          state: controllerFirst ? 'live' : 'dead',
        })
        expect(await node(second.chain.child.nodeID)).toEqual({
          ...second.chain.child,
          acceptedSeq: b.sequenceID,
          state: controllerFirst ? 'dead' : 'live',
        })
        expect(await frames()).toMatchObject([
          { node_id: root.nodeID, sequence_id: a.sequenceID },
          { node_id: root.nodeID, sequence_id: b.sequenceID },
        ])
        await assertController(controllerFirst ? 1 : 0, controllerFirst ? nextKey : witnessKey)
      })
    })

    test('rendezvous publishes take a shared chain lock against adoption', async () => {
      const { chain, root, topicIDs, store, race, controller } = await setup()
      const child = rotationFixture({ chain, parent: root })
      await store.publish(child)
      const results = await race({
        first: (target) => controller(target, child.chain.child.nodeID),
        second: (target) =>
          target.publish({
            topicID: topicIDs[1],
            senderDID: DID,
            payload: new Uint8Array([42]),
            chain: { kind: 'rendezvous', chainID: chain.chainID },
          }),
        secondLock: 'share',
      })
      expect(results.map((result) => result.ok)).toEqual([true, true])
    })

    test('one nonce used by two delegated rotations', async () => {
      const { chain, root, store, node, frames, race, assertController } = await setup()
      const first = rotationFixture({ chain, parent: root })
      const a = await store.publish(first)
      const second = rotationFixture({ chain, parent: root, seed: 21, expectedHead: a.sequenceID })
      const b = await store.publish(second)
      const parentA = { ...first.chain.child, acceptedSeq: a.sequenceID }
      const parentB = { ...second.chain.child, acceptedSeq: b.sequenceID }
      const nonce = toB64U(crypto.getRandomValues(new Uint8Array(32)))
      const left = rotationFixture({ chain, parent: parentA, seed: 22, delegationNonce: nonce })
      const right = rotationFixture({ chain, parent: parentB, seed: 23, delegationNonce: nonce })
      const results = await race({
        first: (target) => target.publish(left),
        second: (target) => target.publish(right),
      })
      expect(results.filter((result) => result.ok)).toHaveLength(1)
      expect(results[0]?.ok).toBe(true)
      expect(results[1]).toMatchObject({ ok: false, error: expect.any(InvalidStatementError) })
      const persisted = await frames()
      expect(persisted).toHaveLength(3)
      expect(persisted[2]).toMatchObject({ node_id: parentA.nodeID, payload: left.payload })
      expect(await node(left.chain.child.nodeID)).toEqual({
        ...left.chain.child,
        acceptedSeq: persisted[2]?.sequence_id,
      })
      expect(await node(right.chain.child.nodeID)).toBeNull()
      expect(await node(root.nodeID)).toEqual(root)
      expect(await node(parentA.nodeID)).toEqual(parentA)
      expect(await node(parentB.nodeID)).toEqual(parentB)
      await assertController(0)
    })
  },
)
