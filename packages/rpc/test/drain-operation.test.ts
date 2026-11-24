import { defer } from '@sozai/async'
import { expect, test, vi } from 'vitest'

import type { EvictionReport } from '../src/admission.js'
import { AppDrainSupersededError } from '../src/app-drain-giveup.js'
import {
  createDrainOperation,
  type DrainOperation,
  type DrainOperationHandle,
  type DrainOperationPhase,
  type DrainProgress,
} from '../src/drain-operation.js'

function fixture(transition = 'commit:A', generation = 1) {
  const report: EvictionReport = {
    key: { groupID: 'drain-group', incarnation: 2 },
    lifecycleGeneration: 3,
    transition,
    path: 'received',
    fromEpoch: 10,
    toEpoch: 11,
    removal: false,
    evicted: [2, 5],
  }
  const handle: DrainOperationHandle = {
    selection: {
      key: { ...report.key },
      lifecycleGeneration: report.lifecycleGeneration,
      transition,
    },
    generation,
  }
  let time = 1_000
  const run = vi.fn(async (_handle: DrainOperationHandle) => {})
  const wake = vi.fn()
  const params = { handle, report, now: () => time, run, wake }
  const operation = createDrainOperation(params)
  return { operation, params, run, wake, at: (value: number) => (time = value) }
}

function addProgress(operation: DrainOperation, topicID = 'topic:A') {
  const { key, lifecycleGeneration, transition } = operation.report
  const id = JSON.stringify([
    key.groupID,
    key.incarnation,
    lifecycleGeneration,
    transition,
    'chat',
    2,
    topicID,
  ])
  const item: DrainProgress = {
    frontier: '005',
    prefixUnknown: true,
    proof: {
      generation: operation.proofGeneration(),
      health: 0,
      targetHead: '009',
      complete: true,
      exempted: true,
    },
    reason: 'prefix-unknown',
  }
  operation.progress.set(id, item)
  return { id, item }
}

test('owns an immutable report copy including key and evicted epochs', () => {
  const { operation, params } = fixture()
  const saved = structuredClone(params.report)
  params.report.key.groupID = 'changed'
  params.report.evicted.push(99)
  params.report.toEpoch = 99
  expect(operation.report).toEqual(saved)
  expect(Object.isFrozen(operation.report)).toBe(true)
  expect(Object.isFrozen(operation.report.key)).toBe(true)
  expect(Object.isFrozen(operation.report.evicted)).toBe(true)
  expect(() => operation.report.evicted.push(100)).toThrow(TypeError)
  expect(() => Object.assign(operation, { report: params.report })).toThrow(TypeError)
})

test('captures and freezes the full operation handle', () => {
  const { operation, params } = fixture()
  const saved = structuredClone(params.handle)
  params.handle.selection.key.incarnation++
  expect(operation.handle).toEqual(saved)
  expect(Object.isFrozen(operation.handle)).toBe(true)
  expect(Object.isFrozen(operation.handle.selection)).toBe(true)
  expect(Object.isFrozen(operation.handle.selection.key)).toBe(true)
  expect(() => operation.assertActive(saved)).not.toThrow()
})

test.each(['groupID', 'incarnation', 'lifecycleGeneration', 'transition', 'generation'] as const)(
  'refuses a handle with a stale or foreign %s',
  (field) => {
    const { operation } = fixture()
    const stale = structuredClone(operation.handle)
    const handle: DrainOperationHandle = {
      selection: {
        key: {
          groupID: field === 'groupID' ? 'other' : stale.selection.key.groupID,
          incarnation: stale.selection.key.incarnation + (field === 'incarnation' ? 1 : 0),
        },
        lifecycleGeneration:
          stale.selection.lifecycleGeneration + (field === 'lifecycleGeneration' ? 1 : 0),
        transition: field === 'transition' ? 'other' : stale.selection.transition,
      },
      generation: stale.generation - (field === 'generation' ? 1 : 0),
    }
    expect(() => operation.assertActive(handle)).toThrow(AppDrainSupersededError)
  },
)

