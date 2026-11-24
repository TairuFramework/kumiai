import { afterEach, expect, test, vi } from 'vitest'

import type { EvictionReport } from '../src/admission.js'
import type { AppLane } from '../src/app-lane.js'
import * as drainModule from '../src/drain-coordinator.js'
import type { RetainedIngress } from '../src/retained-ingress.js'
import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import { makeMLSPeer, type TestPeer } from './fixtures/peer.js'

const members: Array<TestPeer> = []
afterEach(async () => {
  for (const { peer } of members.splice(0)) {
    await peer.dispose()
    await peer.drained()
  }
  vi.restoreAllMocks()
  vi.useRealTimers()
})

async function fixture(obligated = true) {
  let coordinator: drainModule.DrainCoordinator | undefined
  let holder: RetainedIngress | undefined
  let view: ReturnType<AppLane['retentionDrain']> | undefined
  const create = drainModule.createDrainCoordinator
  vi.spyOn(drainModule, 'createDrainCoordinator').mockImplementation((params) => {
    holder = params.mux.retainedIngress()
    view = params.lane.retentionDrain()
    const drainView = view
    coordinator = create({ ...params, lane: { ...params.lane, retentionDrain: () => drainView } })
    return coordinator
  })
  const hub = new DurableFakeHub()
  const member = makeMLSPeer(hub, 'bob', new Uint8Array(32).fill(91), {
    handlers: obligated ? { 'chat/posted': async () => {} } : {},
  })
  members.push(member)
  await member.peer.replay()
  if (coordinator === undefined || holder === undefined || view === undefined)
    throw new Error('Missing coordinator')
  const report: EvictionReport = {
    key: member.control.key,
    lifecycleGeneration: 0,
    transition: 'pending:eviction',
    path: 'received',
    fromEpoch: 1,
    toEpoch: 2,
    evicted: [1],
    removal: false,
  }
  // Missing APIs must fail an assertion during RED, rather than throw a TypeError.
  const read = (name: 'status' | 'appDrain'): unknown => {
    const method: unknown = Reflect.get(member.peer, name)
    return typeof method === 'function' ? method() : undefined
  }
  return { hub, member, coordinator, holder, view, report, read }
}

test('GroupPeer.status reports pending-app-drain with detail', async () => {
  const f = await fixture()
  const error = new Error('app log offline')
  vi.spyOn(f.hub, 'fetchTopic').mockRejectedValue(error)
  f.coordinator.yielded(f.coordinator.selectCandidate('control', f.report))
  await vi.waitFor(() => expect(f.coordinator.detail()?.nextRetryAt).toBeTypeOf('number'))
  expect(f.read('status')).toMatchObject({
    kind: 'pending-app-drain',
    key: f.report.key,
    transition: f.report.transition,
    path: 'received',
    fromEpoch: 1,
    toEpoch: 2,
    evicted: [1],
    topics: [
      expect.objectContaining({ protocol: 'chat', segmentAnchorEpoch: 1, reason: 'fetch-failed' }),
    ],
    attempts: 1,
    nextRetryAt: expect.any(Number),
  })
  expect(f.read('appDrain')).toEqual(f.read('status'))
})

test('stronger status never hides appDrain detail', async () => {
  const f = await fixture()
  vi.spyOn(f.hub, 'fetchTopic').mockRejectedValue(new Error('app log offline'))
  f.coordinator.yielded(f.coordinator.selectCandidate('control', f.report))
  await vi.waitFor(() => expect(f.coordinator.detail()?.nextRetryAt).toBeTypeOf('number'))
  await f.member.peer.dispose()
  expect(f.read('status')).toEqual({ kind: 'disposed' })
  expect(f.read('appDrain')).toMatchObject({
    kind: 'pending-app-drain',
    transition: f.report.transition,
  })
})

test.each([true, false])(
  'fence retry with settled obligations reports fence-retry with attempts and nextRetryAt: obligated=%s',
  async (obligated) => {
    const f = await fixture(obligated)
    const context = f.coordinator.context()
    f.coordinator.yielded(f.coordinator.selectCandidate('control', f.report))
    await vi.waitFor(() => expect(context.admit(f.report)).not.toBeNull())
    const token = context.admit(f.report)
    if (token === null) throw new Error('Missing settled coverage')
    vi.useFakeTimers()
    // An unrelated holder addition changes the durable version without reopening frame coverage.
    f.holder.add({ topicID: 'unobligated', logPosition: '001', bytes: new Uint8Array([1]) })
    expect(context.validate(token, { startVersion: () => token.durable.writeVersion })).toBe(false)
    f.coordinator.yielded(f.coordinator.selectCandidate('control', f.report))
    await vi.advanceTimersByTimeAsync(0)
    expect(f.read('status')).toMatchObject({
      kind: 'pending-app-drain',
      attempts: 2,
      nextRetryAt: Date.now() + 100,
      lastError: expect.any(Error),
      topics: obligated ? [expect.objectContaining({ reason: 'fence-retry' })] : [],
    })
    expect(f.coordinator.detail()?.attempts).toBeGreaterThan(0)
    expect(f.coordinator.detail()?.nextRetryAt).toBeGreaterThan(Date.now())
    await vi.advanceTimersByTimeAsync(100)
    expect(f.read('appDrain')).toBeNull()
    expect(f.read('status')).toEqual({ kind: 'running' })
  },
)

