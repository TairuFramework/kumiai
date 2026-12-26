import { drainUntil } from '@kumiai/rpc-testing'
import { expect, test, vi } from 'vitest'

import type { MemoryGroupMLS } from './fixtures/memory-group-mls.js'
import { buildLedgerCommit, makeMLSPeer } from './fixtures/peer.js'
import {
  canSend,
  flyingEntry,
  owedEntry,
  prepareRefusedRecovery,
} from './fixtures/refused-recovery.js'

async function installFrom(params: {
  requester: MemoryGroupMLS
  responder: MemoryGroupMLS
  requestID: string
}) {
  const { requester, responder, requestID } = params
  const request = await requester.createRecoveryRequest({ purpose: 'rejoin', requestID })
  const pending = await requester.applyRecovery({
    requestID,
    sealed: await responder.sealGroupInfo(request),
  })
  if (pending == null || 'renewalRequired' in pending) throw new Error('Missing recovery candidate')
  await pending.onAccepted()
  return pending
}

async function stopped(epoch: number) {
  const s = await prepareRefusedRecovery({ epoch })
  const oldHelper = s.responder.mls.restart()
  const device = s.start()
  const read = device.mls.recoveryInstallState.bind(device.mls)
  let stopped = false
  device.mls.recoveryInstallState = async (query) => {
    if (stopped) throw new Error('stopped after the install')
    return read(query)
  }
  const apply = device.mls.applyRecovery.bind(device.mls)
  device.mls.applyRecovery = async (params) => {
    const pending = await apply(params)
    if (pending == null || 'renewalRequired' in pending) return pending
    return {
      ...pending,
      onAccepted: async () => {
        await pending.onAccepted()
        stopped = true
        throw new Error('stopped after the install')
      },
    }
  }
  await expect(device.peer.recover()).rejects.toThrow('stopped after the install')
  await device.peer.dispose()
  return { s, device, oldHelper }
}

test.each([1, 2])(
  'a recovery installed before the group moved on is finished: epoch %s',
  async (epoch) => {
    const { s, device } = await stopped(epoch)
    const commit = s.responder.mls.buildCommit([])
    await device.mls.processCommit({ commit, context: {} })
    s.responder.mls.adopt(commit)
    const silence = s.silenceResponder()
    const restarted = s.start(device)
    await restarted.peer.replay()
    expect(s.record()).toBeNull()
    expect(await s.recoveryJournal.abandoned()).toEqual([])
    expect(s.accepts).toEqual([1])
    expect((await s.anchorStore.load())?.pending).toMatchObject({ recovery: true, forced: true })
    expect(await canSend(restarted)).toBe(false)
    const intent = s.intent()
    expect([
      ...(intent?.owed ?? []),
      ...(intent?.inFlight ?? []),
      ...(intent?.awaitingBootstrap?.entries ?? []),
      ...(await restarted.mls.getLedger()),
    ]).toEqual(expect.arrayContaining([owedEntry, flyingEntry]))
    silence()
    const recovered = restarted.peer.recover()
    await drainUntil({
      done: () => s.events.at(-1)?.phase === 'succeeded',
      description: 'the observed recovery',
    })
    await recovered
    expect((await s.anchorStore.load())?.pending).toBeUndefined()
    expect(await canSend(restarted)).toBe(true)
  },
)

test.each([false, true])(
  'another installed recovery overtakes without losing the journal: same epoch %s',
  async (sameEpoch) => {
    const { s, device, oldHelper } = await stopped(1)
    const host = device.mls.restart()
    await installFrom({
      requester: host,
      responder: sameEpoch ? oldHelper : s.responder.mls,
      requestID: 'host-recovery',
    })
    s.silenceResponder()
    const restarted = s.start({ ...device, mls: host })
    await restarted.peer.replay()
    expect(s.record()).toBeNull()
    expect(await s.recoveryJournal.abandoned()).toEqual([])
    expect(await canSend(restarted)).toBe(false)
  },
)

