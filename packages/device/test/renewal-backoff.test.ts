import { HubClientErrors } from '@kumiai/hub-client'
import { HubErrors } from '@kumiai/hub-protocol'
import { restoreGroupState, serializeGroupState } from '@kumiai/mls'
import { type JournalEntry, PeerErrors, type PendingCommit } from '@kumiai/rpc'
import { createRuntime, getScheduler } from '@sozai/runtime'
import { expect, test, vi } from 'vitest'

import { decodeCommitRecord, encodeCommitRecord } from '../src/commit-record.js'
import { createGroupRuntime } from '../src/group-runtime.js'
import { createLocalLogHub } from '../src/local-log-hub.js'
import { buildRequiredCommit } from './fixtures/commit.js'
import { createControllerTeam } from './fixtures/controller-team.js'
import { renewalFixture } from './fixtures/renewal.js'

const pause = (delay: number) => new Promise<void>((resolve) => setTimeout(resolve, delay))

test('a failed ended-binding read waits for the renewal delay before reading again', async () => {
  const f = await renewalFixture()
  const readHandle = f.registry.registry.readHandle.bind(f.registry.registry)
  let failing = true
  let reads = 0
  f.peer.commit = async ({ build }) => {
    const built = await buildRequiredCommit(build)
    await f.put(built)
    await f.registry.replaceRecovery({
      groupID: f.group.groupID,
      handle: await restoreGroupState({
        serialized: decodeCommitRecord(built.journal).candidate,
        resolveControllerChain: f.storage.resolveControllerChain?.(f.storage.base),
      }),
    })
    await f.commits.journal.clear({ publishID: 'attempt-1', outcome: 'recovered' })
    await f.member.write(f.group.groupID, { receipts: [] })
    vi.spyOn(f.registry.registry, 'readHandle').mockImplementation(async (params) => {
      reads++
      if (failing) throw new Error('storage read failed')
      return readHandle(params)
    })
    return {}
  }
  vi.useFakeTimers()
  let done = false
  const checked = f.commits.renew({ peer: f.peer, params: f.params, signal: f.signal.signal }).then(
    () => {
      done = true
      return 'installed'
    },
    (error: unknown) => {
      done = true
      return error
    },
  )
  try {
    await f.commits.drained()
    await vi.advanceTimersByTimeAsync(0)
    expect(reads).toBe(1)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(249)
    expect(reads).toBe(1)
    failing = false
    await vi.advanceTimersByTimeAsync(1)
    expect(await checked).toBe('installed')
    expect(reads).toBe(2)
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    failing = false
    f.signal.abort(new Error('test ended'))
    await checked
    await f.commits.drained()
    vi.useRealTimers()
  }
})

test.each(['HUB_UNREACHABLE', 'RATE_LIMITED'] as const)(
  'a renewal backs off failed hub reads: %s',
  async (reason) => {
    const f = await createControllerTeam({ kinds: ['controller'] })
    const own = f.members[0]
    const device = f.devices[0]
    const group = f.groups[0]
    if (own == null || device == null || group == null) throw new Error('Missing creator')
    const params = await f.bindingFor({ member: own, kind: 'management' })
    const reads = vi.spyOn(own.base, 'device')
    let fetches = 0
    f.hub.beforeFetch = async (did) => {
      if (did !== own.did) return
      if (++fetches > 60) {
        f.hub.beforeFetch = async () => {}
        return
      }
      throw reason === 'RATE_LIMITED'
        ? HubErrors.create('RATE_LIMITED')
        : HubClientErrors.create('HUB_UNREACHABLE')
    }
    let done = false
    const result = group.renewBinding(params).then(
      () => {
        done = true
      },
      () => {
        done = true
      },
    )
    try {
      await pause(1200)
      expect(done).toBe(false)
      expect(fetches).toBeGreaterThan(1)
      expect(fetches).toBeLessThan(12)
      expect(reads.mock.calls.length).toBeLessThan(160)
      expect(group.health()).toMatchObject({ running: true, blocked: null })
    } finally {
      f.hub.beforeFetch = async () => {}
      await device.dispose()
      await result
    }
  },
)

