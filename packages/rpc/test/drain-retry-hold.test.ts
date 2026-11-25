import { createMemorySourceWire, createMemorySourceWireAuthority } from '@kumiai/rpc-conformance'
import { defer } from '@sozai/async'
import { afterEach, expect, test, vi } from 'vitest'

import type { EvictionReport } from '../src/admission.js'
import { giveUpAppDrain, sourceDrainAdmission } from '../src/app-drain-giveup.js'
import type { DrainAuthority } from '../src/app-lane.js'
import type { CheckpointRecord } from '../src/checkpoint-types.js'
import { createCheckpointWorker } from '../src/checkpoint-worker.js'
import type { AppDrainExemption, GroupCrypto } from '../src/crypto.js'
import * as coordinatorModule from '../src/drain-coordinator.js'
import {
  AppDrainCoordinatorDisposedError,
  createDrainCoordinator,
} from '../src/drain-coordinator.js'
import type { ObligationSegment } from '../src/drain-obligations.js'
import * as operationModule from '../src/drain-operation.js'
import * as traversalModule from '../src/drain-traversal.js'
import type { GroupTransaction, TransactionWriteOutcome } from '../src/handler-completion.js'
import { createHubMux } from '../src/hub-mux.js'
import { removalLifecycle } from '../src/removal.js'
import { FakeHub } from './fixtures/fake-hub.js'
import { makeMLSPeer } from './fixtures/peer.js'

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

async function fixture(clock?: () => number) {
  vi.useFakeTimers()
  const now = clock ?? Date.now
  const key = { groupID: 'memory-group', incarnation: 1 }
  const report: EvictionReport = {
    key,
    lifecycleGeneration: 1,
    transition: 'removal',
    path: 'received',
    fromEpoch: 1,
    toEpoch: 1,
    removal: true,
    evicted: [1],
  }
  const mux = createHubMux({
    hub: new FakeHub(),
    localDID: 'bob',
    sourceWire: createMemorySourceWire(key),
    onReceiveEnded() {},
  })
  let unreadable = false
  const pending = {
    exemptions: async (): Promise<Array<AppDrainExemption>> => [],
    abandon: async (_input: unknown) => true,
  }
  const isAdopted = vi.fn(async () => adopted)
  let authority: DrainAuthority = 'open'
  let adopted = false
  let version = 0
  let holds = 0
  let lowest = Number.POSITIVE_INFINITY
  const publication = vi.fn(async () => ({ sequenceID: '1' }))
  let records: Array<CheckpointRecord> = [
    {
      kind: 'publication',
      id: 'debt',
      key,
      factID: 'fact',
      frame: new Uint8Array([1]),
      publishID: 'publish',
      accepted: false,
      nextHeartbeatAt: null,
    },
  ]
  const worker = createCheckpointWorker({
    key,
    recoverySecret: new Uint8Array(32),
    now,
    random: () => 0,
    networkAllowed: () => true,
    mux: {
      onInbound: () => () => {},
      publish: publication,
      fetchTopic: async () => ({ messages: [], head: null, oldest: null, gap: false }),
    },
    checkpoints: {
      readRecords: async () => structuredClone(records),
      signInstalled: async () => new Uint8Array([1]),
      compare: async () => ({ kind: 'invalid' }),
      exportCheckpoints: async () => [],
      checkpointFact: async () => null,
      checkpointCoverage: async () => ({
        groupID: key.groupID,
        current: null,
        retained: [],
        effectiveFloor: null,
        gaps: [],
      }),
      importCheckpoint: async () => {},
      forkNotices: async () => [],
      ackForkNotice: async () => {},
      events: async () => [],
      updateRecords: async (change) => {
        records = records.filter(
          (row) =>
            !change.put?.some((next) => next.id === row.id) && !change.remove?.includes(row.id),
        )
        records.push(...structuredClone(change.put ?? []))
      },
    },
  })
  let snapshots = 0
  const segments: Array<ObligationSegment> = []
  const relevantProtocols = new Set<string>()
  const coordinator = createDrainCoordinator({
    key,
    mux,
    now,
    initialised: Promise.resolve(),
    relevantProtocols,
    durableClock: { current: () => version },
    holdCheckpoints: () => {
      holds++
      const release = worker.hold()
      return () => {
        holds--
        lowest = Math.min(lowest, holds)
        release()
      }
    },
    isAdopted,
    unreadableSource: () => unreadable,
    crypto: {
      frameEpoch: () => 1,
      pending,
    } as unknown as GroupCrypto,
    lane: {
      heldFrames: () => {
        snapshots++
        return []
      },
      retentionDrain: () => ({
        authority: () => authority,
        segments: () => segments,
        frontier: async () => null,
        walk: { frontier: () => null, version: () => 0 },
        stage: async () => {
          throw new Error('No frames')
        },
      }),
    },
  })
  cleanups.push(
    () => mux.dispose(),
    () => worker.dispose(),
    () => coordinator.dispose(),
  )
  const context = coordinator.context()
  const admit = () => {
    const token = context.admit(report)
    if (token === null) throw new Error('Missing token')
    return token
  }
  const refuse = () => {
    const token = admit()
    version++ // An external canonical writer, independent of the checkpoint worker.
    expect(context.validate(token, { startVersion: () => version })).toBe(false)
    context.settled?.(token)
  }
  const initial = admit()
  await worker.start()
  context.settled?.(initial)
  refuse()
  expect(holds).toBe(1)
  expect(publication).not.toHaveBeenCalled()
  return {
    coordinator,
    snapshots: () => snapshots,
    retainFrame: () => {
      relevantProtocols.add('chat')
      segments.push({ anchorEpoch: 1, departedAt: null, topics: new Map([['chat', 'topic:chat']]) })
      const frame = { topicID: 'topic:chat', logPosition: '001', bytes: new Uint8Array([41, 42]) }
      mux.retainedIngress().add(frame)
      context.admit(report)
      mux.retainedIngress().release(frame.topicID, frame.logPosition)
      return frame
    },
    pending,
    isAdopted,
    setUnreadable: (value = true) => {
      unreadable = value
    },
    context,
    report,
    mux,
    admit,
    refuse,
    holds: () => holds,
    foreignWrite: () => {
      version++
    },
    fenceContext: { startVersion: () => version },
    resetLowest: () => {
      lowest = holds
    },
    lowest: () => lowest,
    setAuthority: (value: DrainAuthority) => {
      authority = value
    },
    adopt: () => {
      adopted = true
    },
    async resumed() {
      expect(holds, 'all checkpoint holds released').toBe(0)
      await worker.resume()
      expect(publication, 'checkpoint publication resumes').toHaveBeenCalledTimes(1)
    },
  }
}

test.each(['successor', 'manual-recovery', 'skip'] as const)(
  'give-up %s releases retry suppression without another admit',
  async (cause) => {
    const f = await fixture()
    await f.coordinator.giveUp(cause, { unknownExtent: true })
    await f.resumed()
  },
)

test('closed authority releases retry suppression', async () => {
  const f = await fixture()
  f.setAuthority('closed')
  f.coordinator.retryNow()
  await vi.advanceTimersByTimeAsync(0)
  await f.resumed()
})