test.each([15, 16])(
  'a recovery whose receipt was removed retains its entries: %s later installs',
  async (count) => {
    const { s, device } = await stopped(2)
    const host = device.mls.restart()
    for (let index = 0; index < count; index++)
      await installFrom({ requester: host, responder: s.responder.mls, requestID: `host-${index}` })
    const restored = host.snapshot()
    const start = s.start({ ...device, mls: host })
    s.silenceResponder()
    await start.peer.replay()
    expect(start.mls.snapshot().recoveryReceipts).toEqual(restored.recoveryReceipts)
    expect(await canSend(start)).toBe(false)
    expect((await s.recoveryJournal.abandoned()).length).toBe(count === 16 ? 1 : 0)
    if (count === 16) {
      const second = await s.restart(start)
      await second.peer.replay()
      expect((await s.anchorStore.load())?.pending).toMatchObject({ recovery: true })
      expect(await canSend(second)).toBe(false)
    }
    const intent = s.intent()
    expect([
      ...(intent?.owed ?? []),
      ...(intent?.inFlight ?? []),
      ...(intent?.awaitingBootstrap?.entries ?? []),
    ]).toEqual(expect.arrayContaining([owedEntry, flyingEntry]))
  },
)

test('the need for an anchor recovery survives a second restart', async () => {
  const { s, device } = await stopped(1)
  const commit = s.responder.mls.buildCommit([])
  await device.mls.processCommit({ commit, context: {} })
  s.responder.mls.adopt(commit)
  s.silenceResponder()
  const first = s.start(device)
  await first.peer.replay()
  expect(s.record()).toBeNull()
  const pending = (await s.anchorStore.load())?.pending
  expect(pending).toMatchObject({ recovery: true })
  const second = await s.restart(first)
  await second.peer.replay()
  expect((await s.anchorStore.load())?.pending).toEqual(pending)
  expect(await canSend(second)).toBe(false)
})

test('the anchor of a recovery comes from the judged state', async () => {
  const s = await prepareRefusedRecovery()
  const device = s.start()
  await device.peer.resync()
  const read = device.mls.recoveryInstallState.bind(device.mls)
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let capturedEpoch: number | undefined
  device.mls.recoveryInstallState = async (query) => {
    const answer = await read(query)
    if (answer.kind === 'current' && capturedEpoch == null) {
      capturedEpoch = answer.exported.epoch
      entered.resolve()
      await release.promise
    }
    return answer
  }
  const exports = vi.spyOn(device.crypto, 'exportSecret')
  const recovering = device.peer.recover()
  await Promise.race([
    entered.promise,
    recovering.then(() => {
      throw new Error('receipt was never queried')
    }),
  ])
  const commit = s.responder.mls.buildCommit([])
  await device.mls.processCommit({ commit, context: {} })
  s.responder.mls.adopt(commit)
  release.resolve()
  await recovering
  expect(device.peer.anchorEpoch()).toBe(capturedEpoch)
  expect(device.peer.anchorEpoch()).toBeLessThan(device.mls.epoch())
  expect(exports).not.toHaveBeenCalled()
})

test('a state that cannot be read keeps the attempt', async () => {
  const { s, device } = await stopped(1)
  s.silenceResponder()
  const journal = await s.recoveryJournal.get()
  const slot = await s.anchorStore.load()
  const intent = await s.recoveryJournal.getIntent()
  const restarted = s.start(device)
  const read = vi
    .spyOn(restarted.mls, 'recoveryInstallState')
    .mockRejectedValue(new Error('unreadable receipt'))
  await expect(restarted.peer.replay()).rejects.toThrow('unreadable receipt')
  expect(await s.recoveryJournal.get()).toEqual(journal)
  expect(await s.anchorStore.load()).toEqual(slot)
  expect(await s.recoveryJournal.getIntent()).toEqual(intent)
  read.mockRestore()
  await vi.advanceTimersByTimeAsync(1000)
  await restarted.peer.replay()
  expect(s.record()).toBeNull()
})

test('a commit before the judgement keeps the requirement', async () => {
  const s = await prepareRefusedRecovery()
  const device = s.start()
  await device.peer.resync()
  const read = device.mls.recoveryInstallState.bind(device.mls)
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let held = false
  device.mls.recoveryInstallState = async (query) => {
    if (!held) {
      held = true
      entered.resolve()
      await release.promise
    }
    return read(query)
  }
  const recovering = device.peer.recover()
  await Promise.race([
    entered.promise,
    recovering.then(() => {
      throw new Error('receipt was never queried')
    }),
  ])
  const commit = s.responder.mls.buildCommit([])
  await device.mls.processCommit({ commit, context: {} })
  s.responder.mls.adopt(commit)
  release.resolve()
  await recovering
  expect(await canSend(device)).toBe(false)
  expect((await s.anchorStore.load())?.pending).toMatchObject({ recovery: true })
  expect(device.peer.anchorEpoch()).toBe(1)
  await vi.advanceTimersByTimeAsync(1000)
  await drainUntil({
    done: () => s.events.filter((event) => event.phase === 'succeeded').length === 2,
    description: 'the automatic follow-up recovery',
  })
  expect(await canSend(device)).toBe(true)
  expect((await s.anchorStore.load())?.pending).toBeUndefined()
})

