import { encodeEventFrame } from '@kumiai/broadcast'
import type { HubPublishParams } from '@kumiai/hub-tunnel'
import { controlRecoveryClock, createMemoryRecoveryJournal, drainUntil } from '@kumiai/rpc-testing'
import { defineErrors } from '@sozai/error'
import { beforeEach, describe, expect, onTestFinished, test, vi } from 'vitest'

import { encodeAppAAD } from '../src/app-aad.js'
import type { PendingAppFrame } from '../src/crypto.js'
import type { RecoveryEvent } from '../src/peer.js'
import { decodeOwedIntent, encodeOwedIntent } from '../src/recovery-record.js'
import { APP_TOPIC_LABEL, commitTopic, protocolTopic } from '../src/topic.js'
import { createMemoryAnchorStore } from './fixtures/anchor.js'
import { createAnchoredApplyFixture } from './fixtures/anchored-apply.js'
import { createMemoryAppCursorStore } from './fixtures/app-cursor.js'
import { publishCommit } from './fixtures/commits.js'
import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import { createFakeCrypto, fakeEpochSecret } from './fixtures/fake-crypto.js'
import { createMemoryCommitJournal } from './fixtures/journal.js'
import { createMemoryGroupMLS } from './fixtures/memory-group-mls.js'
import { createMemoryAppOutbox } from './fixtures/outbox.js'
import {
  buildLedgerCommit,
  buildRemoveCommit,
  type MakeMLSPeerOptions,
  makeMLSPeer,
  type TestPeer,
} from './fixtures/peer.js'

const StorageErrors = defineErrors('ST', { CONNECTION_DOWN: 'unavailable' })
const recoverySecret = new Uint8Array(32).fill(0x5d)
const members = ['alice', 'bob', 'carol']
const READS = /^(get|getIntent|getCommitCursor|list|load|abandoned)$/

type Faults = {
  wrap<Port extends object>(port: Port): Port
  failAt(position: number, times?: number): void
  failAll(): void
  recover(): void
  failures(): number
}

function createReadFaults(): Faults {
  let position = 0
  let repeats = 0
  let failing: string | undefined
  let always = false
  let failures = 0
  let ports = 0
  const fails = (read: string): boolean => {
    if (!always) {
      if (position > 0 && --position === 0) failing = read
      if (repeats === 0 || failing !== read) return false
      repeats--
    }
    failures++
    return true
  }
  return {
    wrap: (port) => {
      const portID = ++ports
      return new Proxy(port, {
        get: (target, key, receiver) => {
          const value: unknown = Reflect.get(target, key, receiver)
          if (typeof value !== 'function' || !READS.test(String(key))) return value
          return async (...args: Array<unknown>) => {
            if (fails(`${portID}.${String(key)}`)) throw StorageErrors.create('CONNECTION_DOWN')
            return await Reflect.apply(value, target, args)
          }
        },
      })
    },
    failAt: (at, times = 1) => {
      position = at
      repeats = times
      failing = undefined
      failures = 0
    },
    failAll: () => {
      always = true
      failures = 0
    },
    recover: () => {
      always = false
      position = 0
      repeats = 0
    },
    failures: () => failures,
  }
}

type World = {
  hub: DurableFakeHub
  alice: TestPeer
  bob: TestPeer
  faults: Faults
  seen: Array<unknown>
}

async function setup(
  options: MakeMLSPeerOptions = {},
  hub: DurableFakeHub = new DurableFakeHub(),
): Promise<World> {
  const faults = createReadFaults()
  const seen: Array<unknown> = []
  const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret, options: { members } })
  const bob = makeMLSPeer({
    hub,
    localDID: 'bob',
    recoverySecret,
    options: {
      members,
      anchorStore: faults.wrap(createMemoryAnchorStore()),
      journal: faults.wrap(createMemoryCommitJournal()),
      recoveryJournal: faults.wrap(createMemoryRecoveryJournal()),
      appOutbox: faults.wrap(createMemoryAppOutbox()),
      appCursorStore: faults.wrap(createMemoryAppCursorStore()),
      handlers: { 'chat/posted': (ctx: { data: unknown }) => void seen.push(ctx.data) },
      ...options,
    },
  })
  onTestFinished(async () => {
    await Promise.all([alice.peer.dispose(), bob.peer.dispose()])
  })
  await Promise.all([alice.peer.replay(), bob.peer.replay()])
  return { hub, alice, bob, faults, seen }
}