test('host refusal without a caller retry releases after coverage and one backoff', async () => {
  const f = await fixture()
  await vi.advanceTimersByTimeAsync(100)
  expect(f.coordinator.detail()).toBeNull()
  expect(f.holds()).toBe(1)
  await vi.advanceTimersByTimeAsync(199)
  expect(f.holds()).toBe(1)
  await vi.advanceTimersByTimeAsync(1)
  await f.resumed()
})

test('re-admission transfers the hold without a gap', async () => {
  const f = await fixture()
  f.resetLowest()
  const token = f.admit()
  expect(f.lowest()).toBe(1)
  expect(f.holds()).toBe(1)
  f.context.settled?.(token)
  await f.resumed()
})

test.each(['supersession', 'adoption', 'dispose'] as const)(
  '%s releases retry suppression',
  async (exit) => {
    const f = await fixture()
    if (exit === 'supersession') {
      const token = f.context.admit({ ...f.report, transition: 'next' })
      if (token !== null) f.context.settled?.(token)
    } else if (exit === 'adoption') {
      f.adopt()
      await f.coordinator.refreshExemptions()
    } else f.coordinator.dispose()
    await f.resumed()
  },
)

test('external contention yields checkpoints after one protected retry', async () => {
  const f = await fixture()
  f.refuse()
  await f.resumed()
  f.refuse()
  expect(f.holds()).toBe(1)
  f.coordinator.dispose()
})

test.each(['observation', 'retained-ingress', 'occurrence'] as const)(
  '%s refusal uses retry suppression too',
  async (reason) => {
    const f = await fixture()
    const token = f.admit()
    // First finish the preceding retry, so this is an unprotected new attempt.
    f.context.settled?.(token)
    const next = f.admit()
    if (reason === 'observation')
      vi.spyOn(f.mux, 'observationHealth').mockReturnValue(next.observationHealth + 1)
    else if (reason === 'retained-ingress')
      f.mux.retainedIngress().add({ topicID: 'app', logPosition: '1', bytes: new Uint8Array([1]) })
    else next.version--
    expect(f.context.validate(next, { startVersion: () => next.durable.writeVersion })).toBe(false)
    f.context.settled?.(next)
    expect(f.holds()).toBe(1)
    f.coordinator.dispose()
    await f.resumed()
  },
)

async function peerFixture(now?: () => number) {
  const f = await fixture(now)
  const capture = vi
    .spyOn(coordinatorModule, 'createDrainCoordinator')
    .mockReturnValue(f.coordinator)
  const authority = createMemorySourceWireAuthority(f.report.key)
  const member = makeMLSPeer(new FakeHub(), 'bob', new Uint8Array(32).fill(7), {
    sourceWire: authority.gate,
  })
  capture.mockRestore()
  cleanups.push(async () => {
    await member.peer.dispose()
    await member.peer.drained()
  })
  await member.peer.replay()
  const lifecycle = removalLifecycle(sourceDrainAdmission(member.peer))
  if (lifecycle === undefined) throw new Error('Missing removal lifecycle')
  return { ...f, peer: member.peer, lifecycle, authority }
}

test.each(['removal abandon', 'switch refusal', 'switch cancellation'] as const)(
  '%s cancels the live peer retry and resumes checkpoints',
  async () => {
    const f = await peerFixture()
    f.lifecycle.retry(f.report, new Error('Retry preparation'))
    f.lifecycle.captureAbandon(f.report)()
    expect(f.coordinator.detail()).toBeNull()
    await f.resumed()
    // An obsolete cancellation must not cancel a new transition's retry.
    f.coordinator.retrySubmission(
      f.coordinator.selectCandidate('control', { ...f.report, transition: 'new' }),
      new Error('New attempt'),
    )
    f.lifecycle.captureAbandon(f.report)()
    expect(f.holds()).toBe(1)
    f.coordinator.cancel(f.coordinator.operation({ ...f.report, transition: 'new' }))
  },
)

test('a source-drain exception cancels its pending retry', async () => {
  const f = await peerFixture()
  const error = new Error('Host refused source drain')
  vi.spyOn(
    f.coordinator.contextFor(f.coordinator.selectCandidate('source', f.report)),
    'admit',
  ).mockImplementation(() => {
    throw error
  })
  await expect(f.peer.drainSource(f.report)).rejects.toBe(error)
  expect(f.peer.appDrain()).toMatchObject({ lastError: error, nextRetryAt: null })
  await f.resumed()
})

test('give-up fences a parked source drain and cancels its retry', async () => {
  const f = await peerFixture()
  const admit = vi
    .spyOn(f.coordinator.contextFor(f.coordinator.selectCandidate('source', f.report)), 'admit')
    .mockReturnValue(null)
  const pending = f.peer.drainSource(f.report)
  await giveUpAppDrain(f.peer, 'successor')
  expect(await pending).toEqual({ kind: 'aborted', reason: 'fenced' })
  admit.mockRestore()
  await f.resumed()
})

test('another refusal while the retry hold is held releases rather than overwriting it', async () => {
  const f = await fixture()
  // The adapter's retry notification for the same validation must not count twice.
  f.coordinator.retrySubmission(
    f.coordinator.selectCandidate('control', f.report),
    new Error('same refusal'),
  )
  expect(f.holds()).toBe(1)
  f.coordinator.retrySubmission(
    f.coordinator.selectCandidate('control', f.report),
    new Error('another refusal'),
  )
  await f.resumed()
  f.coordinator.retrySubmission(
    f.coordinator.selectCandidate('control', f.report),
    new Error('next refusal'),
  )
  expect(f.holds()).toBe(1)
  f.coordinator.dispose()
})

test('a stopped source returns fenced and releases its retry hold', async () => {
  const f = await peerFixture()
  f.lifecycle.close()
  await expect(f.peer.drainSource(f.report)).resolves.toEqual({ kind: 'aborted', reason: 'fenced' })
  await f.resumed()
})

test('a late validation after disposal cannot retake a checkpoint hold', async () => {
  const f = await fixture()
  const protectedToken = f.admit()
  f.context.settled?.(protectedToken)
  const token = f.admit()
  f.foreignWrite()
  f.coordinator.dispose()
  expect(f.context.validate(token, f.fenceContext)).toBe(false)
  await f.resumed()
})

test('fatal cancellation keeps its diagnostic while releasing checkpoint suppression', async () => {
  const f = await fixture()
  const fatal = new Error('Opened worker failed')
  f.coordinator.retrySubmission(f.coordinator.selectCandidate('control', f.report), fatal)
  f.coordinator.cancel(f.coordinator.operation(f.report), { error: fatal })
  // A queued prerequisite notification can arrive after the worker latches fatal.
  f.coordinator.yielded(f.coordinator.selectCandidate('control', f.report))
  f.coordinator.retryNow()
  await vi.advanceTimersByTimeAsync(1000)
  expect(f.context.admit(f.report)).toBeNull()
  expect(f.coordinator.detail()).toMatchObject({ lastError: fatal, nextRetryAt: null })
  await f.resumed()
  f.coordinator.dispose()
  expect(f.coordinator.detail()).toMatchObject({ lastError: fatal, nextRetryAt: null })
})