test('refuses a report contradicting the captured selection', () => {
  const { params } = fixture()
  expect(() =>
    createDrainOperation({ ...params, report: { ...params.report, transition: 'other' } }),
  ).toThrow(AppDrainSupersededError)
})

test('isolates attempts, backoff, deadlines and traversal while another helper runs', async () => {
  const a = fixture()
  const { item } = addProgress(a.operation)
  await a.operation.runTurn()
  const saved = a.operation.execution()
  expect(saved).toEqual({
    attempts: 1,
    backoffMs: 200,
    nextRetryAt: 1_100,
    running: false,
    rerun: false,
  })
  const b = fixture('commit:B')
  await b.operation.runTurn()
  b.at(1_100)
  await b.operation.runTurn()
  b.operation.retryNow()
  expect(b.operation.execution().attempts).toBe(2)
  expect(a.operation.execution()).toEqual(saved)
  expect(item.frontier).toBe('005')
  expect(Object.isFrozen(saved)).toBe(true)
  expect(() => Object.assign(saved, { attempts: 99 })).toThrow(TypeError)
  a.at(1_100)
  await a.operation.runTurn()
  expect(saved.attempts).toBe(1)
  expect(a.operation.execution().attempts).toBe(2)
})

test('coalesces retry requests without timers or invoking the supplied runner', async () => {
  const { operation, run, wake, at } = fixture()
  operation.requestRetry(500)
  operation.requestRetry(900)
  operation.requestRetry(200)
  expect(operation.execution().nextRetryAt).toBe(1_200)
  expect(wake).toHaveBeenCalledTimes(2)
  expect(operation.hasRunnableWork()).toBe(false)
  await operation.runTurn()
  expect(run).not.toHaveBeenCalled()
  at(1_200)
  expect(operation.hasRunnableWork()).toBe(true)
  await operation.runTurn()
  expect(run).toHaveBeenCalledExactlyOnceWith(operation.handle)
})

test('coalesces concurrent turns and preserves an immediate retry requested in flight', async () => {
  const { operation, run, wake } = fixture()
  const gate = defer<void>()
  run.mockImplementationOnce(() => gate.promise)
  const turn = operation.runTurn()
  expect(operation.execution()).toMatchObject({ running: true, attempts: 1 })
  await operation.runTurn()
  expect(wake).not.toHaveBeenCalled()
  operation.retryNow()
  expect(operation.execution().rerun).toBe(true)
  gate.resolve()
  await turn
  expect(operation.execution()).toMatchObject({ running: false, rerun: false, nextRetryAt: 1_000 })
  await operation.runTurn()
  expect(run).toHaveBeenCalledTimes(2)
})

test('wakes a coalesced retry after the running turn releases execution', async () => {
  const { operation, run, wake } = fixture()
  const gate = defer<void>()
  run
    .mockImplementationOnce(() => gate.promise)
    .mockImplementationOnce(async () => operation.transition('covered'))
  wake.mockImplementation(() => {
    void operation.runTurn()
  })
  const turn = operation.runTurn()
  operation.retryNow()
  gate.resolve()
  await turn
  expect(run).toHaveBeenCalledTimes(2)
})

test('caps exponential backoff at fifteen seconds without limiting attempts', async () => {
  const { operation, at } = fixture()
  for (let attempt = 0; attempt < 12; attempt++) {
    await operation.runTurn()
    const { nextRetryAt } = operation.execution()
    expect(nextRetryAt).not.toBeNull()
    at(nextRetryAt as number)
  }
  expect(operation.execution()).toMatchObject({ attempts: 12, backoffMs: 15_000 })
  const due = operation.execution().nextRetryAt
  operation.retryNow()
  expect(operation.execution()).toMatchObject({ attempts: 12, backoffMs: 100, nextRetryAt: due })
})

