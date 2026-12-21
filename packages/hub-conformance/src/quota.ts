import type { HubStore, QuotaCharge } from '@kumiai/hub-protocol'
import { expect, test } from 'vitest'

import type { HubStoreConformanceParams } from './index.js'

const T0 = 1_000_000_000_000

type ChargeParams = { key: string; amount: number; limit: number }

function charge(input: string | ChargeParams): QuotaCharge {
  const { key, amount, limit } =
    typeof input === 'string' ? { key: input, amount: 1, limit: 1 } : input
  return { scope: 's', key, amount, limit, windowMs: 60_000 }
}

async function consume(store: HubStore, charges: Array<QuotaCharge>): Promise<number | null> {
  return (await store.consumeQuota({ charges })).exceeded
}

export function testHubStoreQuotaConformance(
  params: Pick<HubStoreConformanceParams, 'createStore' | 'setTime'>,
): void {
  test('a quota admits exactly its limit', async () => {
    const store = await params.createStore()
    expect(await consume(store, [charge({ key: 'a', amount: 2, limit: 3 })])).toBe(null)
    expect(await consume(store, [charge({ key: 'a', amount: 1, limit: 3 })])).toBe(null)
    expect(await consume(store, [charge({ key: 'a', amount: 1, limit: 3 })])).toBe(0)
  })

  test('quota keys and scopes are independent', async () => {
    const store = await params.createStore()
    expect(await consume(store, [charge('a')])).toBe(null)
    expect(await consume(store, [charge('b')])).toBe(null)
    expect(await consume(store, [{ ...charge('a'), scope: 't' }])).toBe(null)
  })

  test('a zero limit refuses everything', async () => {
    const store = await params.createStore()
    expect(await consume(store, [charge({ key: 'a', amount: 1, limit: 0 })])).toBe(0)
  })

  test('a refused call charges nothing', async () => {
    const store = await params.createStore()
    await consume(store, [charge('b')])
    expect(await consume(store, [charge('a'), charge('b')])).toBe(1)
    expect(await consume(store, [charge('a')])).toBe(null)
  })

  test('the reported charge is the first refused in caller order', async () => {
    const store = await params.createStore()
    await consume(store, [charge('a'), charge('z')])
    expect(await consume(store, [charge('z'), charge('m'), charge('a')])).toBe(0)
  })

  test('an empty call is admitted', async () => {
    const store = await params.createStore()
    expect(await consume(store, [])).toBe(null)
  })

  test('invalid charges are refused', async () => {
    const store = await params.createStore()
    for (const charges of [
      [charge({ key: 'a', amount: 0, limit: 1 })],
      [charge('a'), charge('a')],
      [{ ...charge('a'), windowMs: 3_600_001 }],
    ]) {
      await expect(consume(store, charges)).rejects.toThrow(TypeError)
    }
    expect(await consume(store, [charge('a')])).toBe(null)
  })

  test('concurrent charges admit only the limit', async () => {
    const store = await params.createStore()
    const results = await Promise.all(
      Array.from({ length: 10 }, () => consume(store, [charge({ key: 'a', amount: 1, limit: 3 })])),
    )
    expect(results.filter((result) => result === null)).toHaveLength(3)
  })

  test.skipIf(params.setTime == null)('a quota refills when its window ends', async () => {
    const store = await params.createStore()
    params.setTime?.(T0)
    await consume(store, [charge('a')])
    params.setTime?.(T0 + 59_999)
    expect(await consume(store, [charge('a')])).toBe(0)
    params.setTime?.(T0 + 60_000)
    expect(await consume(store, [charge('a')])).toBe(null)
  })

  test.skipIf(params.setTime == null)('a refused call does not move the window', async () => {
    const store = await params.createStore()
    params.setTime?.(T0)
    await consume(store, [charge('a')])
    params.setTime?.(T0 + 30_000)
    expect(await consume(store, [charge('a')])).toBe(0)
    params.setTime?.(T0 + 60_000)
    expect(await consume(store, [charge('a')])).toBe(null)
  })

  test.skipIf(params.setTime == null)(
    'a refused call does not reset an expired quota',
    async () => {
      const store = await params.createStore()
      params.setTime?.(T0)
      await consume(store, [charge({ key: 'a', amount: 3, limit: 3 })])
      params.setTime?.(T0 + 60_000)
      expect(
        await consume(store, [
          charge({ key: 'a', amount: 1, limit: 3 }),
          charge({ key: 'b', amount: 1, limit: 0 }),
        ]),
      ).toBe(1)
      expect(
        await consume(store, [{ ...charge({ key: 'a', amount: 1, limit: 3 }), windowMs: 120_000 }]),
      ).toBe(0)
    },
  )

  test.skipIf(params.setTime == null)('a changed window applies to a running quota', async () => {
    const store = await params.createStore()
    params.setTime?.(T0)
    await consume(store, [charge('a')])
    params.setTime?.(T0 + 10_000)
    expect(await consume(store, [{ ...charge('a'), windowMs: 10_000 }])).toBe(null)
  })

  test.skipIf(params.setTime == null)(
    'a clock stepped back keeps the quota within one window',
    async () => {
      const store = await params.createStore()
      params.setTime?.(T0)
      await consume(store, [charge('a')])
      params.setTime?.(T0 - 30_000)
      expect(await consume(store, [charge('a')])).toBe(0)
      params.setTime?.(T0 - 60_000)
      expect(await consume(store, [charge('a')])).toBe(null)
    },
  )

  test.skipIf(params.setTime == null)('purge drops old quotas and keeps recent ones', async () => {
    const store = await params.createStore()
    params.setTime?.(T0)
    const charges = [{ ...charge('a'), windowMs: 3_600_000 }]
    await consume(store, charges)
    params.setTime?.(T0 + 3_599_999)
    await store.purge({ olderThan: 0 })
    expect(await consume(store, charges)).toBe(0)
    params.setTime?.(T0 + 7_200_000)
    expect(await store.purge({ olderThan: 0 })).toEqual([])
    params.setTime?.(T0 + 1)
    expect(await consume(store, charges)).toBe(null)
  })
}