test.each(['skip', 'abandon', 'manual-recovery', 'successor'] as const)(
  'give-up of A preserves a concurrent source B retry (%s)',
  async (cause) => {
    const f = await peerFixture()
    f.setUnreadable()
    let release!: () => void
    let entered!: () => void
    const blocked = new Promise<void>((resolve) => {
      release = resolve
    })
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    vi.spyOn(f.pending, 'abandon').mockImplementation(async () => {
      entered()
      await blocked
      return true
    })
    const giveUp = f.coordinator.giveUp(cause, { unknownExtent: true })
    await started
    const b = { ...f.report, transition: 'source-B', path: 'replacement' as const }
    const draining = f.peer.drainSource(b)
    await vi.advanceTimersByTimeAsync(0)
    f.coordinator.retrySubmission(
      f.coordinator.selectCandidate('source', b),
      new Error('fetch-capacity'),
    )
    release()
    await expect(giveUp).resolves.toBeUndefined()
    expect(f.peer.appDrain(), 'B remains visible after A settles').not.toBeNull()
    expect(f.holds(), 'B keeps its checkpoint retry hold').toBe(1)
    const attempts = f.coordinator.detail()?.attempts ?? 0
    f.coordinator.retryNow()
    await vi.advanceTimersByTimeAsync(0)
    expect(f.coordinator.detail()?.attempts, 'retryNow restarts B').toBeGreaterThan(attempts)
    expect(f.peer.appDrain()).not.toBeNull()
    f.lifecycle.close()
    f.coordinator.retryNow()
    await draining
  },
)

test.each(['skip', 'abandon', 'manual-recovery', 'successor'] as const)(
  'control-slot replacement during initial refresh refuses the old decision (%s)',
  async (cause) => {
    const f = await fixture()
    f.setUnreadable()
    let release!: () => void
    let entered!: () => void
    const blocked = new Promise<void>((resolve) => {
      release = resolve
    })
    const started = new Promise<void>((resolve) => {
      entered = resolve
    })
    vi.spyOn(f.pending, 'exemptions').mockImplementationOnce(async () => {
      entered()
      await blocked
      return []
    })
    const abandon = vi.spyOn(f.pending, 'abandon')
    const givingUp = f.coordinator.giveUp(cause, { unknownExtent: true })
    await started
    f.coordinator.retrySubmission(
      f.coordinator.selectCandidate('control', { ...f.report, transition: 'source-B' }),
      new Error('retry B'),
    )
    release()
    await expect(givingUp).rejects.toMatchObject({ name: 'AppDrainSupersededError' })
    expect(abandon).not.toHaveBeenCalled()
    expect(f.coordinator.detail()?.transition).toBe('source-B')
  },
)

for (const entry of ['admit', 'yielded', 'retrySubmission'] as const) {
  test.each(['path', 'fromEpoch', 'toEpoch', 'removal', 'evicted'] as const)(
    `${entry} refuses a contradictory %s for an active selection without retiring it`,
    async (field) => {
      const f = await fixture()
      const report = { ...f.report, evicted: [...f.report.evicted] }
      if (field === 'path') report.path = 'own'
      else if (field === 'removal') report.removal = !report.removal
      else if (field === 'evicted') report.evicted.push(99)
      else report[field]++
      const call = () => {
        if (entry === 'admit') f.context.admit(report)
        else if (entry === 'yielded')
          f.coordinator.yielded(f.coordinator.selectCandidate('control', report))
        else
          f.coordinator.retrySubmission(
            f.coordinator.selectCandidate('control', report),
            new Error('Original submission failure'),
          )
      }
      expect(call).toThrow(new TypeError('Contradictory app drain report for active selection'))
      expect(f.holds()).toBe(1)
      const next = f.admit()
      f.context.settled?.(next)
      await f.resumed()
    },
  )
}

test('coverage completion leaves its operation quiescent without growing successful backoff', async () => {
  const create = vi.spyOn(operationModule, 'createDrainOperation')
  const f = await fixture()
  const operation = create.mock.results[0]?.value
  if (operation === undefined) throw new Error('Missing selected operation')
  await vi.advanceTimersByTimeAsync(100)
  expect(operation.phase()).toBe('covered')
  expect(operation.execution()).toMatchObject({ attempts: 2, nextRetryAt: null, backoffMs: 200 })
  await vi.advanceTimersByTimeAsync(1000)
  expect(operation.execution()).toMatchObject({ attempts: 2, nextRetryAt: null, backoffMs: 200 })
  await f.resumed()
})

test('recreating the same selection fences its old tokens and their releases', async () => {
  const f = await fixture()
  const old = f.admit()
  const b = f.context.admit({ ...f.report, transition: 'B' })
  if (b === null) throw new Error('Missing B token')
  const fresh = f.admit()
  expect(f.context.validate(old, f.fenceContext)).toBe(false)
  f.context.settled?.(old)
  f.context.settled?.(b)
  expect(f.holds()).toBe(1)
  expect(f.context.validate(fresh, f.fenceContext)).toBe(true)
  f.context.settled?.(fresh)
  await f.resumed()
})

test.each([
  'participant',
  'write-start',
  'in-flight',
  'rolled-back',
  'ambiguous',
  'regression',
  'committed',
] as const)('provider %s outcome gates token advancement', async (mode) => {
  const f = await fixture()
  const next = f.admit()
  const start = next.durable.writeVersion
  let outcome: TransactionWriteOutcome = { kind: 'pending' }
  let listener = () => {}
  const tx: GroupTransaction = {
    providerID: 'test-provider',
    groupID: next.key.groupID,
    startWriteVersion: () => start + (mode === 'write-start' ? 1 : 0),
    isRoot: () => mode !== 'participant',
    writeOutcome: () => outcome,
    onWriteOutcome: (callback) => {
      listener = callback
      return () => {}
    },
    onSubmit: () => {},
    onCommit: () => {},
    onRollback: () => {},
  }
  f.context.advanceExpected?.(next, tx)
  if (mode === 'in-flight') {
    expect(f.context.validate(next, f.fenceContext)).toBe(false)
  } else {
    outcome =
      mode === 'rolled-back' || mode === 'ambiguous'
        ? { kind: mode }
        : { kind: 'committed', writeVersion: start + (mode === 'regression' ? -1 : 1) }
    listener()
    expect(next.durable.writeVersion).toBe(mode === 'committed' ? start + 1 : start)
    expect(
      f.context.validate(next, { startVersion: () => start + (mode === 'committed' ? 1 : 0) }),
    ).toBe(mode === 'committed')
  }
  f.context.settled?.(next)
  f.coordinator.dispose()
  await f.resumed()
})