test('advances frontiers monotonically including null and opaque log positions', () => {
  const { operation } = fixture()
  const { id, item } = addProgress(operation)
  operation.advanceFrontier(id, '003')
  operation.advanceFrontier(id, null)
  operation.advanceFrontier(id, '005')
  expect(item.frontier).toBe('005')
  operation.advanceFrontier(id, '006')
  expect(item.frontier).toBe('006')
  operation.advanceFrontier(id, 'z')
  operation.advanceFrontier(id, 'a')
  expect(item.frontier).toBe('z')
})

test('health invalidation increases proof generation without resetting traversal', () => {
  const { operation } = fixture()
  const { item } = addProgress(operation)
  const before = operation.proofGeneration()
  operation.invalidateProof(1)
  expect(item.frontier).toBe('005')
  expect(item.prefixUnknown).toBe(true)
  expect(operation.proofGeneration()).toBe(before + 1)
  expect(item.proof).toEqual({
    generation: before + 1,
    health: 1,
    targetHead: null,
    complete: false,
    exempted: false,
  })
  operation.invalidateProof(1)
  expect(operation.proofGeneration()).toBe(before + 1)
})

test('health invalidation excludes the just-covered proof while invalidating older coverage', () => {
  const { operation } = fixture()
  const older = addProgress(operation)
  const covered = addProgress(operation, 'topic:B')
  covered.item.proof.exempted = false
  operation.invalidateProof(1, covered.id)
  expect(covered.item.proof).toEqual({
    generation: operation.proofGeneration(),
    health: 1,
    targetHead: '009',
    complete: true,
    exempted: false,
  })
  expect(older.item.proof.complete).toBe(false)
  expect(older.item.proof.targetHead).toBeNull()
  expect(older.item.frontier).toBe('005')
  expect(covered.item.frontier).toBe('005')
})

test('derives detached pending detail from canonical obligation keys', () => {
  const { operation } = fixture()
  const { item } = addProgress(operation)
  item.proof.exempted = false
  item.reason = 'budget'
  expect(operation.detail()).toMatchObject({
    kind: 'pending-app-drain',
    key: operation.report.key,
    transition: operation.report.transition,
    topics: [
      {
        protocol: 'chat',
        topicID: 'topic:A',
        segmentAnchorEpoch: 2,
        after: '005',
        targetHead: '009',
        reason: 'fetching',
      },
    ],
    attempts: 0,
    nextRetryAt: null,
  })
  const detail = operation.detail()
  if (detail === null) throw new Error('Missing pending detail')
  detail.key.groupID = 'changed'
  detail.evicted.push(99)
  const topic = detail.topics[0]
  if (topic === undefined) throw new Error('Missing pending topic')
  topic.after = '999'
  expect(operation.report.key.groupID).toBe('drain-group')
  expect(operation.report.evicted).toEqual([2, 5])
  expect(item.frontier).toBe('005')
})

test.each([undefined, null, new Error('fatal')] as const)(
  'keeps tagged failure diagnostics after retries stop: %s',
  async (error) => {
    const { operation, run } = fixture()
    operation.transition('failed', { error })
    operation.requestRetry(0)
    operation.retryNow()
    await operation.runTurn()
    expect(operation.hasRunnableWork()).toBe(false)
    expect(run).not.toHaveBeenCalled()
    expect(operation.detail()).toHaveProperty('lastError', error)
  },
)

test.each([undefined, null, new Error('fetch failed')] as const)(
  'retains retryable runner rejection diagnostics until a successful turn: %s',
  async (error) => {
    const { operation, run, at } = fixture()
    const { item } = addProgress(operation)
    item.proof.exempted = false
    run.mockRejectedValueOnce(error)
    await operation.runTurn()
    expect(operation.detail()).toHaveProperty('lastError', error)
    expect(item.reason).toBe('fetch-failed')
    expect(operation.execution().nextRetryAt).toBe(1_100)
    at(1_100)
    await operation.runTurn()
    expect(operation.detail()).not.toHaveProperty('lastError')
  },
)

