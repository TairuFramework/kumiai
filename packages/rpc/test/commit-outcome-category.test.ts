import { HubProtocolError } from '@kumiai/hub-client'
import { HeadMismatchError } from '@kumiai/hub-protocol'
import { FakeHub } from '@kumiai/rpc-testing'
import { defineErrors, getErrorDetails, hasCategory } from '@sozai/error'
import { expect, test, vi } from 'vitest'

import { PeerDisposedError } from '../src/errors.js'
import { createMemoryCommitJournal } from './fixtures/journal.js'
import { buildLedgerCommit, makeMLSPeer } from './fixtures/peer.js'

const Failures = defineErrors('TT', { CONNECTION_DOWN: 'unavailable' })
const wrongReply = () =>
  new HubProtocolError({
    procedure: 'hub/v1/publish',
    message: 'Invalid hub/v1/publish response',
    issues: [],
  })
const connectionDown = () => Failures.create('CONNECTION_DOWN', { message: 'offline' })

function setup(fill: number) {
  const hub = new FakeHub()
  const publish = vi.spyOn(hub, 'publish')
  const journal = createMemoryCommitJournal()
  const alice = makeMLSPeer({
    hub,
    localDID: 'alice',
    recoverySecret: new Uint8Array(32).fill(fill),
    options: { journal },
  })
  const commit = () =>
    alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [] }) })
  return { alice, commit, hub, journal, publish }
}

test('a refused connection after the slot write leaves the commit outcome unknown', async () => {
  const s = setup(60)
  const failure = connectionDown()
  s.publish.mockRejectedValue(failure)
  try {
    const error = await s.commit().catch((reason: unknown) => reason)
    expect(await s.journal.get()).not.toBeNull()
    expect(getErrorDetails(error)).toMatchObject({
      category: 'outcomeUnknown',
      reason: 'COMMIT_OUTCOME_UNKNOWN',
    })
    expect(error).toMatchObject({ message: 'offline', cause: failure })
    s.publish.mockRestore()
    await s.alice.peer.replay()
    expect(s.alice.mls.epoch()).toBe(2)
  } finally {
    await s.alice.peer.dispose()
  }
})

test.each([
  ['the commit', 1],
  ['a replay', 2],
] as const)(
  'a commit stored by %s with a wrong reply is found by the next replay',
  async (_name, storedBy) => {
    const s = setup(67)
    const failure = wrongReply()
    const store = s.hub.publish.bind(s.hub)
    s.publish.mockRestore()
    const publish = vi.spyOn(s.hub, 'publish').mockImplementation(async (params) => {
      if (publish.mock.calls.length === storedBy) await store(params)
      throw failure
    })
    try {
      await expect(s.commit()).rejects.toMatchObject({
        name: 'CodedError',
        category: 'outcomeUnknown',
        reason: 'COMMIT_OUTCOME_UNKNOWN',
        cause: failure,
      })
      expect(await s.journal.get()).not.toBeNull()
      if (storedBy === 2) await expect(s.alice.peer.replay()).rejects.toBe(failure)
      expect(s.alice.mls.epoch()).toBe(1)
      await s.alice.peer.replay()
      expect(s.alice.mls.epoch()).toBe(2)
      expect(await s.journal.get()).toBeNull()
      expect(publish).toHaveBeenCalledTimes(storedBy)
      expect(new Set(publish.mock.calls.map(([params]) => params.publishID)).size).toBe(1)
    } finally {
      await s.alice.peer.dispose()
    }
  },
)

test('a wrong reply before a commit is journalled is reported as it is', async () => {
  const s = setup(68)
  const failure = wrongReply()
  try {
    const commit = s.alice.peer.commit({
      build: async () => {
        throw failure
      },
    })
    await expect(commit).rejects.toBe(failure)
    expect(await s.journal.get()).toBeNull()
  } finally {
    await s.alice.peer.dispose()
  }
})

test('a failure while rebuilding a cleared commit stays unavailable', async () => {
  const s = setup(61)
  const failure = connectionDown()
  s.publish.mockRejectedValueOnce(new HeadMismatchError())
  let builds = 0
  const build = buildLedgerCommit({ member: s.alice, tokens: [] })
  try {
    const error = await s.alice.peer
      .commit({
        build: async () => {
          if (builds++ > 0) throw failure
          return build()
        },
      })
      .catch((reason: unknown) => reason)
    expect(builds).toBe(2)
    expect(await s.journal.get()).toBeNull()
    expect(hasCategory(error, 'unavailable')).toBe(true)
  } finally {
    await s.alice.peer.dispose()
  }
})

test('a slot write that failed without a record stays unavailable', async () => {
  const s = setup(62)
  const failure = connectionDown()
  vi.spyOn(s.journal, 'put').mockRejectedValueOnce(failure)
  try {
    await expect(s.commit()).rejects.toBe(failure)
    expect(s.alice.mls.epoch()).toBe(1)
  } finally {
    await s.alice.peer.dispose()
  }
})

test('a slot that cannot be read back leaves the commit outcome unknown', async () => {
  const s = setup(63)
  const failure = connectionDown()
  s.publish.mockImplementation(async () => {
    vi.spyOn(s.journal, 'get').mockRejectedValue(connectionDown())
    throw failure
  })
  try {
    await expect(s.commit()).rejects.toMatchObject({
      data: { reason: 'COMMIT_OUTCOME_UNKNOWN' },
      cause: failure,
    })
  } finally {
    await s.alice.peer.dispose()
  }
})

test.each(['markAccepted', 'clear'] as const)(
  'a storage failure in %s after acceptance leaves the commit outcome unknown',
  async (method) => {
    const s = setup(method === 'clear' ? 64 : 65)
    const failure = connectionDown()
    vi.spyOn(s.journal, method).mockRejectedValueOnce(failure)
    try {
      await expect(s.commit()).rejects.toMatchObject({
        data: { reason: 'COMMIT_OUTCOME_UNKNOWN' },
        cause: failure,
      })
    } finally {
      await s.alice.peer.dispose()
    }
  },
)

test('disposal as a publish fails keeps its class and reports an unknown outcome', async () => {
  const s = setup(66)
  const publish = Promise.withResolvers<{ sequenceID: string }>()
  s.publish.mockReturnValue(publish.promise)
  const result = s.commit().catch((reason: unknown) => reason)
  await vi.waitFor(() => expect(s.publish).toHaveBeenCalled())
  let disposal: Promise<void> | undefined
  publish.promise.catch(() => {
    disposal = s.alice.peer.dispose()
  })
  publish.reject(connectionDown())
  const error = await result
  await disposal
  expect(error).toBeInstanceOf(PeerDisposedError)
  expect(hasCategory(error, 'outcomeUnknown')).toBe(true)
  expect(hasCategory(error, 'unavailable')).toBe(false)
})
