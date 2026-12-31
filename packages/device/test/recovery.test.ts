import { createRuntime, getScheduler } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import { createDeviceRecovery } from '../src/recovery.js'

const controls: Array<{ dispose(): void }> = []
afterEach(() => {
  for (const control of controls.splice(0)) control.dispose()
  vi.useRealTimers()
})
function setup({ isLocal }: { isLocal?: boolean } = {}) {
  vi.useFakeTimers()
  let eligible = true
  let epoch = 0
  const eligibleCheck = vi.fn(() => eligible)
  const run = vi.fn(async () => ({ advanced: false }))
  const onAdvanced = vi.fn()
  const runtime = createRuntime({ monotonicNow: Date.now })
  const scheduler = getScheduler(runtime)
  const control = createDeviceRecovery({
    groupID: 'group',
    isLocal,
    runtime,
    scheduler,
    eligible: eligibleCheck,
    epoch: () => epoch,
    run,
  })
  control.events.on('advanced', onAdvanced)
  controls.push(control)
  return {
    control,
    scheduler,
    run,
    onAdvanced,
    eligibleCheck,
    remove: () => {
      eligible = false
    },
    advance: () => {
      epoch++
    },
  }
}
test('reports during recovery and cooldown coalesce without being lost', async () => {
  const { control, run } = setup()
  const release = Promise.withResolvers<{ advanced: boolean }>()
  run.mockImplementationOnce(() => release.promise)
  control.report('stateMismatch')
  await vi.advanceTimersByTimeAsync(0)
  control.report('ratchetWindow')
  control.report('stateMismatch')
  release.resolve({ advanced: true })
  await vi.advanceTimersByTimeAsync(59_999)
  expect(run).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(run).toHaveBeenCalledTimes(2)
})
test('manual recovery skips cooldown, joins running work and clears earlier reports on advancement', async () => {
  const { control, run } = setup()
  await control.recover()
  control.report('stateMismatch')
  const release = Promise.withResolvers<{ advanced: boolean }>()
  run.mockImplementationOnce(() => release.promise)
  const first = control.recover()
  const second = control.recover()
  release.resolve({ advanced: true })
  await Promise.all([first, second])
  await vi.advanceTimersByTimeAsync(60_000)
  expect(run).toHaveBeenCalledTimes(2)
})
for (const reason of ['refused', 'renewal-required'] as const) {
  test(`${reason} holds automatic recovery until manual recovery`, async () => {
    const { control, run } = setup()
    control.observe({
      groupID: 'group',
      attemptID: 'one',
      trigger: 'automatic',
      phase: 'failed',
      reason,
    })
    control.report('stateMismatch')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(run).not.toHaveBeenCalled()
    await control.recover()
    expect(run).toHaveBeenCalledTimes(1)
  })
}
test('an epoch change releases a renewal hold', async () => {
  const { control, run, advance } = setup()
  control.observe({
    groupID: 'group',
    attemptID: 'one',
    trigger: 'automatic',
    phase: 'failed',
    reason: 'renewal-required',
  })
  advance()
  control.report('stateMismatch')
  await vi.advanceTimersByTimeAsync(60_000)
  expect(run).toHaveBeenCalledTimes(1)
})
test('timer rechecks eligibility and disposal clears timers and ignores late events', async () => {
  const { control, run, remove, eligibleCheck } = setup()
  await control.recover()
  control.report('stateMismatch')
  remove()
  eligibleCheck.mockClear()
  await vi.advanceTimersByTimeAsync(60_000)
  expect(eligibleCheck).toHaveBeenCalledTimes(1)
  expect(run).toHaveBeenCalledTimes(1)
  control.dispose()
  control.observe({ groupID: 'group', attemptID: 'old', trigger: 'automatic', phase: 'started' })
  expect(control.state().recovery).toBe('idle')
  expect(vi.getTimerCount()).toBe(0)
})

test('a report inside cooldown is retained and disposal cancels its timer', async () => {
  const { control, run } = setup()
  await control.recover()
  await vi.advanceTimersByTimeAsync(10_000)
  control.report('stateMismatch')
  await vi.advanceTimersByTimeAsync(49_999)
  expect(run).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(run).toHaveBeenCalledTimes(2)
  control.report('stateMismatch')
  expect(vi.getTimerCount()).toBe(1)
  control.dispose()
  expect(vi.getTimerCount()).toBe(0)
  await vi.advanceTimersByTimeAsync(60_000)
  expect(run).toHaveBeenCalledTimes(2)
})