const isAppMessage =
  (epoch: number) =>
  ({ topicID }: { topicID: string }) =>
    topicID ===
    protocolTopic({
      secret: fakeEpochSecret({ epoch, label: APP_TOPIC_LABEL }),
      epoch,
      protocol: 'chat',
    })

const removeCarol = (alice: TestPeer) =>
  alice.peer.commit({ build: buildRemoveCommit({ member: alice, victimDID: 'carol' }) })

async function advanceUntil(done: () => boolean | Promise<boolean>, description: string) {
  await drainUntil({
    description,
    done: async () => {
      if (await done()) return true
      await vi.advanceTimersByTimeAsync(1000)
      return false
    },
  })
}

describe('storage reads that fail', () => {
  beforeEach(() => {
    controlRecoveryClock()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    onTestFinished(() => {
      vi.restoreAllMocks()
    })
  })

  test.each([1, 2])(
    'a delivered commit is applied when any read fails %i times, without another delivery',
    async (times) => {
      let position = 0
      let reached = true
      while (reached) {
        position++
        const { alice, bob, faults, seen } = await setup()
        faults.failAt(position, times)
        await removeCarol(alice)
        await advanceUntil(() => bob.mls.epoch() === 2, `the commit at read ${position}`)
        await advanceUntil(() => bob.peer.anchorEpoch() === 2, `the anchor at read ${position}`)
        reached = faults.failures() > 0
        faults.recover()

        await bob.peer.commit({ build: buildLedgerCommit({ member: bob, tokens: [] }) })
        expect(bob.mls.epoch(), `epoch at read ${position}`).toBe(3)
        await advanceUntil(() => alice.mls.epoch() === 3, `the answer at read ${position}`)
        expect(bob.anchorStore.stored()?.epoch, `stored anchor at read ${position}`).toBe(2)
        await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'after' } })
        await advanceUntil(() => seen.length > 0, `the message at read ${position}`)
        expect(seen).toEqual([{ text: 'after' }])
        await Promise.all([alice.peer.dispose(), bob.peer.dispose()])
      }
      expect(position).toBeGreaterThan(3)
    },
    60_000,
  )

  test('failing journal reads are retried with a growing wait, reported, and stop at disposal', async () => {
    const { alice, bob, faults } = await setup()
    const report = vi.mocked(console.error)
    faults.failAll()
    await removeCarol(alice)
    await drainUntil({ done: () => faults.failures() > 0, description: 'the failed read' })
    const attempts: Array<number> = []
    let last = faults.failures()
    for (let second = 1; second <= 31; second++) {
      await vi.advanceTimersByTimeAsync(1000)
      if (faults.failures() > last) attempts.push(second)
      last = faults.failures()
    }
    expect(attempts).toEqual([1, 3, 7, 15, 31])
    expect(report.mock.calls.length).toBeGreaterThanOrEqual(attempts.length)
    expect(String(report.mock.calls.at(-1)?.[0])).toContain('commit log')
    expect(bob.mls.epoch()).toBe(1)

    await Promise.all([alice.peer.dispose(), bob.peer.dispose()])
    await vi.advanceTimersByTimeAsync(300_000)
    expect(faults.failures()).toBe(last)
    expect(vi.getTimerCount()).toBe(0)
  })

  test.each([
    { times: 1, epoch: 1 },
    { times: 2, epoch: 1 },
    { times: 1, epoch: 2 },
    { times: 2, epoch: 2 },
  ])(
    'a peer starts and catches up when any read of its start fails $times times, at epoch $epoch',
    async ({ times, epoch }) => {
      let position = 0
      let reached = true
      while (reached) {
        position++
        const { alice, bob, faults, seen, hub } = await setup()
        await bob.peer.dispose()
        hub.detach('bob')
        if (epoch === 2) await removeCarol(alice)
        await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'missed' } })
        await advanceUntil(() => hub.published.some(isAppMessage(epoch)), 'the missed message')
        hub.reattach('bob')
        faults.failAt(position, times)
        const restarted = makeMLSPeer({
          hub,
          localDID: 'bob',
          recoverySecret,
          options: {
            restartOf: bob,
            members,
            handlers: { 'chat/posted': (ctx: { data: unknown }) => void seen.push(ctx.data) },
          },
        })
        await advanceUntil(() => restarted.mls.epoch() === epoch, `the commit at read ${position}`)
        await advanceUntil(() => seen.length > 0, `the message at read ${position}`)
        expect(seen).toEqual([{ text: 'missed' }])
        expect(restarted.peer.anchorEpoch()).toBe(epoch)
        reached = faults.failures() > 0
        faults.recover()
        await restarted.peer.replay()
        await Promise.all([alice.peer.dispose(), restarted.peer.dispose()])
      }
      expect(position).toBeGreaterThan(5)
    },
    60_000,
  )

  test('a start whose reads keep failing refuses calls, reports, and ends at disposal', async () => {
    const hub = new DurableFakeHub()
    const faults = createReadFaults()
    faults.failAll()
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: { members, recoveryJournal: faults.wrap(createMemoryRecoveryJournal()) },
    })
    await expect(bob.peer.replay()).rejects.toMatchObject({ category: 'unavailable' })
    await advanceUntil(() => faults.failures() >= 4, 'more attempts')
    await expect(bob.peer.replay()).rejects.toMatchObject({ category: 'unavailable' })
    expect(String(vi.mocked(console.error).mock.calls.at(-1)?.[0])).toContain('start')
    const last = faults.failures()
    await bob.peer.dispose()
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(300_000)
    expect(faults.failures()).toBe(last)
  })

  test('a start whose anchor read fails once works on the next attempt', async () => {
    const crypto = createFakeCrypto({ epoch: 1, localDID: 'bob' })
    const mls = createMemoryGroupMLS({
      epoch: 1,
      localDID: 'bob',
      recoverySecret,
      members,
      onAdvance: (epoch) => crypto.setEpoch(epoch),
    })
    vi.spyOn(mls, 'hubAnchor').mockRejectedValueOnce(StorageErrors.create('CONNECTION_DOWN'))
    const bob = makeMLSPeer({
      hub: new DurableFakeHub(),
      localDID: 'bob',
      recoverySecret,
      options: { crypto, mls },
    })
    onTestFinished(() => bob.peer.dispose())
    await expect(bob.peer.replay()).rejects.toMatchObject({ category: 'unavailable' })
    await vi.advanceTimersByTimeAsync(1000)
    await bob.peer.replay()
  })

  test('a start that fails with a plain error is not tried again', async () => {
    const journal = createMemoryRecoveryJournal()
    const read = vi.spyOn(journal, 'getIntent').mockRejectedValue(new Error('broken adapter'))
    const bob = makeMLSPeer({
      hub: new DurableFakeHub(),
      localDID: 'bob',
      recoverySecret,
      options: { members, recoveryJournal: journal },
    })
    onTestFinished(() => bob.peer.dispose())
    await expect(bob.peer.replay()).rejects.toThrow('broken adapter')
    await vi.advanceTimersByTimeAsync(300_000)
    expect(read).toHaveBeenCalledTimes(1)
  })

  test('the start of an anchored peer is not tried again', async () => {
    vi.useRealTimers()
    const f = await createAnchoredApplyFixture()
    await f.member.peer.dispose()
    const read = vi
      .spyOn(f.member.recoveryJournal, 'getIntent')
      .mockRejectedValueOnce(StorageErrors.create('CONNECTION_DOWN'))
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const restarted = f.restart()
    await expect(restarted.peer.replay()).rejects.toMatchObject({ category: 'unavailable' })
    await vi.advanceTimersByTimeAsync(300_000)
    expect(read).toHaveBeenCalledTimes(1)
  })

  test.each([1, 2])(
    'an own commit found by a later pass moves the live lane when any read fails %i times',
    async (times) => {
      let position = 0
      let reached = true
      while (reached) {
        position++
        const live: Array<unknown> = []
        const hub = new DurableFakeHub()
        const { alice, bob, faults } = await setup(
          { handlers: { 'chat/changed': (ctx: { data: unknown }) => void live.push(ctx.data) } },
          hub,
        )
        const publish = hub.publish.bind(hub)
        vi.spyOn(hub, 'publish').mockImplementation(async (params: HubPublishParams) => {
          const result = await publish(params)
          if (params.senderDID !== 'bob' || params.publishID == null) return result
          vi.mocked(hub.publish).mockImplementation(publish)
          throw new Error('reply lost')
        })
        await expect(
          bob.peer.commit({ build: buildRemoveCommit({ member: bob, victimDID: 'carol' }) }),
        ).rejects.toThrow('reply lost')
        await advanceUntil(() => alice.mls.epoch() === 2, `the peer at read ${position}`)
        expect(bob.mls.epoch()).toBe(1)
        faults.failAt(position, times)
        await hub.publish({
          senderDID: 'alice',
          topicID: commitTopic(recoverySecret),
          retain: 'log',
          payload: new Uint8Array([0xff]),
        })
        await advanceUntil(() => bob.mls.epoch() === 2, `the own commit at read ${position}`)
        await vi.advanceTimersByTimeAsync(120_000)
        reached = faults.failures() > 0
        faults.recover()
        await alice.peer.protocol('chat').dispatch('chat/changed', { data: { text: 'live' } })
        await advanceUntil(() => live.length > 0, `the live event at read ${position}`)
        expect(live).toEqual([{ text: 'live' }])
        await Promise.all([alice.peer.dispose(), bob.peer.dispose()])
      }
      expect(position).toBeGreaterThan(3)
    },
    60_000,
  )

  test('a stalled topic resumes when the anchor moves and its save fails', async () => {
    const hub = new DurableFakeHub()
    const rows = new Map<string, PendingAppFrame>()
    const stalled = vi.fn()
    const resumed = vi.fn()
    let failLoad = false
    const anchorStore = createMemoryAnchorStore()
    const { alice, bob } = await setup(
      {
        crypto: createFakeCrypto({
          epoch: 1,
          localDID: 'bob',
          pending: {
            persistOpened: async (_state, record) => void rows.set(record.frame.id, record),
            list: async () => [...rows.values()],
            complete: async (id) => void rows.delete(id),
          },
        }),
        anchorStore: {
          ...anchorStore,
          load: async () => {
            const slot = await anchorStore.load()
            if (failLoad && slot?.pending != null) {
              failLoad = false
              throw StorageErrors.create('CONNECTION_DOWN')
            }
            return slot
          },
        },
        onAppDeliveryStalled: stalled,
        onAppDeliveryResumed: resumed,
      },
      hub,
    )
    const topicID = protocolTopic({
      secret: fakeEpochSecret({ epoch: 1, label: APP_TOPIC_LABEL }),
      epoch: 1,
      protocol: 'chat',
    })
    const ahead = createFakeCrypto({ epoch: 65_535, localDID: 'mallory' })
    await hub.publish({
      senderDID: 'mallory',
      topicID,
      retain: 'log',
      payload: await ahead.wrap({
        bytes: encodeEventFrame({ prc: 'chat/posted', data: { text: 'ahead' } }),
        aad: encodeAppAAD({ topicID, intent: 'log' }),
      }),
    })
    await advanceUntil(() => stalled.mock.calls.length > 0, 'the stall')
    expect(resumed).not.toHaveBeenCalled()
    failLoad = true
    await removeCarol(alice)
    await advanceUntil(() => bob.peer.anchorEpoch() === 2, 'the anchor')
    await vi.advanceTimersByTimeAsync(120_000)
    expect(failLoad).toBe(false)
    expect(resumed.mock.calls).toEqual([[expect.objectContaining({ topicID })]])
  })

  test('a ledger retry whose first read fails still finishes the bootstrap once', async () => {
    const faults = createReadFaults()
    const recoveryJournal = createMemoryRecoveryJournal()
    await recoveryJournal.putIntent(
      encodeOwedIntent({
        owed: [],
        awaitingBootstrap: {
          publishID: 'rejoin-commit',
          attemptID: 'rejoin',
          trigger: 'automatic',
          entries: ['role:carol=admin'],
        },
      }),
    )
    const events: Array<RecoveryEvent> = []
    const bob = makeMLSPeer({
      hub: new DurableFakeHub(),
      localDID: 'bob',
      recoverySecret,
      options: {
        members,
        recoveryJournal,
        journal: faults.wrap(createMemoryCommitJournal()),
        onRecovery: (event) => void events.push(event),
      },
    })
    onTestFinished(() => bob.peer.dispose())
    const incomplete = vi.spyOn(bob.mls, 'isLedgerComplete').mockResolvedValue(false)
    let started = false
    void bob.peer
      .protocol('chat')
      .dispatch('chat/changed', { data: { text: 'started' } })
      .then(() => {
        started = true
      })
    await advanceUntil(() => started, 'the start with an incomplete ledger')
    expect(events).toEqual([])
    incomplete.mockResolvedValue(true)
    faults.failAt(1)
    await advanceUntil(() => faults.failures() === 1, 'the failed read')
    await vi.advanceTimersByTimeAsync(120_000)
    expect(events).toEqual([
      expect.objectContaining({ phase: 'bootstrapped', attemptID: 'rejoin' }),
    ])
    const intent = await recoveryJournal.getIntent()
    expect(intent && decodeOwedIntent(intent)).toEqual({
      owed: ['role:carol=admin'],
      awaitingBootstrap: null,
    })
    await vi.advanceTimersByTimeAsync(120_000)
    expect(events).toHaveLength(1)
  })

  test('an unread cursor keeps its retry when a call of the host fails on it too', async () => {
    const { alice, bob, faults, seen, hub } = await setup()
    await bob.peer.dispose()
    hub.detach('bob')
    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'missed' } })
    await advanceUntil(() => hub.published.some(isAppMessage(1)), 'the message')
    hub.reattach('bob')
    const store = createMemoryAppCursorStore()
    const load = vi.spyOn(store, 'load').mockRejectedValue(StorageErrors.create('CONNECTION_DOWN'))
    const restarted = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: {
        restartOf: bob,
        members,
        appCursorStore: store,
        handlers: { 'chat/posted': (ctx: { data: unknown }) => void seen.push(ctx.data) },
      },
    })
    onTestFinished(() => restarted.peer.dispose())
    await drainUntil({ done: () => load.mock.calls.length > 0, description: 'the failed load' })
    const reads = load.mock.calls.length
    await expect(
      restarted.peer.commit({ build: buildLedgerCommit({ member: restarted, tokens: [] }) }),
    ).rejects.toMatchObject({ category: 'unavailable' })
    expect(load.mock.calls.length).toBeGreaterThan(reads)
    load.mockRestore()
    await advanceUntil(() => seen.length > 0, 'the missed message')
    expect(seen).toEqual([{ text: 'missed' }])
    expect(faults.failures()).toBe(0)
  })

  test('a ledger retry whose first read fails leads to another pass', async () => {
    const hub = new DurableFakeHub()
    await publishCommit({ hub, senderDID: 'alice', recoverySecret, epoch: 1, removes: ['carol'] })
    const faults = createReadFaults()
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: { members, journal: faults.wrap(createMemoryCommitJournal()) },
    })
    onTestFinished(() => bob.peer.dispose())
    const complete = bob.mls.isLedgerComplete.bind(bob.mls)
    const incomplete = vi.spyOn(bob.mls, 'isLedgerComplete').mockResolvedValue(false)
    let started = false
    void bob.peer
      .protocol('chat')
      .dispatch('chat/changed', { data: { text: 'started' } })
      .then(() => {
        started = true
      })
    await advanceUntil(() => started, 'the start with an incomplete ledger')
    expect(bob.mls.epoch()).toBe(1)
    incomplete.mockImplementation(complete)
    faults.failAt(1)
    await advanceUntil(() => faults.failures() === 1, 'the failed read')
    await advanceUntil(() => bob.mls.epoch() === 2, 'the earlier commit')
    expect(bob.peer.anchorEpoch()).toBe(2)
  })
})
