import { FakeHub } from '@kumiai/rpc-testing'
import { expect, onTestFinished, test, vi } from 'vitest'

import { makeMLSPeer, type TestPeer } from './fixtures/peer.js'

const member = async (): Promise<TestPeer> => {
  const result = makeMLSPeer({
    hub: new FakeHub(),
    localDID: 'alice',
    recoverySecret: new Uint8Array(32).fill(0x5e),
  })
  onTestFinished(async () => {
    await result.peer.dispose()
    await result.peer.drained()
  })
  await result.peer.replay()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  onTestFinished(() => {
    vi.useRealTimers()
  })
  return result
}

test('a log seal interrupted by disposal settles without an unhandled rejection', async () => {
  const alice = await member()
  const unhandled = vi.fn()
  process.on('unhandledRejection', unhandled)
  onTestFinished(() => {
    process.off('unhandledRejection', unhandled)
  })
  const entered = Promise.withResolvers<void>()
  const held = Promise.withResolvers<void>()
  const wrap = alice.crypto.wrap.bind(alice.crypto)
  vi.spyOn(alice.crypto, 'wrap').mockImplementation(async (params) => {
    entered.resolve()
    await held.promise
    return wrap(params)
  })
  await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'held' } })
  await vi.advanceTimersByTimeAsync(0)
  await entered.promise
  const disposed = alice.peer.dispose()
  held.resolve()
  await disposed
  await alice.peer.drained()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(unhandled).not.toHaveBeenCalled()
  expect(await alice.appOutbox.list()).toHaveLength(1)
})

test('a sealed frame whose epoch differs from a settled floor backs off instead of resealing', async () => {
  const alice = await member()
  const frameEpoch = alice.crypto.frameEpoch.bind(alice.crypto)
  let mismatched = 0
  vi.spyOn(alice.crypto, 'frameEpoch').mockImplementation((bytes) => {
    const epoch = frameEpoch(bytes)
    if (epoch == null || mismatched >= 20) return epoch
    mismatched++
    return epoch + 1
  })
  await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'mismatched' } })
  await vi.advanceTimersByTimeAsync(0)
  expect(mismatched).toBe(1)
  await vi.advanceTimersByTimeAsync(999)
  expect(mismatched).toBe(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(mismatched).toBe(2)
  expect(await alice.appOutbox.list()).toHaveLength(1)
})