test.each([false, true, 'installed', 'captured'] as const)(
  'a recovery observation preserves the pending anchor: %s',
  async (abandoned) => {
    const { s, device } = await stopped(2)
    const { createRecoveryRecord } = await import('../src/peer-recovery-record.js')
    const { createPeerState } = await import('../src/peer-state.js')
    const state = createPeerState({ epoch: 2 })
    state.anchorPending = (await s.anchorStore.load())?.pending
    const port = device.mls.restart()
    vi.spyOn(port, 'recoveryInstallState').mockResolvedValue({ kind: 'absent', isCertain: false })
    const release = vi.fn(async () => {})
    const capture = vi.fn(async () => {})
    const get = s.recoveryJournal.get.bind(s.recoveryJournal)
    const journal = {
      ...s.recoveryJournal,
      get: async () => {
        const record = await get()
        return record == null
          ? null
          : { ...record, abandoned: typeof abandoned === 'string' ? false : abandoned }
      },
    }
    const unit = createRecoveryRecord({
      state,
      mux: {} as Parameters<typeof createRecoveryRecord>[0]['mux'],
      owed: {} as Parameters<typeof createRecoveryRecord>[0]['owed'],
      commitCursor: {
        readPosition: () => null,
        qualifyCommitCursor: async () => {},
        persistStrand: async () => {},
        pruneAbandoned: async () => {},
        saveCommitCursor: async () => {},
      },
      commitLane: {} as Parameters<typeof createRecoveryRecord>[0]['commitLane'],
      anchorRotation: {
        finishSealBarrier: () => {},
        captureAnchor: capture,
        requireOvertakenRecovery: async () => {},
        resolveAnchorRotation: async () => {},
        releaseUnlanded: async () => {},
        resolveRefused: release,
        advanceHandle: async ({ ratchet }) => {
          const result = await ratchet()
          if (abandoned === 'captured') state.anchorRecoveryPending = false
          return result
        },
      },
      abandoned: new Map(),
      appliedByEpoch: new Map(),
      reportedBlocks: new Map(),
      assertLive: () => {},
      recoveryBlock: () => null,
      clearRecoveryRetry: () => {},
      blockRecovery: () => {},
    })
    if (typeof abandoned === 'string') {
      state.anchorRecoveryPending = true
      state.healRequested = true
      const stored = await journal.get()
      if (stored == null) throw new Error('Missing installed journal')
      const { openRecoveryRecord } = await import('../src/recovery-record.js')
      await unit.finishInstalled({ port, record: openRecoveryRecord(stored) })
      expect(state.healRequested).toBe(abandoned === 'installed')
    } else await unit.settlePendingAnchor({ port, recoveryJournal: journal })
    expect(release).not.toHaveBeenCalled()
    expect(capture).not.toHaveBeenCalled()
  },
)

test('two overtaken recoveries are followed by an observed one', async () => {
  const { s, device } = await stopped(1)
  const moveOn = async (target: MemoryGroupMLS) => {
    const commit = s.responder.mls.buildCommit([])
    await target.processCommit({ commit, context: {} })
    s.responder.mls.adopt(commit)
  }
  await moveOn(device.mls)
  const restore = s.silenceResponder()
  const second = s.start(device)
  await second.peer.replay()
  expect(s.record()).toBeNull()
  restore()
  const apply = second.mls.applyRecovery.bind(second.mls)
  const read = second.mls.recoveryInstallState.bind(second.mls)
  let ended = false
  second.mls.recoveryInstallState = async (query) => {
    if (ended) throw new Error('stopped after second install')
    return read(query)
  }
  second.mls.applyRecovery = async (params) => {
    const pending = await apply(params)
    if (pending == null || 'renewalRequired' in pending) return pending
    return {
      ...pending,
      onAccepted: async () => {
        await pending.onAccepted()
        ended = true
        throw new Error('stopped after second install')
      },
    }
  }
  await expect(second.peer.recover()).rejects.toThrow('stopped after second install')
  await second.peer.dispose()
  await moveOn(second.mls)
  const allow = s.silenceResponder()
  const third = s.start(second)
  await third.peer.replay()
  expect(s.record()).toBeNull()
  expect(await s.recoveryJournal.abandoned()).toEqual([])
  expect(await canSend(third)).toBe(false)
  allow()
  expect(await third.peer.recover()).toHaveProperty('advanced', true)
  expect(await canSend(third)).toBe(true)
  expect(s.commits()).toHaveLength(3)
  await vi.advanceTimersByTimeAsync(1000)
  expect(s.commits()).toHaveLength(3)
})