test.each([
  'unstored attempt',
  'other receipt',
  'refused receipt',
  'storage read',
  'receipt cleanup',
] as const)('a waiting renewal preserves runtime backoff after a failing %s', async (failure) => {
  const f = await renewalFixture()
  const ports = await f.storage.group(f.storage.base, f.group.groupID)
  const peer = {
    ...f.peer,
    protocol: () => {
      throw new Error('No protocols')
    },
    dropAppFrame: async () => {},
    retryAppDelivery: async () => {},
    recover: async () => ({ advanced: false, reenact: [] }),
    leaveLog: async () => {
      throw new Error('Log open')
    },
    resync: async () => {},
    anchorEpoch: () => 0,
    reauthorize: () => {},
    dispose: async () => {},
    drained: async () => {},
    isActivated: () => true,
    reconcileAdoptions: async () => ({ state: 'ready' as const, pending: 0 }),
  }
  let settlements = 0
  const runtime = createGroupRuntime({
    scheduler: getScheduler(createRuntime()),
    source: async () => ({ hub: createLocalLogHub({ store: ports.localLog }), logSource: 'local' }),
    build: async () => peer,
    retry: () => true,
    settle: async () => {
      settlements++
      await f.commits.replay(peer)
    },
  })
  f.reconcile.mockImplementation((options) => runtime.reconcile(options))
  await runtime.start()
  const error = new Error('storage or hook unavailable')
  let failing = false
  const device = f.storage.device.bind(f.storage)
  let reads = 0
  const stop = new Error('stop waiting')
  vi.spyOn(f.storage, 'device').mockImplementation(async (scope) => {
    if (++reads > 200) f.signal.abort(stop)
    const port = await device(scope)
    return {
      ...port,
      groups: {
        ...port.groups,
        get: async (id) => {
          if (failing && failure === 'storage read' && scope !== f.storage.base) throw error
          return port.groups.get(id)
        },
        replace: async (record) => {
          if (failing && failure === 'receipt cleanup' && record.receipts.length === 0) throw error
          return port.groups.replace(record)
        },
      },
    }
  })
  let attempts = 0
  peer.commit = async ({ build }) => {
    if (failure === 'unstored attempt') throw HubClientErrors.create('HUB_UNREACHABLE')
    const built = await buildRequiredCommit(build)
    const publishID = await f.put(built)
    if (++attempts > 1) throw error
    if (failure === 'storage read') {
      failing = true
      throw PeerErrors.create('COMMIT_OUTCOME_UNKNOWN')
    }
    await f.commits.journal.clear({
      publishID,
      outcome: failure === 'refused receipt' ? 'refused' : 'rebuilding',
    })
    if (failure === 'other receipt') {
      const row = await f.member.read(f.group.groupID)
      await f.member.write(f.group.groupID, {
        receipts: [
          ...row.receipts,
          {
            publishID: 'other',
            kind: 'remove',
            outcome: 'lost',
            bodies: [],
            journal: encodeCommitRecord({
              kind: 'remove',
              candidate: serializeGroupState(f.group),
              added: ['missing'],
              removed: [],
            }),
          },
        ],
      })
    }
    if (failure === 'refused receipt') await ports.commitJournal.forgetRefused()
    if (failure === 'receipt cleanup') {
      f.admit.mockRejectedValue(error)
      failing = true
    } else f.lost.mockRejectedValue(error)
    return {}
  }
  let done = false
  const result = f.commits.renew({ peer, params: f.params, signal: f.signal.signal }).then(
    () => {
      done = true
    },
    () => {
      done = true
    },
  )
  try {
    await pause(1200)
    expect(done).toBe(false)
    expect(reads).toBeLessThan(150)
    expect(settlements).toBeLessThan(9)
    expect(f.lost.mock.calls.length).toBeLessThan(9)
    if (failure === 'unstored attempt') {
      expect(runtime.status().settled).toBe(true)
      expect(settlements).toBe(1)
      expect(f.reconcile).not.toHaveBeenCalled()
    }
  } finally {
    f.signal.abort(stop)
    failing = false
    f.lost.mockResolvedValue()
    await result
    await runtime.stop()
    await f.commits.drained()
  }
})

