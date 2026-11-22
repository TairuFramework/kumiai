import { encodeEventFrame } from '@kumiai/broadcast'
import { defer } from '@sozai/async'
import { expect, test } from 'vitest'

import {
  type AppCompletionCoverageSource,
  registerAppCompletionCoverage,
} from '../src/app-completion-coverage.js'
import { createAppLane } from '../src/app-lane.js'
import { testAppLaneParams } from './fixtures/app-lane.js'
import { completeTestRecord, createFakeCrypto } from './fixtures/fake-crypto.js'

test('disposed lanes retain completion coverage until opened ownership is released', async () => {
  const key = { groupID: 'disposed-lane', incarnation: 1 }
  const params = testAppLaneParams({
    groupKey: key,
    mux: {} as never,
    appliedEpoch: () => 1,
    crypto: createFakeCrypto(),
    localDID: 'bob',
    protocols: {},
    retentionSeconds: 60,
    anchor: () => ({ epoch: 1, secret: new Uint8Array(32).fill(1) }),
    groupID: () => key.groupID,
  })
  const registrations = new Set<AppCompletionCoverageSource>()
  registerAppCompletionCoverage(params.completion, (source) => {
    registrations.add(source)
    return {
      advance: async () => {},
      unbind: () => {
        registrations.delete(source)
      },
    }
  })
  const first = createAppLane(params)
  expect(registrations.size).toBe(1)
  first.dispose()
  expect(registrations.size).toBe(1)
  await first.joinOpenedOwnership()
  first.releaseOpened()
  expect(registrations.size).toBe(0)
  const second = createAppLane(params)
  expect(registrations.size).toBe(1)
  second.dispose()
  await second.joinOpenedOwnership()
  second.releaseOpened()
  expect(registrations.size).toBe(0)
})

test('an in-flight handler completes after disposal before its coverage registration is released', async () => {
  const key = { groupID: 'disposed-in-flight', incarnation: 1 }
  const record = completeTestRecord(
    {
      frame: { id: 'saved', topicID: 'chat', protocol: 'chat', segment: 1, position: '01' },
      payload: encodeEventFrame({ prc: 'posted', data: {} }),
      senderDID: 'alice',
    },
    key,
    'posted',
    1,
  )
  const records = new Map([[record.frame.id, record]])
  const reader = createFakeCrypto({
    pending: {
      persistOpened: async (_state, saved) => {
        records.set(saved.frame.id, saved)
      },
      list: async () => [...records.values()],
      complete: async (id) => {
        records.delete(id)
      },
    },
  })
  const entered = defer<void>()
  const release = defer<void>()
  const failure = new AbortController()
  const params = testAppLaneParams({
    groupKey: key,
    mux: {
      retainTopic() {},
      fetchTopic: async () => ({ messages: [], head: '01', oldest: null, gap: true }),
    } as never,
    appliedEpoch: () => 1,
    crypto: reader,
    localDID: 'bob',
    protocols: { chat: { posted: { type: 'event', retain: 'log' } } },
    retentionSeconds: 60,
    anchor: () => ({ epoch: 1, secret: new Uint8Array(32).fill(1) }),
    groupID: () => key.groupID,
    openedFailureSignal: failure.signal,
    deliver: async () => {
      entered.resolve()
      await release.promise
    },
  })
  let active = true
  registerAppCompletionCoverage(params.completion, () => ({
    advance: async () => {
      if (!active) {
        failure.abort(new Error('Disposed coverage advance'))
        throw failure.signal.reason
      }
    },
    unbind: () => {
      active = false
    },
  }))
  const lane = createAppLane(params)
  try {
    await lane.restore([record])
    await lane.deliver()
    lane.retryDelivery()
    await entered.promise
    lane.dispose()
    expect(active).toBe(true)
    release.resolve()
    await expect(lane.idle()).resolves.toBeUndefined()
    expect(records.size).toBe(0)
    expect(lane.pendingRecords()).toEqual([])
    lane.releaseOpened()
    expect(active).toBe(false)
  } finally {
    release.resolve()
    lane.dispose()
    await lane.joinOpenedOwnership()
    lane.releaseOpened()
  }
})

test('joining started ownership leaves a live lane open', async () => {
  const key = { groupID: 'live-ownership-join', incarnation: 1 }
  const lane = createAppLane(
    testAppLaneParams({
      groupKey: key,
      mux: {} as never,
      appliedEpoch: () => 1,
      crypto: createFakeCrypto(),
      localDID: 'bob',
      protocols: {},
      retentionSeconds: 60,
      anchor: () => ({ epoch: 1, secret: new Uint8Array(32).fill(1) }),
      groupID: () => key.groupID,
    }),
  )
  try {
    expect(lane.retentionDrain().authority()).toBe('open')
    await lane.joinOpenedOwnership()
    expect(lane.retentionDrain().authority(), 'a join cannot close live opening authority').toBe(
      'open',
    )
  } finally {
    lane.dispose()
    await lane.joinOpenedOwnership()
    lane.releaseOpened()
  }
})