test.each(['adopted', 'superseded', 'closed'] satisfies Array<DrainOperationPhase>)(
  'fences retired handles and does not rearm after an in-flight %s transition',
  async (phase) => {
    const { operation, run, wake } = fixture()
    const gate = defer<void>()
    run.mockImplementationOnce(() => gate.promise)
    const turn = operation.runTurn()
    operation.transition(phase)
    gate.resolve()
    await turn
    operation.retryNow()
    expect(() => operation.assertActive(operation.handle)).toThrow(AppDrainSupersededError)
    expect(operation.hasRunnableWork()).toBe(false)
    expect(operation.execution().nextRetryAt).toBeNull()
    expect(operation.detail()).toBeNull()
    expect(wake).not.toHaveBeenCalled()
  },
)

test.each(['covered', 'exempted'] satisfies Array<DrainOperationPhase>)(
  '%s stops execution and detail until an explicit submission retry',
  async (phase) => {
    const { operation, run } = fixture()
    run.mockImplementationOnce(async () => operation.transition(phase))
    await operation.runTurn()
    expect(operation.phase()).toBe(phase)
    expect(operation.detail()).toBeNull()
    expect(operation.hasRunnableWork()).toBe(false)
    operation.transition('retryingSubmission')
    expect(operation.hasRunnableWork()).toBe(true)
    expect(operation.detail()).not.toBeNull()
  },
)

test('concurrent observation of a running turn does not request new work', async () => {
  const { operation, run } = fixture()
  const gate = defer<void>()
  run.mockImplementationOnce(() => gate.promise)
  const turn = operation.runTurn()
  await operation.runTurn()
  expect(operation.execution().rerun).toBe(false)
  gate.resolve()
  await turn
  expect(operation.execution().nextRetryAt).toBe(1_100)
  expect(run).toHaveBeenCalledTimes(1)
})

test('successful coverage stops retries without growing backoff', async () => {
  const { operation, run, wake } = fixture()
  run.mockImplementationOnce(async () => operation.transition('covered'))
  await operation.runTurn()
  expect(operation.phase()).toBe('covered')
  expect(operation.execution()).toMatchObject({ attempts: 1, backoffMs: 100, nextRetryAt: null })
  expect(wake).not.toHaveBeenCalled()
})

test('an early retry wake schedules a later turn on the same operation', async () => {
  const { operation, run, wake, at } = fixture()
  const callbacks: Array<() => Promise<void>> = []
  wake.mockImplementation(() => callbacks.push(() => operation.runTurn()))
  run
    .mockImplementationOnce(async () => {})
    .mockImplementationOnce(async () => {
      operation.transition('covered')
    })
  await operation.runTurn()
  const scheduled = operation.execution()
  at(1_099)
  await callbacks.shift()?.()
  expect(operation.execution()).toEqual(scheduled)
  expect(run).toHaveBeenCalledExactlyOnceWith(operation.handle)
  expect(callbacks, 'early wake must leave a later turn scheduled').toHaveLength(1)
  expect(wake, 'one early turn republishes exactly one wake').toHaveBeenCalledTimes(2)
  at(1_100)
  await callbacks.shift()?.()
  expect(run).toHaveBeenNthCalledWith(2, operation.handle)
  expect(operation.phase()).toBe('covered')
  expect(callbacks).toHaveLength(0)
})

test.each(['covered', 'exempted', 'adopted', 'superseded', 'failed', 'closed'] as const)(
  'an early wake cannot rearm a %s operation',
  async (phase) => {
    const { operation, run, wake, at } = fixture()
    await operation.runTurn()
    operation.transition(phase)
    wake.mockClear()
    at(1_099)
    await operation.runTurn()
    expect(wake).not.toHaveBeenCalled()
    expect(run).toHaveBeenCalledTimes(1)
    expect(operation.execution().nextRetryAt).toBeNull()
  },
)
