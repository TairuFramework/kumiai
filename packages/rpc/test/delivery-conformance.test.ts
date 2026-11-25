import {
  deliveryDebt,
  testDeliveryAdapterConformance,
  testDeliveryBindingConformance,
  testDeliveryExecutorConformance,
  testDeliveryOwnerConformance,
  testEmptyDeliveryConformance,
} from '@kumiai/rpc-conformance'
import { defer } from '@sozai/async'
import { expect, onTestFinished, test, vi } from 'vitest'

import { deliveryTurn } from '../../rpc-conformance/src/delivery-executor.js'
import { createDeliveryConformanceFixture } from './fixtures/delivery-conformance.js'
import {
  createDurableAppLaneDeliveryFixture,
  createEmptyDeliveryFixture,
} from './fixtures/delivery-empty.js'

for (const mode of ['portable', 'binding', 'adapter-double'] as const) {
  const params = { label: mode, create: () => createDeliveryConformanceFixture(mode) }
  testDeliveryOwnerConformance(params)
  testDeliveryExecutorConformance(params)
  testDeliveryAdapterConformance(params)
  if (mode === 'binding') testDeliveryBindingConformance(params)
}

testEmptyDeliveryConformance({ label: 'app-lane fallback', create: createEmptyDeliveryFixture })

testDeliveryAdapterConformance({
  label: 'durable app-lane',
  create: createDurableAppLaneDeliveryFixture,
})

testDeliveryAdapterConformance({
  label: 'durable app-lane with claimOpened',
  create: () => createEmptyDeliveryFixture(true, true),
})

test('A-opened registered record serializes declined claims and refuses pending work', async () => {
  const f = await createEmptyDeliveryFixture(true, true)
  onTestFinished(f.close)
  const debt = deliveryDebt(f.key)
  await f.plant([debt.record])
  await f.restore([debt.record])
  const entered = defer<void>()
  const release = defer<void>()
  onTestFinished(() => release.resolve())
  const claim = vi.fn(async (_record: typeof debt.record) => {
    entered.resolve()
    await release.promise
    return false
  })
  f.setClaimOpened(claim)
  const work = vi.fn(async () => {})
  // Attach rejection observers immediately, including under the serialization mutation.
  const first = f.adapter.claim('chat', work).catch((error: unknown) => error)
  await entered.promise
  const second = f.adapter.claim('chat', work).catch((error: unknown) => error)
  await f.adapter.claim('other', async () => {})
  await deliveryTurn()
  expect(claim).toHaveBeenCalledTimes(1)
  expect(claim.mock.calls[0]?.[0]).toEqual(debt.record)
  release.resolve()
  for (const outcome of await Promise.all([first, second]))
    expect(outcome).toEqual(new Error('Claim refused while record remains pending'))
  expect(claim).toHaveBeenCalledTimes(2)
  expect(work).not.toHaveBeenCalled()
  // A declined claim whose row has disappeared must run its fallback under the same queue.
  await f.remove(debt.id)
  const fallbackEntered = defer<void>()
  const fallbackRelease = defer<void>()
  onTestFinished(() => fallbackRelease.resolve())
  const fallback = f.adapter.claim('chat', async () => {
    fallbackEntered.resolve()
    await fallbackRelease.promise
  })
  await fallbackEntered.promise
  const queued = f.adapter.claim('chat', work)
  await f.adapter.claim('other', async () => {})
  await deliveryTurn()
  expect(work).not.toHaveBeenCalled()
  fallbackRelease.resolve()
  await Promise.all([fallback, queued])
  expect(work).toHaveBeenCalledTimes(1)
})

test('protocol B snapshot preserves protocol A finish absence evidence', async () => {
  const f = await createEmptyDeliveryFixture(true)
  onTestFinished(f.close)
  const debt = deliveryDebt(f.key)
  await f.plant([debt.record])
  await f.adapter.deliver(debt.record)
  await f.adapter.snapshot('chat', [debt.id], f.owner.version())
  await f.adapter.snapshot('other', [], f.owner.version())
  const before = f.listCalls()
  expect(await f.adapter.finish(debt)).toEqual({ kind: 'settled' })
  expect(f.listCalls()).toBe(before)
})

for (const protocols of [['chat'], ['chat', 'other']]) {
  test(`executor drains N records with bounded pending lists: ${protocols.join('/')}`, async () => {
    const f = await createEmptyDeliveryFixture(true)
    onTestFinished(f.close)
    const count = 24
    const records = protocols.flatMap((protocol) =>
      Array.from({ length: count / protocols.length }, (_, i) => {
        const record = deliveryDebt(f.key, `${protocol}-${i}`).record
        record.frame.protocol = protocol
        record.frame.position = String(i + 1).padStart(3, '0')
        return record
      }),
    )
    await f.plant(records)
    for (const record of records) f.owner.register(record)
    const delivered = vi.fn(async () => {})
    f.setHandler(delivered)
    // Pair finishing boundaries so both protocol snapshots precede either finish.
    // This deterministically interleaves evidence without changing executor ordering.
    const finish = f.adapter.finish.bind(f.adapter)
    let barrier = defer<void>()
    let arrived = 0
    vi.spyOn(f.adapter, 'finish').mockImplementation(async (debt) => {
      const ready = barrier.promise
      if (++arrived === protocols.length) {
        arrived = 0
        const release = barrier
        barrier = defer<void>()
        release.resolve()
      }
      await ready
      return finish(debt)
    })
    for (const protocol of protocols)
      f.executor.request(protocol, () =>
        f.owner.activeIDs(protocol).map((id) => ({ id, eligible: () => true })),
      )
    const scope = f.executor.admitted()
    await f.owner.join(scope)
    await f.executor.joinOwnership(scope)
    expect(delivered).toHaveBeenCalledTimes(count)
    expect(records.every((record) => f.owner.isSettled(record.frame.id))).toBe(true)
    // One initial and one post-dispatch read per record, plus the final empty turns.
    expect(f.listCalls()).toBeLessThanOrEqual(2 * count + protocols.length)
  })
}
