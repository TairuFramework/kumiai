import { expect, test, vi } from 'vitest'

import { createRecoveryScheduler, DEFAULT_RECOVERY_COOLDOWN_MS } from '../src/recovery-scheduler.js'

test('one attempt per group with a shared cooldown from start and no trailing attempt', async () => {
  let clock = 0
  const releases: Array<() => void> = []
  const recover = vi.fn(() => {
    return new Promise<void>((resolve) => {
      releases.push(resolve)
    })
  })
  const onStarted = vi.fn()
  const scheduler = createRecoveryScheduler({
    recover,
    onStarted,
    cooldownMs: 1000,
    monotonicNow: () => clock,
  })
  scheduler.report({ groupID: 'g1', reason: 'first' })
  clock = 1500
  scheduler.report({ groupID: 'g1', reason: 'second' })
  scheduler.report({ groupID: 'g2', reason: 'first' })
  expect(recover.mock.calls).toEqual([
    [{ groupID: 'g1', reason: 'first' }],
    [{ groupID: 'g2', reason: 'first' }],
  ])
  for (const release of releases.splice(0)) release()
  await Promise.resolve()
  await Promise.resolve()
  expect(recover).toHaveBeenCalledTimes(2)
  scheduler.report({ groupID: 'g1', reason: 'second' })
  expect(recover).toHaveBeenCalledTimes(3)
  releases.shift()?.()
  await Promise.resolve()
  await Promise.resolve()
  clock = 2000
  scheduler.report({ groupID: 'g1', reason: 'first' })
  expect(recover).toHaveBeenCalledTimes(3)
  clock = 2500
  scheduler.report({ groupID: 'g1', reason: 'first' })
  expect(recover).toHaveBeenCalledTimes(4)
  expect(onStarted).toHaveBeenCalledTimes(4)
  scheduler.dispose()
  clock = 5000
  scheduler.report({ groupID: 'g2', reason: 'second' })
  expect(recover).toHaveBeenCalledTimes(4)
  for (const release of releases) release()
})

test('failed attempts report errors and free the group after cooldown', async () => {
  let clock = 0
  const error = new Error('no responder')
  const recover = vi.fn(async () => {
    throw error
  })
  const onError = vi.fn()
  const scheduler = createRecoveryScheduler({
    recover,
    onError,
    cooldownMs: 10,
    monotonicNow: () => clock,
  })
  scheduler.report({ groupID: 'g', reason: 'first' })
  await Promise.resolve()
  await Promise.resolve()
  expect(onError).toHaveBeenCalledWith({ groupID: 'g', reason: 'first', error })
  clock = 9
  scheduler.report({ groupID: 'g', reason: 'second' })
  expect(recover).toHaveBeenCalledOnce()
  clock = 10
  scheduler.report({ groupID: 'g', reason: 'second' })
  expect(recover).toHaveBeenCalledTimes(2)
})

test('default cooldown is sixty seconds', async () => {
  let clock = 0
  const recover = vi.fn(async () => {})
  const scheduler = createRecoveryScheduler({ recover, monotonicNow: () => clock })
  scheduler.report({ groupID: 'g', reason: 'first' })
  await Promise.resolve()
  await Promise.resolve()
  expect(DEFAULT_RECOVERY_COOLDOWN_MS).toBe(60_000)
  clock = 59_999
  scheduler.report({ groupID: 'g', reason: 'second' })
  expect(recover).toHaveBeenCalledOnce()
  clock = 60_000
  scheduler.report({ groupID: 'g', reason: 'second' })
  expect(recover).toHaveBeenCalledTimes(2)
})
