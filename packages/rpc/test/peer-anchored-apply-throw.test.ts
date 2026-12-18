import { afterEach, expect, test, vi } from 'vitest'

import { createAnchoredApplyFixture, disposeAnchoredApply } from './fixtures/anchored-apply.js'

afterEach(async () => {
  vi.useRealTimers()
  await disposeAnchoredApply()
})

test.each(['readable', 'unreadable'] as const)(
  'an unlanded throw does not block a different adopted commit or app sealing (epoch %s)',
  async (outcome) => {
    const f = await createAnchoredApplyFixture()
    const lost = await f.build({ nonce: 'lost' })
    const winner = await f.build({ nonce: 'winner', removes: ['dave'] })
    const failure = new Error('store unavailable')
    lost.fail(failure)
    const readEpoch = f.mls.readEpoch.bind(f.mls)
    if (outcome === 'unreadable')
      f.onFailure(() => {
        f.mls.readEpoch = async () => {
          throw new Error('epoch unavailable')
        }
      })
    await lost.send()
    await expect.poll(() => f.attempts).toEqual([lost.digest])
    if (outcome === 'readable') {
      await f.seal()
      await expect(f.member.peer.resync()).rejects.toBe(failure)
    }
    await winner.send()
    await winner.adopt()
    f.onFailure(() => {})
    f.mls.readEpoch = readEpoch
    await f.member.peer.resync()
    expect(f.mls.epoch()).toBe(2)
    expect(f.attempts.at(-1)).toBe(winner.digest)
    expect(await f.pending()).toBeUndefined()
    await f.seal()
  },
)

test('a transient apply error leaves the lifecycle able to retry on its own timer', async () => {
  const f = await createAnchoredApplyFixture()
  const commit = await f.build({ nonce: 'transient' })
  const failure = new Error('store unavailable')
  commit.fail(failure)
  await commit.send()
  await expect.poll(() => f.attempts).toHaveLength(1)
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  await expect(f.member.peer.resync()).rejects.toBe(failure)
  await expect(f.member.peer.resync()).rejects.toBe(failure)
  commit.heal()
  for (let step = 0; step < 40 && f.mls.epoch() === 1; step++)
    await vi.advanceTimersByTimeAsync(1000)
  expect(f.mls.epoch()).toBe(2)
  vi.useRealTimers()
  await f.seal()
})

test('a throw at an unchanged epoch number keeps its rotation unresolved', async () => {
  const f = await createAnchoredApplyFixture()
  const ambiguous = await f.build({ nonce: 'ambiguous', epoch: 0, external: true })
  const winner = await f.build({ nonce: 'winner' })
  const failure = new Error('store unavailable')
  ambiguous.fail(failure)
  await ambiguous.send()
  await expect(f.member.peer.resync()).rejects.toBe(failure)
  expect(await f.pending()).toMatchObject({
    advance: ambiguous.digest,
    epochBefore: 1,
    epochAfter: 1,
  })
  await winner.send()
  await winner.adopt()
  await expect(f.member.peer.resync()).rejects.toThrow('earlier anchor rotation is unresolved')
  expect(f.mls.epoch()).toBe(1)
})

test('a restart captures a thrown rotation that landed durably', async () => {
  const f = await createAnchoredApplyFixture()
  const commit = await f.build({ nonce: 'landed', removes: ['carol'] })
  const failure = new Error('acknowledgement lost')
  commit.fail(failure)
  await commit.send()
  await expect(f.member.peer.resync()).rejects.toBe(failure)
  expect(f.member.peer.anchorEpoch()).toBe(1)
  await f.member.peer.dispose()
  f.mls.adopt(commit.commit)
  const restarted = f.restart()
  await restarted.peer.resync()
  expect(restarted.peer.anchorEpoch()).toBe(2)
})

test('a commit thrown from a delivery is retried by the durable app pull', async () => {
  const f = await createAnchoredApplyFixture({ durable: true })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const commit = await f.build({ nonce: 'idle' })
  commit.fail(new Error('store unavailable'))
  await commit.send()
  await vi.advanceTimersByTimeAsync(0)
  expect(f.attempts).toEqual([commit.digest])
  commit.heal()
  for (let step = 0; step < 10 && f.mls.epoch() === 1; step++)
    await vi.advanceTimersByTimeAsync(1000)
  expect(f.mls.epoch()).toBe(2)
})

test('a throw after the epoch moved keeps its rotation until it can be captured', async () => {
  const f = await createAnchoredApplyFixture()
  const moved = await f.build({ nonce: 'moved', removes: ['carol'] })
  moved.fail(new Error('store unavailable'))
  const rosterEntries = f.mls.rosterEntries.bind(f.mls)
  f.onFailure(() => {
    f.mls.adopt(moved.commit)
    f.mls.rosterEntries = async () => {
      throw new Error('roster unavailable')
    }
  })
  await moved.send()
  await expect.poll(() => f.attempts).toEqual([moved.digest])
  f.mls.rosterEntries = rosterEntries
  await moved.adopt()
  await f.member.peer.resync()
  const next = await f.build({ nonce: 'next', epoch: 2, after: moved.commit })
  await next.send()
  await f.member.peer.resync()
  expect(f.mls.epoch()).toBe(3)
  expect(f.member.peer.anchorEpoch()).toBe(2)
})