test.each(['freshness', 'existence'] as const)(
  'exemption token rechecks durable %s',
  async (guard) => {
    const f = await fixture()
    f.setUnreadable()
    const row: AppDrainExemption = {
      id: 'source-exemption',
      key: f.report.key,
      transition: f.report.transition,
      scope: { kind: 'source', key: f.report.key },
      cause: 'skip',
      at: Date.now(),
    }
    const read = vi.spyOn(f.pending, 'exemptions').mockResolvedValue([row])
    await f.coordinator.refreshExemptions()
    const next = f.admit()
    expect(next.basis).toBe('exemption')
    expect(f.context.validate(next, { startVersion: () => next.durable.writeVersion })).toBe(true)
    if (guard === 'freshness') f.foreignWrite()
    else {
      read.mockResolvedValue([])
      await f.coordinator.refreshExemptions()
    }
    expect(f.context.validate(next, { startVersion: () => next.durable.writeVersion })).toBe(false)
    f.context.settled?.(next)
    f.coordinator.dispose()
    await f.resumed()
  },
)

test('proof generation refuses an old token even if the observed health value returns', async () => {
  const f = await fixture()
  const old = f.admit()
  const health = vi.spyOn(f.mux, 'observationHealth').mockReturnValue(old.observationHealth + 1)
  const fresh = f.admit()
  health.mockRestore()
  expect(f.context.validate(old, f.fenceContext)).toBe(false)
  f.context.settled?.(old)
  f.context.settled?.(fresh)
  await f.resumed()
})

async function gatedOperationFixture() {
  const create = operationModule.createDrainOperation
  const entered = defer<void>()
  const release = defer<void>()
  let gateNext = false
  const capture = vi.spyOn(operationModule, 'createDrainOperation').mockImplementation((params) => {
    return create({
      ...params,
      run: async (handle) => {
        if (gateNext) {
          gateNext = false
          entered.resolve()
          await release.promise
        }
        await params.run(handle)
      },
    })
  })
  const f = await fixture()
  const operation = capture.mock.results[0]?.value
  if (operation === undefined) throw new Error('Missing selected operation')
  return {
    ...f,
    operation,
    entered,
    release,
    gate: () => {
      gateNext = true
    },
  }
}

test.each(['waiting', 'yield'] as const)(
  'grown backoff survives %s re-entry during a gated turn',
  async (entry) => {
    const f = await gatedOperationFixture()
    try {
      f.setUnreadable()
      for (const delay of [0, 100, 200, 400, 800, 1600]) await vi.advanceTimersByTimeAsync(delay)
      expect(f.operation.execution()).toMatchObject({ backoffMs: 6400, running: false })
      f.gate()
      await vi.advanceTimersByTimeAsync(3200)
      await f.entered.promise
      const attempts = f.operation.execution().attempts
      expect(f.operation.execution()).toMatchObject({ backoffMs: 6400, running: true })
      if (entry === 'yield') {
        f.coordinator.yielded(f.coordinator.selectCandidate('control', f.report))
        expect(f.operation.execution()).toMatchObject({ backoffMs: 6400, rerun: true })
      } else {
        f.setUnreadable(false)
        let during: ReturnType<typeof f.operation.execution> | undefined
        const stop = f.coordinator.onSettled(() => {
          stop()
          f.refuse()
          during = f.operation.execution()
        })
        f.release.resolve()
        await vi.advanceTimersByTimeAsync(0)
        expect(during).toMatchObject({ backoffMs: 6400, running: true, rerun: false })
      }
      f.release.resolve()
      await vi.advanceTimersByTimeAsync(0)
      expect(f.operation.execution()).toMatchObject({
        running: false,
        attempts: attempts + (entry === 'yield' ? 1 : 0),
        nextRetryAt: Date.now() + 6400,
        backoffMs: 12800,
      })
    } finally {
      f.release.resolve()
    }
  },
)

test.each([true, false])(
  'failed cancellation is terminal and non-throwing with keepDetail=%s',
  async (keepDetail) => {
    const f = await fixture()
    const fatal = new Error('Terminal opened failure')
    f.coordinator.retrySubmission(f.coordinator.selectCandidate('control', f.report), fatal)
    f.coordinator.cancel(f.coordinator.operation(f.report), { error: fatal })
    expect(() =>
      f.coordinator.cancel(
        f.coordinator.operation(f.report),
        keepDetail ? { error: fatal } : undefined,
      ),
    ).not.toThrow()
    await vi.advanceTimersByTimeAsync(1000)
    expect(f.coordinator.detail()).toMatchObject({ lastError: fatal, nextRetryAt: null })
    expect(f.context.admit(f.report)).toBeNull()
    await f.resumed()
  },
)

test('a coverage backstop remains bounded while the same operation collects again', async () => {
  const f = await gatedOperationFixture()
  try {
    await vi.advanceTimersByTimeAsync(100)
    expect(f.coordinator.detail()).toBeNull()
    expect(f.holds()).toBe(1)
    f.setUnreadable()
    f.gate()
    f.coordinator.yielded(f.coordinator.selectCandidate('control', f.report))
    await f.entered.promise
    expect(f.operation.phase()).toBe('collecting')
    expect(f.operation.execution().running).toBe(true)
    await vi.advanceTimersByTimeAsync(199)
    expect(f.holds()).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(f.operation.phase()).toBe('collecting')
    expect(f.operation.execution().running).toBe(true)
    await f.resumed()
  } finally {
    f.release.resolve()
  }
})

test('captured cancellation is idempotent and cannot retire B or a recreated A', async () => {
  const f = await fixture()
  const a = f.coordinator.selectCandidate('source', f.report)
  const cancelA = f.coordinator.captureCancellation(a)
  const retired = vi.fn()
  f.coordinator.onRetired(retired)
  const reportB = { ...f.report, transition: 'captured-B' }
  const b = f.coordinator.selectCandidate('control', reportB)
  f.coordinator.retrySubmission(b, new Error('B refusal'))
  const detail = f.coordinator.detail()
  const holds = f.holds()
  cancelA()
  cancelA()
  expect(f.coordinator.detail()).toEqual(detail)
  expect(f.holds()).toBe(holds)
  expect(retired).toHaveBeenCalledExactlyOnceWith(a, 'replaced')
  const nextA = f.coordinator.selectCandidate('source', f.report)
  expect(nextA.generation).not.toBe(a.generation)
  f.coordinator.retrySubmission(nextA, new Error('new A refusal'))
  const nextDetail = f.coordinator.detail()
  cancelA()
  expect(f.coordinator.detail()).toEqual(nextDetail)
  expect(f.holds(), 'recreated source A and independent control B each hold a lease').toBe(2)
})

test.each([undefined, null])(
  'captured fatal cancellation retains tagged %s failure',
  async (error) => {
    const f = await fixture()
    const handle = f.coordinator.selectCandidate('source', f.report)
    const cancel = () => f.coordinator.cancel(handle, { error })
    cancel()
    cancel()
    expect(f.coordinator.detail()).toMatchObject({ lastError: error, nextRetryAt: null })
    expect(f.context.admit(f.report)).toBeNull()
    await f.resumed()
  },
)

