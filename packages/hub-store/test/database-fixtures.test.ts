import { HozonDB, sql } from '@hozon/db'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { createHubStoreDefinition, getHubStore } from '../src/index.js'
import { type Backend, backends, hubTables, icuBackend } from './databases.js'

const runners: Array<{ name: string; backend: Backend }> = backends({ reuseSchema: true })
  .filter((backend) => backend.name === 'postgres')
  .map((backend) => ({ name: backend.name, backend }))
const icu = icuBackend({ reuseSchema: true })
if (icu != null) runners.push({ name: 'postgres-icu', backend: icu })

describe.each(runners)('migrated fixtures ($name)', ({ backend }) => {
  afterEach(() => backend.cleanup())

  test('opens the current schema without executing migration steps', async () => {
    const db = await backend.open()
    const definition = createHubStoreDefinition()
    db.register({
      ...definition,
      migrations(ctx) {
        const migrations = definition.migrations
        const steps = typeof migrations === 'function' ? migrations(ctx) : migrations
        return Object.fromEntries(
          Object.entries(steps).map(([name, step]) => [
            name,
            {
              ...step,
              up: async () => {
                throw new Error('Already-migrated fixture ran a migration')
              },
            },
          ]),
        )
      },
    })
    expect(await (await getHubStore(db)).storeID()).toEqual(expect.any(String))
  })

  test('isolates rows, sequences, identity, prefixes and sessions across opened stores', async () => {
    const [first, second] = await Promise.all([backend.open(), backend.open()])
    const prefixes: Array<string> = []
    for (const db of [first, second]) {
      const definition = createHubStoreDefinition()
      db.register({
        ...definition,
        migrations(ctx) {
          prefixes.push(ctx.tablePrefix)
          const migrations = definition.migrations
          return typeof migrations === 'function' ? migrations(ctx) : migrations
        },
      })
      await getHubStore(db)
    }
    expect(new Set(prefixes).size).toBe(2)
    const store = await getHubStore(first)
    const previousIDs = new Set([await store.storeID()])
    const tables = await hubTables(first)
    await store.subscribe({ subscriberDID: 'reader', topicID: 'fixture' })
    await store.publish({
      senderDID: 'sender',
      topicID: 'fixture',
      payload: new Uint8Array([1]),
      retain: 'log',
    })
    await tables
      .insertInto('hub_key_packages')
      .values({ owner_did: 'owner', key_package: 'package' })
      .execute()
    await tables
      .insertInto('hub_quotas')
      .values({ scope: 'fixture', key: 'quota', used: 1, started_at: 1 })
      .execute()
    await sql`SET application_name = 'dirty-fixture'`.execute(tables)
    await sql`SET default_transaction_isolation = 'serializable'`.execute(tables)
    const assertFresh = async (db: typeof first) => {
      const freshStore = await getHubStore(db)
      const storeID = await freshStore.storeID()
      expect(previousIDs.has(storeID)).toBe(false)
      previousIDs.add(storeID)
      const freshTables = await hubTables(db)
      expect(await freshStore.getSubscribers({ topicID: 'fixture' })).toEqual([])
      expect(await freshStore.fetch({ recipientDID: 'reader' })).toMatchObject({ messages: [] })
      expect(await freshTables.selectFrom('hub_quotas').selectAll().execute()).toEqual([])
      expect(await freshTables.selectFrom('hub_topics').selectAll().execute()).toEqual([])
      expect(await freshTables.selectFrom('hub_key_packages').selectAll().execute()).toEqual([])
      expect(await freshTables.selectFrom('hub_sequence').selectAll().execute()).toEqual([
        { id: 0, counter: 0 },
      ])
      expect(
        await freshTables.selectFrom('hub_subscription_sequence').selectAll().execute(),
      ).toEqual([{ id: 0, counter: 0 }])
      expect(
        await freshTables
          .insertInto('hub_key_packages')
          .values({ owner_did: 'fresh', key_package: 'fresh' })
          .returning('id')
          .executeTakeFirstOrThrow(),
      ).toEqual({ id: 1 })
      const { rows } = await sql<{ isolation: string; application: string }>`
        SELECT current_setting('default_transaction_isolation') AS isolation,
               current_setting('application_name') AS application
      `.execute(freshTables)
      expect(rows[0]?.isolation).toBe('read committed')
      expect(rows[0]?.application).not.toBe('dirty-fixture')
    }
    await assertFresh(second)
    await backend.cleanup()
    await expect(getHubStore(first)).rejects.toThrow()
    const third = await backend.open()
    third.register(createHubStoreDefinition())
    await assertFresh(third)
  })
})

const failedSetup = backends({ reuseSchema: true }).find((backend) => backend.name === 'postgres')

test.skipIf(failedSetup == null)(
  'a failed fixture migration rejects setup and permits a clean retry',
  async () => {
    if (failedSetup == null) throw new Error('Postgres is unavailable')
    const migrate = HozonDB.prototype.migrate
    const failure = vi.spyOn(HozonDB.prototype, 'migrate').mockImplementationOnce(async function (
      this: HozonDB,
    ) {
      await migrate.call(this)
      throw new Error('fixture migration failure')
    })
    try {
      await expect(failedSetup.open()).rejects.toMatchObject({
        message: 'Failed to prepare a migrated Postgres fixture',
        cause: { message: 'fixture migration failure' },
      })
    } finally {
      failure.mockRestore()
      await failedSetup.cleanup()
    }
    const db = await failedSetup.open()
    db.register(createHubStoreDefinition())
    expect(await (await getHubStore(db)).getSubscribers({ topicID: 'fixture' })).toEqual([])
    await failedSetup.cleanup()
  },
)