test('GroupPeer status moves from starting to running to disposed', async () => {
  const member = makeMLSPeer(new DurableFakeHub(), 'bob', new Uint8Array(32).fill(92))
  members.push(member)
  const read = () => {
    const method: unknown = Reflect.get(member.peer, 'status')
    return typeof method === 'function' ? method() : undefined
  }
  expect(read()).toEqual({ kind: 'starting' })
  await member.peer.replay()
  expect(read()).toEqual({ kind: 'running' })
  await member.peer.dispose()
  expect(read()).toEqual({ kind: 'disposed' })
})

test('a recovery-only peer reports running after initialisation', async () => {
  const member = makeMLSPeer(new DurableFakeHub(), 'bob', new Uint8Array(32).fill(93), {
    recoveryOnly: true,
  })
  members.push(member)
  await member.peer.replay()
  expect(member.peer.status()).toEqual({ kind: 'running' })
})

test('GroupPeer reports committed removal', async () => {
  const f = await fixture(false)
  vi.spyOn(f.member.mls, 'sendAdmission').mockReturnValue({
    admissible: false,
    reason: 'terminal',
    epoch: 1,
  })
  const retry = vi.spyOn(f.coordinator, 'retryNow')
  expect(f.read('status')).toEqual({ kind: 'removed' })
  expect(f.read('status')).toEqual({ kind: 'removed' })
  expect(retry, 'status reads never tear down source work').not.toHaveBeenCalled()
  expect(f.read('appDrain')).toBeNull()
})

test('repeated fence refusals with settled coverage retain exponential backoff', async () => {
  const f = await fixture()
  const context = f.coordinator.context()
  f.coordinator.yielded(f.coordinator.selectCandidate('control', f.report))
  await vi.waitFor(() => expect(context.admit(f.report)).not.toBeNull())
  vi.useFakeTimers()
  for (const delay of [100, 200, 400]) {
    const token = context.admit(f.report)
    if (token === null) throw new Error('Missing settled coverage')
    f.holder.add({
      topicID: 'unobligated',
      logPosition: `foreign:${delay}`,
      bytes: new Uint8Array([1]),
    })
    expect(context.validate(token, { startVersion: () => token.durable.writeVersion })).toBe(false)
    f.coordinator.yielded(f.coordinator.selectCandidate('control', f.report))
    await vi.advanceTimersByTimeAsync(0)
    expect(f.coordinator.detail()?.nextRetryAt).toBe(Date.now() + delay)
    await vi.advanceTimersByTimeAsync(delay)
    expect(f.read('appDrain')).toBeNull()
  }
})

test('retryAppDelivery immediately retries a fence-retry hold', async () => {
  const f = await fixture()
  const context = f.coordinator.context()
  f.coordinator.yielded(f.coordinator.selectCandidate('control', f.report))
  await vi.waitFor(() => expect(context.admit(f.report)).not.toBeNull())
  const token = context.admit(f.report)
  if (token === null) throw new Error('Missing settled coverage')
  vi.useFakeTimers()
  f.holder.add({ topicID: 'unobligated', logPosition: 'foreign', bytes: new Uint8Array([1]) })
  expect(context.validate(token, { startVersion: () => token.durable.writeVersion })).toBe(false)
  const authority = vi.spyOn(f.view, 'authority').mockReturnValue('held')
  f.coordinator.yielded(f.coordinator.selectCandidate('control', f.report))
  await vi.advanceTimersByTimeAsync(0)
  expect(f.coordinator.detail()?.nextRetryAt).toBe(Date.now() + 100)
  authority.mockReturnValue('open')
  await f.member.peer.retryAppDelivery()
  expect(f.member.peer.appDrain()).toBeNull()
})

test('committed removal status no longer reads closed source admission', async () => {
  const f = await fixture(false)
  const admission = vi.spyOn(f.member.mls, 'sendAdmission').mockReturnValue({
    admissible: false,
    reason: 'terminal',
    epoch: 1,
  })
  f.member.peer.reauthorize()
  admission.mockImplementation(() => {
    throw new Error('Source authority closed')
  })
  expect(() => f.member.peer.status()).not.toThrow()
  expect(f.member.peer.status()).toEqual({ kind: 'removed' })
})