test.each([false, true])(
  'late source finally cannot acquire or release the replacement source lease (recreated=%s)',
  async (recreated) => {
    const f = await peerFixture()
    const a = f.coordinator.selectCandidate('source', f.report)
    const admit = vi.spyOn(f.coordinator.contextFor(a), 'admit').mockReturnValue(null)
    const draining = f.peer.drainSource(f.report)
    let b = f.coordinator.selectCandidate('source', { ...f.report, transition: 'finally-B' })
    if (recreated) b = f.coordinator.selectCandidate('source', f.report)
    f.coordinator.retrySubmission(b, new Error('B waiting'))
    const detail = f.coordinator.detail()
    const holds = f.holds()
    expect(await draining).toEqual({ kind: 'aborted', reason: 'fenced' })
    expect(f.coordinator.detail()).toEqual(detail)
    expect(f.holds()).toBe(holds)
    expect(admit).toHaveBeenCalledTimes(1)
  },
)

test('registration and focus never claim a slot or emit retirement', async () => {
  const f = await fixture()
  const a = f.coordinator.operation(f.report)
  const frame = f.retainFrame()
  const obligations = f.mux
    .retainedIngress()
    .budget.obligations()
    .map(({ key, state }) => ({ key, retained: state.retained() }))
  expect(obligations.flatMap(({ retained }) => retained)).toContainEqual(
    expect.objectContaining(frame),
  )
  const retired = vi.fn()
  f.coordinator.onRetired(retired)
  const b = f.coordinator.operation({ ...f.report, transition: 'registered-B' })
  const detail = f.coordinator.detail()
  f.coordinator.retrySubmission(b, new Error('unfocused submission'))
  expect(f.coordinator.detail()).toEqual(detail)
  expect(f.coordinator.contextFor(b).admit({ ...f.report, transition: 'registered-B' })).toBeNull()
  f.coordinator.focus(b)
  f.coordinator.focus(a)
  expect(
    f.mux
      .retainedIngress()
      .budget.obligations()
      .map(({ key, state }) => ({ key, retained: state.retained() })),
  ).toEqual(obligations)
  expect(f.coordinator.detail()?.topics).toEqual(detail?.topics)
  expect(retired).not.toHaveBeenCalled()
  expect(f.holds()).toBe(1)
})

test('source revocation runs captured removal cleanup while token retirement is deferred', async () => {
  const f = await peerFixture()
  f.lifecycle.retry(f.report, new Error('Prepared removal'))
  const token = f.admit()
  const cleanup = vi.fn(() => f.context.settled?.(token))
  f.lifecycle.onCaptureAbandon(() => cleanup)
  f.setAuthority('closed')
  f.authority.revoke(new Error('External revocation before submission'))
  await vi.waitFor(() => expect(cleanup).toHaveBeenCalledTimes(1))
  await f.resumed()
})

test.each(['source', 'control'] as const)(
  'a failed %s operation cannot admit against the independent other-slot owner',
  async (slot) => {
    const f = await fixture()
    const b = f.coordinator.selectCandidate(slot === 'source' ? 'control' : 'source', {
      ...f.report,
      transition: 'focused-B',
    })
    f.coordinator.retrySubmission(b, new Error('B waiting'))
    const a = f.coordinator.selectCandidate(slot, f.report)
    f.coordinator.focus(b)
    f.coordinator.cancel(a, { error: new Error('Inactive A failed') })
    const detail = f.coordinator.detail()
    const holds = f.holds()
    expect(f.coordinator.contextFor(a).admit(f.report)).toBeNull()
    expect(() => f.coordinator.contextFor(b).admit(f.report)).toThrow(
      'App drain selection was superseded',
    )
    expect(f.coordinator.detail()).toEqual(detail)
    expect(f.holds()).toBe(holds)
  },
)

test('a disposed source request returns without registering another operation', async () => {
  const f = await peerFixture()
  await f.peer.dispose()
  const select = vi.spyOn(f.coordinator, 'selectCandidate')
  await expect(f.peer.drainSource(f.report)).resolves.toEqual({
    kind: 'aborted',
    reason: 'disposed',
  })
  expect(select).not.toHaveBeenCalled()
})

test('adoption sweeps obsolete epoch operations and dispose retires unfocused handles', async () => {
  const f = await fixture()
  const a = f.coordinator.operation(f.report)
  const obsolete = f.coordinator.operation({ ...f.report, transition: 'unfocused-old' })
  const fresh = f.coordinator.operation({
    ...f.report,
    transition: 'unfocused-next',
    fromEpoch: 2,
    toEpoch: 2,
  })
  const retired = vi.fn()
  f.coordinator.onRetired(retired)
  f.adopt()
  await f.coordinator.refreshExemptions()
  expect(retired).toHaveBeenCalledWith(a, 'adopted')
  expect(retired).toHaveBeenCalledWith(obsolete, 'obsolete-source')
  expect(retired).not.toHaveBeenCalledWith(fresh, expect.anything())
  f.coordinator.dispose()
  expect(retired).toHaveBeenCalledWith(fresh, 'disposed')
})

test('selecting a new source generation retires unfocused obsolete sources', async () => {
  const f = await fixture()
  const old = f.coordinator.operation({ ...f.report, transition: 'unfocused-old' })
  const retired = vi.fn()
  f.coordinator.onRetired(retired)
  f.coordinator.selectCandidate('source', { ...f.report, lifecycleGeneration: 2 })
  expect(retired).toHaveBeenCalledWith(old, 'obsolete-source')
})

test('disposed coordinators refuse operation registration and candidate selection', async () => {
  const f = await fixture()
  f.coordinator.dispose()
  expect(() => f.coordinator.operation(f.report)).toThrow(AppDrainCoordinatorDisposedError)
  expect(() => f.coordinator.selectCandidate('source', f.report)).toThrow(
    AppDrainCoordinatorDisposedError,
  )
})

test('capturing an absent removal operation registers without claiming a candidate slot', async () => {
  const f = await peerFixture()
  const handles = f.coordinator.handles()
  const register = vi.spyOn(f.coordinator, 'operation')
  const detail = f.coordinator.detail()
  const report = { ...f.report, transition: 'never-selected' }
  const cancel = f.lifecycle.captureAbandon(report)
  expect(register).toHaveBeenCalledWith(report)
  const registered = f.coordinator.findOperation(report)
  expect(registered).toBeDefined()
  expect(f.coordinator.handles()).toEqual([...handles, registered])
  expect(f.coordinator.detail()).toEqual(detail)
  expect(f.coordinator.selectCandidate('source', report)).toBe(registered)
  cancel()
  expect(f.coordinator.handles()).not.toContain(registered)
})

test('captured and fresh retirement share one cleanup for their operation', async () => {
  const f = await peerFixture()
  const release = vi.fn()
  const successor = vi.fn()
  let resource = release
  f.lifecycle.onCaptureAbandon(() => resource)
  const cancel = f.lifecycle.captureAbandon(f.report)
  resource = successor
  cancel()
  cancel()
  expect(release).toHaveBeenCalledTimes(1)
  expect(successor).not.toHaveBeenCalled()
})