test.each([
  { count: 16, sameEpoch: false, secondRestart: false },
  { count: 16, sameEpoch: false, secondRestart: true },
  { count: 16, sameEpoch: true, secondRestart: false },
  { count: 16, sameEpoch: true, secondRestart: true },
  { count: 15, sameEpoch: false, secondRestart: true },
])(
  'receipt eviction finishes bootstrap and retains every entry: %j',
  async ({ count, sameEpoch, secondRestart }) => {
    const { s, device, oldHelper } = await stopped(2)
    const host = device.mls.restart()
    const originalEpoch = host.epoch()
    for (let index = 0; index < count; index++) {
      const pending = await installFrom({
        requester: host,
        responder: sameEpoch ? oldHelper : s.responder.mls,
        requestID: `evict-${index}`,
      })
      if (!sameEpoch) s.responder.mls.adopt(pending.commit)
    }
    expect(host.epoch()).toBe(sameEpoch ? originalEpoch : originalEpoch + count)
    const allow = s.silenceResponder()
    const first = s.start({ ...device, mls: host })
    const firstReplay = await first.peer.replay()
    expect((await s.recoveryJournal.abandoned()).length).toBe(count === 16 ? 1 : 0)
    const active = secondRestart ? await s.restart(first) : first
    const nextReplay = secondRestart ? await active.peer.replay() : { reenact: [] }
    expect((await s.anchorStore.load())?.pending).toMatchObject({ recovery: true })
    expect(await canSend(active)).toBe(false)
    allow()
    const recovered = await active.peer.recover()
    expect(recovered.advanced).toBe(true)
    expect(await canSend(active)).toBe(true)
    expect((await s.anchorStore.load())?.pending).toBeUndefined()
    expect(s.intent()?.awaitingBootstrap ?? null).toBeNull()
    const reenact = [
      ...new Set([
        ...(firstReplay.reenact ?? []),
        ...(nextReplay.reenact ?? []),
        ...recovered.reenact,
      ]),
    ]
    expect(reenact).toEqual(expect.arrayContaining([owedEntry, flyingEntry]))
    expect(s.commits()).toHaveLength(2)
    await active.peer.commit({ build: buildLedgerCommit({ member: active, tokens: reenact }) })
    await s.responder.peer.resync()
    expect(s.intent()).toBeNull()
    for (const token of [owedEntry, flyingEntry]) {
      expect((await active.mls.getLedger()).filter((entry) => entry === token)).toHaveLength(1)
      expect((await s.responder.mls.getLedger()).filter((entry) => entry === token)).toHaveLength(1)
    }
  },
)

test('closing the log settles a recovery that was overtaken', async () => {
  const { s, device } = await stopped(1)
  const commit = s.responder.mls.buildCommit([])
  await device.mls.processCommit({ commit, context: {} })
  s.responder.mls.adopt(commit)
  const closed = makeMLSPeer({
    hub: s.hub,
    localDID: 'bob',
    recoverySecret: new Uint8Array(32).fill(0xc7),
    options: { restartOf: device, isLogClosed: () => true },
  })
  try {
    await closed.peer.leaveLog({ read: false })
    expect(s.record()).toBeNull()
    expect(await s.recoveryJournal.abandoned()).toEqual([])
  } finally {
    await closed.peer.dispose()
  }
})

test('closing the log keeps uncertain installation entries and the recovery anchor', async () => {
  const { s, device } = await stopped(1)
  const closed = makeMLSPeer({
    hub: s.hub,
    localDID: 'bob',
    recoverySecret: new Uint8Array(32).fill(0xc7),
    options: { restartOf: device, isLogClosed: () => true },
  })
  const read = vi
    .spyOn(closed.mls, 'recoveryInstallState')
    .mockResolvedValue({ kind: 'absent', isCertain: false })
  try {
    await closed.peer.leaveLog({ read: false })
    expect(s.record()).toBeNull()
    expect((await s.anchorStore.load())?.pending).toMatchObject({ recovery: true })
    const intent = s.intent()
    expect([
      ...(intent?.owed ?? []),
      ...(intent?.inFlight ?? []),
      ...(intent?.awaitingBootstrap?.entries ?? []),
      ...(await closed.mls.getLedger()),
    ]).toEqual(expect.arrayContaining([owedEntry, flyingEntry]))
  } finally {
    read.mockRestore()
    await closed.peer.dispose()
  }
})