test('wakes without evidence preserve the growing delay and an abort clears its timer', async () => {
  const f = await renewalFixture()
  let attempts = 0
  f.peer.commit = async () => {
    if (++attempts > 10) f.signal.abort(new Error('retry bound exceeded'))
    throw HubClientErrors.create('HUB_UNREACHABLE')
  }
  vi.useFakeTimers()
  const stop = new Error('stop waiting')
  const result = f.commits.renew({ peer: f.peer, params: f.params, signal: f.signal.signal })
  const checked = expect(result).rejects.toBe(stop)
  try {
    await vi.advanceTimersByTimeAsync(0)
    expect(attempts).toBe(1)
    for (let wake = 0; wake < 20; wake++) {
      f.commits.changed()
      await vi.advanceTimersByTimeAsync(0)
    }
    await vi.advanceTimersByTimeAsync(249)
    expect(attempts).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(attempts).toBe(2)
    f.commits.changed()
    await vi.advanceTimersByTimeAsync(499)
    expect(attempts).toBe(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(attempts).toBe(3)
    await vi.advanceTimersByTimeAsync(999)
    expect(attempts).toBe(3)
    expect(f.reconcile).not.toHaveBeenCalled()
  } finally {
    f.signal.abort(stop)
    await checked
    await f.commits.drained()
    expect(vi.getTimerCount()).toBe(0)
    vi.useRealTimers()
  }
})

test.each(['installed', 'beaten', 'ended', 'aborted'] as const)(
  '%s evidence ends a maximum renewal delay at once',
  async (evidence) => {
    const f = await renewalFixture()
    let attempts = 0
    f.peer.commit = async ({ build }) => {
      const built = await buildRequiredCommit(build)
      const publishID = await f.put(built)
      if (++attempts === 1) throw PeerErrors.create('COMMIT_OUTCOME_UNKNOWN')
      await f.accept(built, publishID)
      return {}
    }
    vi.useFakeTimers()
    const timer = vi.spyOn(globalThis, 'setTimeout')
    const result = f.commits.renew({ peer: f.peer, params: f.params, signal: f.signal.signal })
    const checked = result.then(
      () => 'installed',
      (error: unknown) => error,
    )
    const stop = new Error('stop waiting')
    try {
      await f.commits.drained()
      await vi.advanceTimersByTimeAsync(0)
      await vi.advanceTimersByTimeAsync(31_750)
      expect(timer.mock.calls.some(([, delay]) => delay === 20_000)).toBe(true)
      const entry = await f.commits.journal.get()
      if (entry == null) throw new Error('Missing attempt')
      if (evidence === 'installed') {
        await f.commits.adoptJournalled(entry.journal)
      } else if (evidence === 'aborted') f.signal.abort(stop)
      else {
        await f.commits.journal.clear({
          publishID: entry.publishID,
          outcome: evidence === 'beaten' ? 'rebuilding' : 'recovered',
        })
        if (evidence === 'ended') await f.commits.settle()
      }
      await vi.advanceTimersByTimeAsync(0)
      await f.commits.drained()
      let done = false
      void checked.then(() => {
        done = true
      })
      await vi.advanceTimersByTimeAsync(0)
      expect(done).toBe(true)
      if (evidence === 'ended') expect(await checked).toMatchObject({ name: 'CommitLostError' })
      else if (evidence === 'aborted') expect(await checked).toBe(stop)
      else expect(await checked).toBe('installed')
      expect(attempts).toBe(evidence === 'beaten' ? 2 : 1)
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      f.signal.abort(stop)
      await checked
      await f.commits.drained()
      timer.mockRestore()
      vi.useRealTimers()
    }
  },
)

test('new loss evidence resets the delay before another failed attempt', async () => {
  const f = await renewalFixture()
  let attempts = 0
  f.peer.commit = async ({ build }) => {
    if (++attempts === 2) throw HubClientErrors.create('HUB_UNREACHABLE')
    const built = await buildRequiredCommit(build)
    const publishID = await f.put(built)
    if (attempts === 1) throw PeerErrors.create('COMMIT_OUTCOME_UNKNOWN')
    await f.accept(built, publishID)
    return {}
  }
  vi.useFakeTimers()
  const result = f.commits.renew({ peer: f.peer, params: f.params, signal: f.signal.signal })
  const checked = result.catch((error: unknown) => error)
  try {
    await f.commits.drained()
    await vi.advanceTimersByTimeAsync(31_750)
    await f.commits.journal.clear({ publishID: 'attempt-1', outcome: 'rebuilding' })
    await vi.advanceTimersByTimeAsync(0)
    await f.commits.drained()
    expect(attempts).toBe(2)
    await vi.advanceTimersByTimeAsync(249)
    expect(attempts).toBe(2)
    await vi.advanceTimersByTimeAsync(1)
    await f.commits.drained()
    expect(attempts).toBe(3)
    expect(await checked).toBeUndefined()
    expect(f.lost).not.toHaveBeenCalled()
  } finally {
    f.signal.abort(new Error('test ended'))
    await checked
    await f.commits.drained()
    expect(vi.getTimerCount()).toBe(0)
    vi.useRealTimers()
  }
})

test('a waiting renewal preserves the runtime retry through its maximum delay', async () => {
  const f = await renewalFixture()
  const ports = await f.storage.group(f.storage.base, f.group.groupID)
  let settlements = 0
  let failing = true
  const runtime = createGroupRuntime({
    scheduler: getScheduler(createRuntime()),
    source: async () => ({ hub: createLocalLogHub({ store: ports.localLog }), logSource: 'local' }),
    build: async () => ({
      ...f.peer,
      protocol: () => {
        throw new Error('No protocols')
      },
      dropAppFrame: async () => {},
      retryAppDelivery: async () => {},
      recover: async () => ({ advanced: false, reenact: [] }),
      leaveLog: async () => {
        throw new Error('Log open')
      },
      resync: async () => {},
      anchorEpoch: () => 0,
      reauthorize: () => {},
      dispose: async () => {},
      drained: async () => {},
      isActivated: () => true,
      reconcileAdoptions: async () => ({ state: 'ready' as const, pending: 0 }),
    }),
    retry: () => true,
    settle: async () => {
      settlements++
      if (failing) throw new Error('storage unavailable')
    },
  })
  f.reconcile.mockImplementation((options) => runtime.reconcile(options))
  f.peer.commit = async ({ build }) => {
    await f.put(await buildRequiredCommit(build))
    return {}
  }
  vi.useFakeTimers()
  const stop = new Error('stop waiting')
  let renewal: Promise<unknown> | undefined
  try {
    await runtime.start()
    await vi.advanceTimersByTimeAsync(0)
    for (let request = 0; request < 20; request++) runtime.reconcile({ preserveRetry: true })
    await vi.advanceTimersByTimeAsync(249)
    expect(settlements).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(settlements).toBe(2)
    for (let request = 0; request < 20; request++) runtime.reconcile({ preserveRetry: true })
    await vi.advanceTimersByTimeAsync(499)
    expect(settlements).toBe(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(settlements).toBe(3)
    for (const delay of [1000, 2000, 4000, 8000, 16_000]) await vi.advanceTimersByTimeAsync(delay)
    expect(settlements).toBe(8)
    renewal = f.commits
      .renew({ peer: f.peer, params: f.params, signal: f.signal.signal })
      .catch((error: unknown) => error)
    await f.commits.drained()
    await vi.advanceTimersByTimeAsync(0)
    expect(f.reconcile).toHaveBeenCalledExactlyOnceWith({ preserveRetry: true })
    expect(settlements).toBe(8)
    failing = false
    await vi.advanceTimersByTimeAsync(19_999)
    expect(settlements).toBe(8)
    await vi.advanceTimersByTimeAsync(1)
    expect(settlements).toBe(9)
    expect(runtime.status().settled).toBe(true)
  } finally {
    f.signal.abort(stop)
    if (renewal != null) expect(await renewal).toBe(stop)
    await f.commits.drained()
    await runtime.stop()
    expect(vi.getTimerCount()).toBe(0)
    vi.useRealTimers()
  }
})

test('installation during a failed retry delay resolves before another attempt', async () => {
  const f = await renewalFixture()
  const release = Promise.withResolvers<void>()
  let first: PendingCommit | undefined
  let stored: JournalEntry | undefined
  let attempts = 0
  f.peer.commit = async ({ build }) => {
    if (++attempts === 1) {
      first = await buildRequiredCommit(build)
      const publishID = await f.put(first)
      stored = (await f.commits.journal.get()) ?? undefined
      await f.commits.journal.clear({ publishID, outcome: 'rebuilding' })
      return {}
    }
    if (attempts === 2) throw HubClientErrors.create('HUB_UNREACHABLE')
    await release.promise
    return {}
  }
  vi.useFakeTimers()
  let done = false
  const result = f.commits.renew({ peer: f.peer, params: f.params, signal: f.signal.signal })
  const checked = result.then(
    () => {
      done = true
    },
    (error: unknown) => error,
  )
  try {
    await f.commits.drained()
    await vi.advanceTimersByTimeAsync(0)
    await f.commits.drained()
    expect(attempts).toBe(2)
    if (first == null || stored == null) throw new Error('Missing first attempt')
    const ports = await f.storage.group(f.storage.base, f.group.groupID)
    await ports.commitJournal.put(stored)
    await f.commits.adoptJournalled(first.journal)
    await vi.advanceTimersByTimeAsync(0)
    expect(done).toBe(true)
    expect(attempts).toBe(2)
    expect(await checked).toBeUndefined()
  } finally {
    f.signal.abort(new Error('test ended'))
    release.resolve()
    await checked
    await f.commits.drained()
    vi.useRealTimers()
  }
})