test('adopting 1 to 2 sweeps earlier epochs and keeps epoch 2 registrations', async () => {
  const f = await fixture()
  const report = { ...f.report, transition: 'adopt-1-to-2', toEpoch: 2 }
  const adopted = f.coordinator.selectCandidate('control', report)
  const prior = f.coordinator.operation({ ...f.report, transition: 'prior-1' })
  // This also pins the less-than clause independently of same-fromEpoch equality.
  const earlier = f.coordinator.operation({ ...f.report, transition: 'prior-0', fromEpoch: 0 })
  const fresh = f.coordinator.operation({
    ...f.report,
    transition: 'fresh-2',
    fromEpoch: 2,
    toEpoch: 2,
  })
  const retired = vi.fn()
  f.coordinator.onRetired(retired)
  f.adopt()
  await f.coordinator.refreshExemptions()
  expect(retired).toHaveBeenCalledWith(adopted, 'adopted')
  expect(retired).toHaveBeenCalledWith(prior, 'obsolete-source')
  expect(retired).toHaveBeenCalledWith(earlier, 'obsolete-source')
  expect(retired).not.toHaveBeenCalledWith(fresh, expect.anything())
  expect(f.coordinator.handles()).toEqual([fresh])
})

test('disposed coordinators ignore yielded and retrySubmission on captured handles', async () => {
  const f = await fixture()
  const handle = f.coordinator.operation(f.report)
  f.coordinator.dispose()
  const detail = f.coordinator.detail()
  const timers = vi.getTimerCount()
  expect(() => f.coordinator.yielded(handle)).not.toThrow()
  expect(() => f.coordinator.retrySubmission(handle, new Error('late refusal'))).not.toThrow()
  expect(f.coordinator.handles()).toEqual([])
  expect(f.coordinator.detail()).toEqual(detail)
  expect(f.holds()).toBe(0)
  expect(vi.getTimerCount()).toBe(timers)
})

test('captureAbandon stays inert when its coordinator is disposed', async () => {
  const f = await peerFixture()
  f.coordinator.dispose()
  const timerCount = vi.getTimerCount()
  const cancel = f.lifecycle.captureAbandon(f.report)
  cancel()
  cancel()
  expect(f.coordinator.handles()).toEqual([])
  expect(f.holds()).toBe(0)
  expect(vi.getTimerCount()).toBe(timerCount)
})

for (const gate of ['refresh', 'abandon'] as const) {
  for (const incomplete of ['fetch-capacity', 'budget', 'fetch-failed'] as const) {
    test.each(['skip', 'abandon', 'manual-recovery', 'successor'] as const)(
      `W13 ${gate} preserves B after ${incomplete} (%s)`,
      async (cause) => {
        const f = await fixture()
        f.retainFrame()
        f.setUnreadable()
        const entered = defer<void>()
        const release = defer<void>()
        cleanups.push(release.resolve)
        if (gate === 'refresh')
          vi.spyOn(f.pending, 'exemptions').mockImplementationOnce(async () => {
            entered.resolve()
            await release.promise
            return []
          })
        else
          vi.spyOn(f.pending, 'abandon').mockImplementationOnce(async () => {
            entered.resolve()
            await release.promise
            return true
          })
        const write = vi.spyOn(f.pending, 'abandon')
        const outcome = f.coordinator.giveUp(cause, { unknownExtent: true }).then(
          () => null,
          (error: unknown) => error,
        )
        await entered.promise
        f.setUnreadable(false)
        const attempt = vi
          .spyOn(traversalModule, 'runDrainAttempt')
          .mockResolvedValue(
            incomplete === 'fetch-failed'
              ? { kind: 'failed', reason: incomplete, prefixUnknown: false }
              : { kind: 'continue', reason: incomplete, frontier: null, prefixUnknown: false },
          )
        const b = { ...f.report, transition: 'incomplete-B' }
        expect(f.context.admit(b)).toBeNull()
        const handle = f.coordinator.selectCandidate('control', b)
        f.coordinator.retrySubmission(handle, new Error('retry B'))
        f.coordinator.yielded(handle)
        await vi.advanceTimersByTimeAsync(0)
        // The fence turn yields first; the explicit retry now exercises B's traversal outcome.
        f.coordinator.retryNow()
        await vi.advanceTimersByTimeAsync(0)
        await vi.waitFor(() => expect(attempt).toHaveBeenCalled())
        const before = f.coordinator.detail()
        const timers = vi.getTimerCount()
        const snapshots = f.snapshots()
        const refreshes = vi.spyOn(f.pending, 'exemptions')
        const refreshCount = refreshes.mock.calls.length
        expect(before).toMatchObject({
          transition: b.transition,
          nextRetryAt: expect.any(Number),
          topics: [
            expect.objectContaining({ reason: incomplete === 'budget' ? 'fetching' : incomplete }),
          ],
        })
        expect(f.holds()).toBe(1)
        release.resolve()
        expect(await outcome).toMatchObject({ name: 'AppDrainSupersededError' })
        expect(
          refreshes,
          'a retired writer cannot refresh exemptions after its write',
        ).toHaveBeenCalledTimes(refreshCount)
        expect(write).toHaveBeenCalledTimes(gate === 'refresh' ? 0 : 1)
        if (gate === 'refresh')
          expect(
            f.snapshots(),
            'initial refresh refuses before reading successor obligations',
          ).toBe(snapshots)
        expect(f.coordinator.detail()).toEqual(before)
        expect(vi.getTimerCount(), 'A cannot clear B timer').toBe(timers)
        expect(f.holds(), 'A cannot release B lease').toBe(1)
        const attempts = before?.attempts ?? 0
        f.coordinator.retryNow()
        await vi.advanceTimersByTimeAsync(0)
        expect(f.coordinator.detail()?.attempts).toBeGreaterThan(attempts)
      },
    )
  }
}

test.each(['skip', 'abandon', 'manual-recovery', 'successor'] as const)(
  'settlement listener replacement keeps final cancellation scoped (%s)',
  async (cause) => {
    const f = await fixture()
    f.setUnreadable()
    const b = { ...f.report, transition: 'listener-B' }
    const stop = f.coordinator.onSettled(() => {
      stop()
      f.coordinator.selectCandidate('control', b)
      f.coordinator.retrySubmission(f.coordinator.operation(b), new Error('retry B'))
    })
    await f.coordinator.giveUp(cause, { unknownExtent: true })
    expect(f.coordinator.detail()).toMatchObject({
      transition: b.transition,
      nextRetryAt: expect.any(Number),
    })
    expect(f.holds(), 'final cancellation preserves the replacement lease').toBe(1)
    const attempts = f.coordinator.detail()?.attempts ?? 0
    f.coordinator.retryNow()
    await vi.advanceTimersByTimeAsync(0)
    expect(f.coordinator.detail()?.attempts).toBeGreaterThan(attempts)
  },
)

test.each(['manual-recovery', 'successor'] as const)(
  'peer give-up completion fences only its retired source handle (%s)',
  async (cause) => {
    const f = await peerFixture()
    f.coordinator.selectCandidate('source', f.report)
    f.setUnreadable()
    const b = { ...f.report, transition: 'peer-B' }
    let settled = false
    let draining: Promise<unknown> | undefined
    const stop = f.coordinator.onSettled(() => {
      stop()
      draining = f.peer.drainSource(b).then((outcome) => {
        settled = true
        return outcome
      })
      f.coordinator.retrySubmission(f.coordinator.operation(b), new Error('retry B'))
    })
    await giveUpAppDrain(f.peer, cause)
    await vi.advanceTimersByTimeAsync(0)
    expect(draining).toBeDefined()
    expect(settled, 'completion of A cannot fence the newly started source B').toBe(false)
    expect(f.coordinator.detail()?.transition).toBe(b.transition)
    expect(f.holds()).toBe(1)
    f.lifecycle.close()
    f.coordinator.retryNow()
    await draining
  },
)