test('late starts cannot replace completed recovery notices', () => {
  const { control } = setup()
  control.observe({ groupID: 'group', attemptID: 'done', trigger: 'automatic', phase: 'succeeded' })
  control.observe({ groupID: 'group', attemptID: 'done', trigger: 'automatic', phase: 'started' })
  expect(control.state().recovery).toBe('idle')
})

for (const confidence of ['claimed', 'observed', 'authenticated'] as const) {
  test(`${confidence} strand observes RPC recovery without starting another`, async () => {
    const { control, run } = setup()
    control.strand({
      groupID: 'group',
      confidence,
      kind: 'retention-gap',
      position: '1',
      localEpoch: 0,
      claimedEpoch: null,
      commitDigest: null,
    })
    expect(control.state().recovery).toBe(confidence === 'claimed' ? 'idle' : 'stranded')
    await vi.advanceTimersByTimeAsync(60_000)
    expect(run).not.toHaveBeenCalled()
  })
}

test('a manual call from a synchronous health listener joins the attempt being announced', async () => {
  const run = vi.fn(async () => ({ advanced: true }))
  let joined: Promise<{ advanced: boolean }> | undefined
  const runtime = createRuntime()
  const control = createDeviceRecovery({
    groupID: 'group',
    runtime,
    scheduler: getScheduler(runtime),
    eligible: () => true,
    run,
  })
  control.events.on('changed', () => {
    if (control.state().recovery === 'running' && joined == null) {
      joined = Promise.resolve({ advanced: false })
      joined = control.recover()
    }
  })
  controls.push(control)
  await control.recover()
  await joined
  expect(run).toHaveBeenCalledTimes(1)
})

test('manual recovery without advancement keeps the report that was already waiting', async () => {
  const { control, run } = setup()
  await control.recover()
  control.report('stateMismatch')
  await control.recover()
  expect(run).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(60_000)
  expect(run).toHaveBeenCalledTimes(3)
})

test('a failed attempt remains stranded after its non-advancing result is returned', async () => {
  const { control, run } = setup()
  run.mockImplementationOnce(async () => {
    control.observe({
      groupID: 'group',
      attemptID: 'failed',
      trigger: 'consumer',
      phase: 'failed',
      reason: 'no-responder',
    })
    return { advanced: false }
  })
  await control.recover()
  expect(control.state().recovery).toBe('stranded')
})

test('a renewal hold with no observable epoch remains held', async () => {
  vi.useFakeTimers()
  const run = vi.fn(async () => ({ advanced: false }))
  const runtime = createRuntime()
  const control = createDeviceRecovery({
    groupID: 'group',
    runtime,
    scheduler: getScheduler(runtime),
    eligible: () => true,
    run,
  })
  controls.push(control)
  control.observe({
    groupID: 'group',
    attemptID: 'renewal',
    trigger: 'automatic',
    phase: 'failed',
    reason: 'renewal-required',
  })
  control.report('stateMismatch')
  await vi.advanceTimersByTimeAsync(60_000)
  expect(run).not.toHaveBeenCalled()
})

test('disposal from a running health notification prevents the deferred attempt', async () => {
  const run = vi.fn(async () => ({ advanced: true }))
  const runtime = createRuntime()
  const control = createDeviceRecovery({
    groupID: 'group',
    runtime,
    scheduler: getScheduler(runtime),
    eligible: () => true,
    run,
  })
  control.events.on('changed', () => {
    if (control.state().recovery === 'running') control.dispose()
  })
  await expect(control.recover()).rejects.toThrow('unavailable')
  expect(run).not.toHaveBeenCalled()
})

test('a caught-up cursor clears a strand without clearing the RPC refusal hold', () => {
  const { control } = setup()
  const observation = {
    groupID: 'group',
    confidence: 'observed' as const,
    kind: 'retention-gap' as const,
    position: '1',
    localEpoch: 0,
    claimedEpoch: null,
    commitDigest: null,
  }
  control.strand(observation)
  control.caughtUp()
  expect(control.state()).toEqual({ recovery: 'idle', refused: false })
  control.observe({
    groupID: 'group',
    attemptID: 'refusal',
    trigger: 'automatic',
    phase: 'failed',
    reason: 'refused',
  })
  control.caughtUp()
  expect(control.state()).toMatchObject({ recovery: 'stranded', refused: true })
})

