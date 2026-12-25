import { AuthorizationDeniedError, NodeUnknownError } from '@kumiai/hub-protocol'
import { afterEach, expect, test, vi } from 'vitest'

import { createAnchoredApplyFixture, disposeAnchoredApply } from './fixtures/anchored-apply.js'

afterEach(async () => {
  vi.useRealTimers()
  await disposeAnchoredApply()
})

async function refusedLookupFixture({ durable }: { durable: boolean }) {
  const delivered: Array<unknown> = []
  const f = await createAnchoredApplyFixture({
    durable,
    handlers: {
      'chat/posted': ({ data }: { data: unknown }) => {
        delivered.push(data)
      },
    },
  })
  const alice = await f.openMember({ localDID: 'alice' })
  const proved = (await f.member.anchorStore.load())?.proved
  if (proved == null) throw new Error('Missing saved position')
  await expect.poll(() => f.appFetches).not.toHaveLength(0)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  f.errors.splice(0)
  const lookups: { refuse?: () => Error; refused: number } = { refused: 0 }
  f.onLookup((nodes) => {
    if (lookups.refuse == null || !nodes.includes(proved.nodeID)) return
    lookups.refused++
    throw lookups.refuse()
  })
  const readAgain = async () => {
    const topicID = f.appFetches.at(-1)
    if (topicID == null) throw new Error('Missing application topic')
    await f.hubEvents.emit('status', {
      type: 'subscriptionFailed',
      topicID,
      error: new AuthorizationDeniedError(),
    })
    await f.member.peer.retryAppDelivery()
  }
  return {
    ...f,
    delivered,
    proved,
    lookups,
    readAgain,
    refuse: async (create: () => Error) => {
      lookups.refuse = create
      await readAgain()
      await vi.advanceTimersByTimeAsync(0)
      expect(lookups.refused).toBe(1)
    },
    post: (label: string) =>
      alice.peer.protocol('chat').dispatch('chat/posted', { data: { label } }),
  }
}

test.each([true, false])(
  'a lookup refused between lifecycle checks is reported and the peer recovers (durable: %s)',
  async (durable) => {
    const f = await refusedLookupFixture({ durable })
    const refusal = new AuthorizationDeniedError()
    await f.refuse(() => refusal)
    expect(f.errors).toEqual([refusal])
    await expect(f.seal()).rejects.toThrow('Anchored publication is blocked')
    f.lookups.refuse = undefined
    await vi.advanceTimersByTimeAsync(10_000)
    await f.seal()
    await f.post('after')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(f.delivered).toEqual([{ label: 'after' }])
    expect(f.errors).toEqual([refusal])
    expect(f.notices).toEqual([])
  },
)

test.each([true, false])(
  'a lookup that stays refused is retried with backoff until it is allowed (durable: %s)',
  async (durable) => {
    const f = await refusedLookupFixture({ durable })
    await f.refuse(() => new AuthorizationDeniedError())
    await vi.advanceTimersByTimeAsync(600_000)
    expect(f.errors).toHaveLength(f.lookups.refused)
    expect(f.lookups.refused).toBeGreaterThan(4)
    expect(f.lookups.refused).toBeLessThan(16)
    f.lookups.refuse = undefined
    await vi.advanceTimersByTimeAsync(3_600_000)
    await f.seal()
    await f.post('after')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(f.delivered).toEqual([{ label: 'after' }])
  },
)

test('a saved position the hub no longer knows is noticed between lifecycle checks', async () => {
  const f = await refusedLookupFixture({ durable: true })
  await f.refuse(() => new NodeUnknownError())
  expect(f.notices).toEqual([expect.objectContaining({ kind: 'rollbackSuspected', ...f.proved })])
  expect(f.errors).toHaveLength(1)
  f.lookups.refuse = undefined
  await vi.advanceTimersByTimeAsync(600_000)
  await expect(f.seal()).rejects.toThrow('Anchored publication is blocked')
  expect(f.notices).toHaveLength(1)
})

test('disconnecting or disposing after a refusal cancels its retry', async () => {
  const f = await refusedLookupFixture({ durable: false })
  await f.refuse(() => new AuthorizationDeniedError())
  f.lookups.refuse = undefined
  await f.hubEvents.emit('status', { type: 'disconnected' })
  await vi.advanceTimersByTimeAsync(600_000)
  await expect(f.seal()).rejects.toThrow('Anchored publication is blocked')
  await f.hubEvents.emit('status', { type: 'connected' })
  await vi.advanceTimersByTimeAsync(10_000)
  await f.seal()
  await f.readAgain()
  f.lookups.refuse = () => new AuthorizationDeniedError()
  await vi.advanceTimersByTimeAsync(0)
  expect(f.lookups.refused).toBe(2)
  await f.member.peer.dispose()
  expect(vi.getTimerCount()).toBe(0)
})
