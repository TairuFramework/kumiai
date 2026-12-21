import type { HozonDB } from '@hozon/db'
import type { HubStore, QuotaCharge } from '@kumiai/hub-protocol'
import { afterEach, describe, expect, test } from 'vitest'

import { createHubStoreDefinition, getHubStore } from '../src/index.js'
import { backends, hubTables, serializableBackend } from './databases.js'

const T0 = 1_000_000_000_000

function charge(key: string, limit = 1): QuotaCharge {
  return { scope: 's', key, amount: 1, limit, windowMs: 60_000 }
}

async function openStore(db: HozonDB, now = T0): Promise<HubStore> {
  db.register(createHubStoreDefinition({ now: () => now }))
  return await getHubStore(db)
}

describe.each(backends())('durable quotas ($name)', (backend) => {
  afterEach(() => backend.cleanup())

  test('a spent quota survives reopening the store', async () => {
    const reopen = await backend.createReopenable()
    const firstDB = reopen()
    const first = await openStore(firstDB)
    expect(await first.consumeQuota({ charges: [charge('a')] })).toEqual({ exceeded: null })
    await firstDB.close()

    const second = await openStore(reopen())
    expect(await second.consumeQuota({ charges: [charge('a')] })).toEqual({ exceeded: 0 })
  })

  test("separate connections see each other's charges", async () => {
    const reopen = await backend.createReopenable()
    const first = await openStore(reopen())
    const second = await openStore(reopen())
    const input = { charges: [charge('a', 2)] }
    expect(await first.consumeQuota(input)).toEqual({ exceeded: null })
    expect(await second.consumeQuota(input)).toEqual({ exceeded: null })
    expect(await first.consumeQuota(input)).toEqual({ exceeded: 0 })
    expect(await second.consumeQuota(input)).toEqual({ exceeded: 0 })
  })

  test.skipIf(backend.name !== 'postgres')(
    'parallel connections admit only the last unit',
    async () => {
      const reopen = await backend.createReopenable()
      const first = await openStore(reopen())
      const second = await openStore(reopen())
      for (const key of ['a', 'b']) {
        const limit = key === 'a' ? 1 : 10
        if (key === 'b') {
          expect(
            await first.consumeQuota({ charges: [{ ...charge(key, limit), amount: 9 }] }),
          ).toEqual({ exceeded: null })
        }

        const results = await Promise.all(
          Array.from({ length: 5 }, () => {
            return [first, second].map((store) =>
              store.consumeQuota({ charges: [charge(key, limit)] }),
            )
          }).flat(),
        )
        expect(results.filter((result) => result.exceeded === null)).toHaveLength(1)
        expect(results.filter((result) => result.exceeded === 0)).toHaveLength(9)
      }
    },
  )

  test.skipIf(backend.name !== 'postgres')('opposite charge orders do not deadlock', async () => {
    const reopen = await backend.createReopenable()
    const firstDB = reopen()
    const first = await openStore(firstDB)
    const second = await openStore(reopen())
    const results = await Promise.all(
      Array.from({ length: 20 }, () => {
        return [
          first.consumeQuota({ charges: [charge('a', 1000), charge('b', 1000)] }),
          second.consumeQuota({ charges: [charge('b', 1000), charge('a', 1000)] }),
        ]
      }).flat(),
    )
    expect(results).toEqual(Array.from({ length: 40 }, () => ({ exceeded: null })))
    const tables = await hubTables(firstDB)
    const rows = await tables.selectFrom('hub_quotas').selectAll().orderBy('key').execute()
    expect(rows.map((row) => ({ scope: row.scope, key: row.key, used: Number(row.used) }))).toEqual(
      [
        { scope: 's', key: 'a', used: 40 },
        { scope: 's', key: 'b', used: 40 },
      ],
    )
  })

  test('clocks 30 seconds apart cannot reset each other', async () => {
    const reopen = await backend.createReopenable()
    const first = await openStore(reopen())
    const second = await openStore(reopen(), T0 - 30_000)
    expect(await first.consumeQuota({ charges: [charge('a')] })).toEqual({ exceeded: null })
    for (const store of [second, first, second]) {
      expect(await store.consumeQuota({ charges: [charge('a')] })).toEqual({ exceeded: 0 })
    }
  })

  test('a store inside a caller transaction refuses to charge', async () => {
    const db = await backend.open()
    const store = await openStore(db)
    await db.withTransaction(async (tx) => {
      const bound = await getHubStore(tx)
      await expect(bound.consumeQuota({ charges: [charge('a'), charge('b', 0)] })).rejects.toThrow(
        'Quotas cannot be charged inside a transaction',
      )
    })
    expect(await store.consumeQuota({ charges: [charge('a')] })).toEqual({ exceeded: null })
  })

  test('a refused call leaves no rows', async () => {
    const db = await backend.open()
    const store = await openStore(db)
    const result = await store.consumeQuota({ charges: [charge('a'), charge('b', 0)] })
    const tables = await hubTables(db)
    expect(await tables.selectFrom('hub_quotas').selectAll().execute()).toEqual([])
    expect(result).toEqual({ exceeded: 1 })
  })
})

const serializable = serializableBackend()

describe.skipIf(serializable == null)('quotas on a serializable database', () => {
  afterEach(() => serializable?.cleanup())

  test('contended charges succeed', async () => {
    if (serializable == null) throw new Error('Postgres is required')
    const reopen = await serializable.createReopenable()
    const stores = [await openStore(reopen()), await openStore(reopen())]
    const results = await Promise.all(
      Array.from({ length: 10 }, () => {
        return stores.map((store) => store.consumeQuota({ charges: [charge('a', 15)] }))
      }).flat(),
    )
    expect(results.filter((result) => result.exceeded === null)).toHaveLength(15)
  })
})