test('an epoch advance and a caught-up cursor keep the refusal hold until manual recovery, as RPC does', async () => {
  const { control, run, advance } = setup()
  control.observe({
    groupID: 'group',
    attemptID: 'refused',
    trigger: 'automatic',
    phase: 'failed',
    reason: 'refused',
  })
  advance()
  control.epochChanged()
  control.caughtUp()
  control.report('stateMismatch')
  await vi.advanceTimersByTimeAsync(60_000)
  expect(control.state().refused).toBe(true)
  expect(run).not.toHaveBeenCalled()
  await control.recover()
  expect(run).toHaveBeenCalledTimes(1)
})

test('a failed automatic attempt is retried with backoff until one succeeds', async () => {
  const { control, run } = setup()
  run.mockRejectedValue(new Error('storage unavailable'))
  control.report('ratchetWindow')
  await vi.advanceTimersByTimeAsync(0)
  expect(run).toHaveBeenCalledTimes(1)
  expect(control.state().recovery).toBe('stranded')
  await vi.advanceTimersByTimeAsync(119_999)
  expect(run).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(run).toHaveBeenCalledTimes(2)
  await vi.advanceTimersByTimeAsync(240_000)
  expect(run).toHaveBeenCalledTimes(3)
  run.mockResolvedValue({ advanced: true })
  await vi.advanceTimersByTimeAsync(480_000)
  expect(run).toHaveBeenCalledTimes(4)
  expect(control.state().recovery).toBe('idle')
  await vi.advanceTimersByTimeAsync(3_600_000)
  expect(run).toHaveBeenCalledTimes(4)
})

test('a caught-up cursor keeps a failed recovery stranded and still retries it', async () => {
  const { control, run } = setup()
  run.mockRejectedValueOnce(new Error('storage unavailable'))
  control.report('ratchetWindow')
  await vi.advanceTimersByTimeAsync(0)
  control.caughtUp()
  expect(control.state().recovery).toBe('stranded')
  await vi.advanceTimersByTimeAsync(120_000)
  expect(run).toHaveBeenCalledTimes(2)
})

for (const moved of [true, false])
  test(`a report made during a successful RPC recovery is ${moved ? 'dropped once the epoch moved' : 'kept in the same epoch'}`, async () => {
    const { control, run, advance } = setup()
    const event = { groupID: 'group', attemptID: 'rpc', trigger: 'automatic' as const }
    control.observe({ ...event, phase: 'started' })
    control.report('ratchetWindow')
    if (moved) advance()
    control.observe({ ...event, phase: 'succeeded' })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(run).toHaveBeenCalledTimes(moved ? 0 : 1)
  })

test('an attempt that RPC reports as failed is repeated, although it does not throw', async () => {
  const { control, run } = setup()
  run.mockImplementation(async () => {
    control.observe({
      groupID: 'group',
      attemptID: `attempt-${run.mock.calls.length}`,
      trigger: 'consumer',
      phase: 'failed',
      reason: 'bootstrap-failed',
    })
    return { advanced: false }
  })
  control.report('ratchetWindow')
  await vi.advanceTimersByTimeAsync(0)
  expect(run).toHaveBeenCalledTimes(1)
  expect(control.state().recovery).toBe('stranded')
  await vi.advanceTimersByTimeAsync(120_000)
  expect(run).toHaveBeenCalledTimes(2)
})

test('a recovery that fails after RPC succeeded is reported as stranded', async () => {
  const { control, run } = setup()
  run.mockImplementation(async () => {
    control.observe({
      groupID: 'group',
      attemptID: 'attempt',
      trigger: 'consumer',
      phase: 'succeeded',
    })
    throw new Error('receipt storage unavailable')
  })
  await expect(control.recover()).rejects.toThrow('receipt storage unavailable')
  expect(control.state().recovery).toBe('stranded')
})

test('a manual recovery of a stopped group keeps the refusal', async () => {
  const { control, remove } = setup()
  control.observe({
    groupID: 'group',
    attemptID: 'refused',
    trigger: 'automatic',
    phase: 'failed',
    reason: 'refused',
  })
  remove()
  await expect(control.recover()).rejects.toThrow('unavailable')
  expect(control.state().refused).toBe(true)
})