test('captureAbandon stays inert after lifecycle disposal with a live coordinator', async () => {
  const f = await peerFixture()
  f.lifecycle.dispose()
  const before = f.coordinator.handles()
  const register = vi.spyOn(f.coordinator, 'operation')
  const cancel = f.lifecycle.captureAbandon({ ...f.report, transition: 'after-lifecycle-disposal' })
  cancel()
  cancel()
  expect(
    register,
    'disposed lifecycle does not register with its live coordinator',
  ).not.toHaveBeenCalled()
  expect(f.coordinator.handles()).toEqual(before)
})

test.each([false, true])(
  'peer retry settles after an early timer with competing source=%s',
  async (competing) => {
    const create = vi.spyOn(operationModule, 'createDrainOperation')
    let now = 1_000
    const f = await peerFixture(() => now)
    f.lifecycle.retry(f.report, new Error('Retry preparation'))
    const handle = f.coordinator.findOperation(f.report)
    const bReport = { ...f.report, transition: 'early-source-B' }
    const b = competing ? f.coordinator.selectCandidate('source', bReport) : undefined
    if (b !== undefined) {
      const context = f.coordinator.contextFor(b)
      const token = context.admit(bReport)
      if (token === null) throw new Error('Missing source token')
      f.foreignWrite()
      expect(context.validate(token, f.fenceContext)).toBe(false)
      context.settled?.(token)
    }
    const settled = vi.fn()
    cleanups.push(f.coordinator.onSettled(settled))
    await vi.advanceTimersByTimeAsync(0)
    const before = f.peer.appDrain()
    expect(before).toMatchObject({ nextRetryAt: 1_100 })
    const executions = create.mock.results.map(({ value }) =>
      (value as operationModule.DrainOperation).execution(),
    )
    const timers = vi.getTimerCount()
    now = 1_099
    await vi.advanceTimersByTimeAsync(100)
    expect(vi.getTimerCount(), 'each early wake leaves exactly one scheduled wake').toBe(timers)
    expect(
      create.mock.results.map(({ value }) => (value as operationModule.DrainOperation).execution()),
    ).toEqual(executions)
    expect(f.peer.appDrain()).toEqual(before)
    expect(settled).not.toHaveBeenCalled()
    expect(f.coordinator.findOperation(f.report)).toBe(handle)
    now = 1_100
    await vi.advanceTimersByTimeAsync(1)
    expect(settled, 'early wake must rearm and settle without ingress').toHaveBeenCalledTimes(
      competing ? 2 : 1,
    )
    expect(f.peer.appDrain()).toBeNull()
    expect(f.coordinator.findOperation(f.report)).toBe(handle)
  },
)

test.each(['none', 'cancel', 'dispose', 'replace', 'recreate'] as const)(
  'an early retry wake cannot revive its operation after %s',
  async (exit) => {
    const create = operationModule.createDrainOperation
    const runs = vi.fn()
    vi.spyOn(operationModule, 'createDrainOperation').mockImplementation((params) =>
      create({
        ...params,
        run: async (handle) => {
          runs(handle)
          await params.run(handle)
        },
      }),
    )
    let now = 1_000
    const f = await peerFixture(() => now)
    await vi.advanceTimersByTimeAsync(0)
    const handle = f.coordinator.operation(f.report)
    expect(runs).toHaveBeenCalledExactlyOnceWith(handle)
    now = 1_099
    await vi.advanceTimersByTimeAsync(100)
    expect(runs).toHaveBeenCalledTimes(1)
    if (exit === 'dispose') f.coordinator.dispose()
    else if (exit === 'cancel') f.coordinator.cancel(handle)
    else if (exit !== 'none') {
      f.coordinator.selectCandidate('control', { ...f.report, transition: 'replacement' })
      if (exit === 'recreate') {
        const next = f.coordinator.selectCandidate('control', f.report)
        expect(next.generation).not.toBe(handle.generation)
      }
    }
    now = 2_000
    await vi.advanceTimersByTimeAsync(1_000)
    expect(runs.mock.calls.filter(([candidate]) => candidate === handle)).toHaveLength(
      exit === 'none' ? 2 : 1,
    )
    expect(f.coordinator.handles().includes(handle)).toBe(exit === 'none')
  },
)

test('source focus preserves control coverage, retry suppression and scoped token settlement', async () => {
  const create = vi.spyOn(operationModule, 'createDrainOperation')
  const f = await fixture()
  const a = f.coordinator.operation(f.report)
  const operationA = create.mock.results[0]?.value as operationModule.DrainOperation
  const tokenA = f.admit()
  const before = operationA.execution()
  const bReport = { ...f.report, transition: 'competing-source' }
  const b = f.coordinator.selectCandidate('source', bReport)
  const tokenB = f.coordinator.contextFor(b).admit(bReport)
  expect(tokenB).not.toBeNull()
  expect(f.coordinator.candidate('control')).toBe(a)
  expect(f.coordinator.handles()).toEqual([a, b])
  expect(operationA.execution(), 'focus preserves A execution').toEqual(before)
  expect(f.context.validate(tokenA, f.fenceContext), 'A token survives source focus').toBe(true)
  f.context.settled?.(tokenA)
  expect(f.holds(), 'settling A does not release B').toBe(1)
  if (tokenB !== null) f.context.settled?.(tokenB)
  expect(f.holds()).toBe(0)
})

test('failed handles are retained only until actual replacement in their owning slot', async () => {
  const f = await fixture()
  for (let i = 0; i < 12; i++) {
    const report = { ...f.report, transition: `failed-${i}` }
    const handle = f.coordinator.selectCandidate('control', report)
    f.coordinator.cancel(handle, { error: new Error('fatal') })
    expect(f.coordinator.candidate('control')).toBe(handle)
    expect(f.coordinator.handles(), 'failed owner inventory stays bounded').toEqual([handle])
  }
  f.coordinator.dispose()
  expect(f.coordinator.handles()).toEqual([])
})

test('fair queue gives source and control one turn each before either retries', async () => {
  const f = await fixture()
  f.setUnreadable()
  const a = f.coordinator.operation(f.report)
  const b = f.coordinator.selectCandidate('source', { ...f.report, transition: 'fair-B' })
  const calls: Array<operationModule.DrainOperationHandle> = []
  // Capture execution through the real traversal entry point, with independent operations.
  const attempts = vi
    .spyOn(traversalModule, 'runDrainAttempt')
    .mockImplementation(async (params) => {
      calls.push(params.obligation.transition === f.report.transition ? a : b)
      return { kind: 'failed', reason: 'fetch-failed', prefixUnknown: false }
    })
  f.retainFrame()
  f.coordinator.yielded(a)
  f.coordinator.yielded(b)
  await vi.advanceTimersByTimeAsync(0)
  await vi.waitFor(() => expect(calls).toContain(b))
  expect(calls.slice(0, 2)).toEqual([a, b])
  expect(attempts).toHaveBeenCalledTimes(2)
  expect(
    f.mux.retainedIngress().budget.bytes(),
    'competing obligations charge shared ciphertext once',
  ).toBe(2)
})

test('control backstop releases only its lease while a competing source keeps collecting', async () => {
  const f = await fixture()
  await vi.advanceTimersByTimeAsync(100)
  expect(f.coordinator.detail()).toBeNull()
  expect(f.holds()).toBe(1)
  const bReport = { ...f.report, transition: 'backstop-source-B' }
  const b = f.coordinator.selectCandidate('source', bReport)
  const context = f.coordinator.contextFor(b)
  const token = context.admit(bReport)
  if (token === null) throw new Error('Missing source token')
  f.foreignWrite()
  expect(context.validate(token, f.fenceContext)).toBe(false)
  context.settled?.(token)
  f.setUnreadable()
  await vi.advanceTimersByTimeAsync(199)
  expect(f.holds(), 'both operations retain their own suppression before A deadline').toBe(2)
  await vi.advanceTimersByTimeAsync(1)
  expect(f.holds(), 'A deadline leaves the B retry lease held').toBe(1)
  f.setUnreadable(false)
  const fresh = context.admit(bReport)
  if (fresh === null) throw new Error('Missing fresh source token')
  expect(f.holds(), 'B transfers its retry lease to its token without a stale A lease').toBe(1)
  context.settled?.(fresh)
  expect(f.holds()).toBe(0)
})

test('general retry kicks a non-focused operation out of long backoff with one wake', async () => {
  const create = vi.spyOn(operationModule, 'createDrainOperation')
  const f = await peerFixture()
  f.setUnreadable()
  const a = f.coordinator.operation(f.report)
  await vi.advanceTimersByTimeAsync(30_000)
  const operationA = create.mock.results[0]?.value as operationModule.DrainOperation
  expect(operationA.execution().backoffMs).toBe(15_000)
  const b = f.coordinator.selectCandidate('source', { ...f.report, transition: 'focused-B' })
  f.coordinator.yielded(b)
  await vi.advanceTimersByTimeAsync(0)
  const before = operationA.execution().attempts
  await f.peer.retryAppDelivery()
  await vi.advanceTimersByTimeAsync(0)
  await vi.waitFor(() =>
    expect(operationA.execution().attempts, 'non-focused A resumes immediately').toBeGreaterThan(
      before,
    ),
  )
  expect(operationA.execution().backoffMs).toBe(200)
  expect(vi.getTimerCount(), 'one wake per live waiting operation').toBe(2)
  expect(f.coordinator.candidate('control')).toBe(a)
})

test('new-key operation cannot seed another incarnation exemption snapshot', async () => {
  const f = await fixture()
  f.retainFrame()
  await f.coordinator.refreshExemptions()
  const next = { ...f.report, key: { ...f.report.key, incarnation: 2 }, transition: 'new-key' }
  const row: AppDrainExemption = {
    id: 'new-key-existing',
    key: next.key,
    transition: next.transition,
    scope: { kind: 'source', key: next.key },
    cause: 'skip',
    at: 1,
  }
  const read = vi.spyOn(f.pending, 'exemptions').mockResolvedValue([row])
  const handle = f.coordinator.selectCandidate('source', next)
  f.coordinator.yielded(handle)
  await vi.advanceTimersByTimeAsync(0)
  await vi.waitFor(() => expect(read).toHaveBeenCalledWith(next.key))
  expect(f.coordinator.contextFor(handle).admit(next)?.basis).toBe('exemption')
})

test('covered control A exposes source B and host skip releases only B retry lease', async () => {
  const f = await peerFixture()
  const a = f.coordinator.operation(f.report)
  const bReport = { ...f.report, transition: 'pending-source-B' }
  const b = f.coordinator.selectCandidate('source', bReport)
  const token = f.coordinator.contextFor(b).admit(bReport)
  if (token === null) throw new Error('Missing B token')
  f.foreignWrite()
  expect(f.context.validate(token, f.fenceContext)).toBe(false)
  f.context.settled?.(token)
  f.setUnreadable()
  f.coordinator.focus(a)
  expect(f.holds()).toBe(2)
  await f.coordinator.giveUpOperation(a, [{ kind: 'source', key: f.report.key }], 'skip')
  expect(f.peer.appDrain()?.transition).toBe(bReport.transition)
  expect(f.holds(), 'A skip leaves B retry lease held').toBe(1)
  await f.peer.skipAppDrain({ unknownExtent: true })
  expect(f.holds(), 'host skip reaches B and releases its retry lease').toBe(0)
})

test.each(['control-first', 'source-first'] as const)(
  'source recovery give-up releases only B retry lease (%s)',
  async (order) => {
    const f = await peerFixture()
    const a = f.coordinator.candidate('control')
    const bReport = { ...f.report, transition: 'give-up-source-B' }
    const b = f.coordinator.selectCandidate('source', bReport)
    const context = f.coordinator.contextFor(b)
    const token = context.admit(bReport)
    if (token === null) throw new Error('Missing B token')
    f.foreignWrite()
    expect(context.validate(token, f.fenceContext)).toBe(false)
    context.settled?.(token)
    f.setUnreadable()
    const draining = f.peer.drainSource(bReport)
    await vi.waitFor(() => expect(f.holds()).toBe(2))
    if (order === 'source-first') {
      f.coordinator.yielded(f.coordinator.selectCandidate('control', f.report))
    }
    expect(f.peer.appDrain()?.transition).toBe(
      order === 'control-first' ? bReport.transition : f.report.transition,
    )
    const abandon = vi.spyOn(f.pending, 'abandon')
    await giveUpAppDrain(f.peer, 'manual-recovery')
    expect(abandon).toHaveBeenCalledWith(
      expect.objectContaining({
        exemption: expect.objectContaining({ transition: bReport.transition }),
      }),
    )
    expect(abandon).toHaveBeenCalledTimes(1)
    expect(f.holds(), 'only B releases its retry lease').toBe(1)
    expect(f.coordinator.candidate('control')).toBe(a)
    expect(f.peer.appDrain()?.transition).toBe(f.report.transition)
    if (b === undefined) throw new Error('Missing source B')
    f.coordinator.cancel(b)
    await expect(draining).resolves.toEqual({ kind: 'aborted', reason: 'fenced' })
  },
)

test.each(['incarnation', 'lifecycleGeneration'] as const)(
  'a new source %s releases the obsolete operation retry lease',
  async (field) => {
    const f = await fixture()
    f.coordinator.selectCandidate('source', {
      ...f.report,
      key: {
        ...f.report.key,
        ...(field === 'incarnation' ? { incarnation: f.report.key.incarnation + 1 } : {}),
      },
      ...(field === 'lifecycleGeneration'
        ? { lifecycleGeneration: f.report.lifecycleGeneration + 1 }
        : {}),
    })
    await f.resumed()
  },
)