test('a group that is not proven is stranded and recovers until it is proven', async () => {
  const { control, run } = setup()
  control.report('unproven')
  expect(control.state().recovery).toBe('stranded')
  await vi.advanceTimersByTimeAsync(0)
  expect(run).toHaveBeenCalledTimes(1)
  expect(control.state().recovery).toBe('stranded')
  run.mockResolvedValueOnce({ advanced: true })
  await vi.advanceTimersByTimeAsync(119_999)
  expect(run).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(run).toHaveBeenCalledTimes(2)
  expect(control.state().recovery).toBe('stranded')
  run.mockImplementationOnce(async () => {
    control.caughtUp()
    return { advanced: true }
  })
  await vi.advanceTimersByTimeAsync(240_000)
  expect(run).toHaveBeenCalledTimes(3)
  expect(control.state().recovery).toBe('idle')
  await vi.advanceTimersByTimeAsync(3_600_000)
  expect(run).toHaveBeenCalledTimes(3)
})

test('a proven group drops the report of a missing proof and no other', async () => {
  const { control, run } = setup()
  await control.recover()
  control.report('unproven')
  control.caughtUp()
  expect(control.state().recovery).toBe('idle')
  await vi.advanceTimersByTimeAsync(600_000)
  expect(run).toHaveBeenCalledTimes(1)
  await control.recover()
  control.report('unproven')
  control.report('ratchetWindow')
  control.caughtUp()
  expect(control.state().recovery).toBe('stranded')
  await vi.advanceTimersByTimeAsync(60_000)
  expect(run).toHaveBeenCalledTimes(3)
})

test('a missing proof keeps a refusal and is dropped with the group', async () => {
  const { control, run, remove } = setup()
  control.observe({
    groupID: 'group',
    attemptID: 'refused',
    trigger: 'automatic',
    phase: 'failed',
    reason: 'refused',
  })
  control.report('unproven')
  expect(control.state().refused).toBe(true)
  await vi.advanceTimersByTimeAsync(600_000)
  expect(run).not.toHaveBeenCalled()
  const removed = setup()
  removed.remove()
  removed.control.report('unproven')
  expect(removed.control.state().recovery).toBe('idle')
  remove()
})

test('a group without a hub is stranded and does not recover', async () => {
  const { control, run } = setup({ isLocal: true })
  control.report('unproven')
  await vi.advanceTimersByTimeAsync(3_600_000)
  expect(control.state().recovery).toBe('stranded')
  expect(run).not.toHaveBeenCalled()
})

test('a recovery that RPC ran asks for a new proof', () => {
  const { control, onAdvanced } = setup()
  const event = { groupID: 'group', attemptID: 'rpc', trigger: 'automatic' as const }
  control.report('unproven')
  control.observe({ ...event, phase: 'started' })
  control.observe({ ...event, phase: 'succeeded' })
  expect(control.state().recovery).toBe('stranded')
  expect(onAdvanced).toHaveBeenCalledTimes(1)
  control.caughtUp()
  expect(control.state().recovery).toBe('idle')
})

test('a recovery of the device asks for a new proof itself', async () => {
  const { control, run, onAdvanced } = setup()
  run.mockImplementationOnce(async () => {
    const event = { groupID: 'group', attemptID: 'own', trigger: 'automatic' as const }
    control.observe({ ...event, phase: 'started' })
    control.observe({ ...event, phase: 'succeeded' })
    expect(control.state().recovery).toBe('running')
    control.caughtUp()
    return { advanced: true }
  })
  control.report('unproven')
  await vi.advanceTimersByTimeAsync(0)
  expect(run).toHaveBeenCalledTimes(1)
  expect(onAdvanced).not.toHaveBeenCalled()
  expect(control.state().recovery).toBe('idle')
})

test('a waiting recovery is work of the given scheduler until it is disposed', async () => {
  const { control, scheduler } = setup()
  await control.recover()
  control.report('stateMismatch')
  expect(scheduler.pending()).toMatchObject([{ name: 'group recovery', kind: 'alarm' }])
  control.dispose()
  expect(scheduler.pending()).toEqual([])
})

test('failed recoveries wait longer up to ten times the cooldown', async () => {
  const { control, run } = setup()
  run.mockRejectedValue(new Error('offline'))
  control.report('unproven')
  await vi.advanceTimersByTimeAsync(0)
  let calls = 1
  for (const minutes of [2, 4, 8, 10, 10]) {
    await vi.advanceTimersByTimeAsync(minutes * 60_000 - 1)
    expect(run).toHaveBeenCalledTimes(calls)
    await vi.advanceTimersByTimeAsync(1)
    expect(run).toHaveBeenCalledTimes(++calls)
  }
})
