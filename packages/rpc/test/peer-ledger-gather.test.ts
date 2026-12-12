import { controlRecoveryClock, drainUntil, FakeHub } from '@kumiai/rpc-testing'
import { equalBytes } from '@sozai/bytes'
import { fromUTF } from '@sozai/codec'
import { describe, expect, test, vi } from 'vitest'

import { PeerDisposedError } from '../src/errors.js'
import { decodeHandshakeFrame, encodeHandshakeFrame, HANDSHAKE_KIND } from '../src/handshake.js'
import type { RecoveryEvent } from '../src/peer.js'
import { decodeLedgerReply, encodeLedgerRequest } from '../src/recovery.js'
import { rendezvousTopic } from '../src/topic.js'
import { createFakeCrypto } from './fixtures/fake-crypto.js'
import { createMemoryGroupMLS, memoryEntryID } from './fixtures/memory-group-mls.js'
import { buildLedgerCommit, buildRemoveCommit, makeMLSPeer } from './fixtures/peer.js'

const flush = (ms = 40) => new Promise((r) => setTimeout(r, ms))

const recovery = { timeoutMs: 150, getDelayMs: () => 5, deadlineMs: 800 }
const members = ['alice', 'bob', 'carol']

function leakedBody(hub: FakeHub, token: string): boolean {
  const needle = fromUTF(token)
  return hub.published.some((m) => {
    const hay = m.payload
    for (let i = 0; i + needle.length <= hay.length; i++) {
      if (equalBytes(hay.subarray(i, i + needle.length), needle)) return true
    }
    return false
  })
}

type LedgerRepliesParams = {
  hub: FakeHub
  rs: Uint8Array
  requestID?: string
}

function ledgerReplies({ hub, rs, requestID }: LedgerRepliesParams): Array<Uint8Array> {
  const topic = rendezvousTopic(rs)
  return hub.published.flatMap((m) => {
    if (m.topicID !== topic) return []
    try {
      const frame = decodeHandshakeFrame(m.payload)
      if (frame.kind !== HANDSHAKE_KIND.ledgerReply) return []
      const reply = decodeLedgerReply(frame.payload)
      if (requestID != null && reply.requestID !== requestID) return []
      return [reply.sealed]
    } catch {
      return []
    }
  })
}

type AskForTheLedgerParams = {
  hub: FakeHub
  rs: Uint8Array
  senderDID: string
  requestID: string
  request: Uint8Array
}

async function askForTheLedger({
  hub,
  rs,
  senderDID,
  requestID,
  request,
}: AskForTheLedgerParams): Promise<void> {
  await hub.publish({
    senderDID,
    topicID: rendezvousTopic(rs),
    payload: encodeHandshakeFrame({
      kind: HANDSHAKE_KIND.ledgerRequest,
      payload: encodeLedgerRequest({ requestID, request }),
    }),
  })
}

describe('the ledger gather does not hand the group to the relay', { concurrent: false }, () => {
  test('a timed-out reply cannot bootstrap during a later recovery', async () => {
    const hub = new FakeHub()
    const rs = new Uint8Array(32).fill(0x65)
    const timing = { timeoutMs: 5000, getDelayMs: () => 0, deadlineMs: 10000 }
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret: rs,
      options: { epoch: 1, members, recovery: timing },
    })
    await bob.peer.commit({
      build: buildLedgerCommit({ member: bob, tokens: ['role:carol=admin'] }),
    })
    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret: rs,
      options: { epoch: 1, members, recovery: timing },
    })
    let releaseOpen: () => void = () => {}
    const openGate = new Promise<void>((resolve) => {
      releaseOpen = resolve
    })
    const open = alice.mls.openSealedLedger.bind(alice.mls)
    let opens = 0
    let staleOpenReturned = false
    vi.spyOn(alice.mls, 'openSealedLedger').mockImplementation(async (...args) => {
      if (++opens > 1) return null
      await openGate
      const tokens = await open(...args)
      staleOpenReturned = true
      return tokens
    })
    const bootstrap = vi.spyOn(alice.mls, 'bootstrapLedger')
    controlRecoveryClock(60)
    const first = alice.peer.recover()
    await drainUntil({ done: () => opens === 1, description: 'first ledger open' })
    expect(opens).toBe(1)
    let firstSettled = false
    const markFirst = () => {
      firstSettled = true
    }
    void first.then(markFirst, markFirst)
    await drainUntil({
      done: async () => {
        await vi.advanceTimersByTimeAsync(1000)
        return firstSettled
      },
      description: 'first recovery settlement',
    })
    expect(await first).toEqual({ advanced: false, reenact: [] })
    const second = alice.peer.recover()
    await drainUntil({ done: () => opens > 1, description: 'retry ledger open' })
    expect(opens).toBeGreaterThan(1)
    releaseOpen()
    await drainUntil({ done: () => staleOpenReturned, description: 'stale ledger open return' })
    expect(staleOpenReturned).toBe(true)
    expect(bootstrap).toHaveBeenCalledTimes(0)
    let secondSettled = false
    const markSecond = () => {
      secondSettled = true
    }
    void second.then(markSecond, markSecond)
    await drainUntil({
      done: async () => {
        await vi.advanceTimersByTimeAsync(1000)
        return secondSettled
      },
      description: 'second recovery settlement',
    })
    await second
    expect(bootstrap).toHaveBeenCalledTimes(0)

    await alice.peer.dispose()
    await bob.peer.dispose()
  })

  test('a gather keeps the lane while bootstrapLedger is in flight', async () => {
    const hub = new FakeHub()
    const rs = new Uint8Array(32).fill(0x66)
    const timing = { timeoutMs: 80, getDelayMs: () => 0, deadlineMs: 250 }
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret: rs,
      options: { epoch: 1, members, recovery: timing },
    })
    await bob.peer.commit({
      build: buildLedgerCommit({ member: bob, tokens: ['role:carol=admin'] }),
    })
    const owed = 'circle:x=Alice'
    const aliceCrypto = createFakeCrypto({ epoch: 1, localDID: 'alice' })
    const aliceMLS = createMemoryGroupMLS({
      recoverySecret: rs,
      epoch: 1,
      localDID: 'alice',
      members,
      onAdvance: (epoch) => aliceCrypto.setEpoch(epoch),
    })
    aliceMLS.adopt(aliceMLS.buildCommit([owed]))
    const events: Array<RecoveryEvent> = []
    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret: rs,
      options: {
        mls: aliceMLS,
        crypto: aliceCrypto,
        members,
        recovery: timing,
        onRecovery: (event) => {
          events.push(event)
        },
      },
    })
    let releaseBootstrap: () => void = () => {}
    const bootstrapGate = new Promise<void>((resolve) => {
      releaseBootstrap = resolve
    })
    const bootstrap = alice.mls.bootstrapLedger.bind(alice.mls)
    vi.spyOn(alice.mls, 'bootstrapLedger').mockImplementation(async (tokens) => {
      await bootstrapGate
      await bootstrap(tokens)
    })
    controlRecoveryClock(60)
    let firstSettled = false
    const first = alice.peer.recover().finally(() => {
      firstSettled = true
    })
    await drainUntil({
      done: () => vi.mocked(alice.mls.bootstrapLedger).mock.calls.length > 0,
      description: 'ledger bootstrap call',
    })
    await vi.advanceTimersByTimeAsync(300)
    expect(firstSettled).toBe(false)
    const second = alice.peer.recover()
    releaseBootstrap()
    const [firstResult, secondResult] = await Promise.all([first, second])
    expect(firstResult).toEqual({ advanced: true, reenact: [owed] })
    expect(secondResult).toEqual({ advanced: true, reenact: [] })

    expect(events.map((event) => event.phase)).toEqual(['started', 'succeeded'])
    expect(await alice.mls.isLedgerComplete()).toBe(true)
    expect((await alice.peer.replay()).reenact).toBeUndefined()
    await alice.peer.dispose()
    await bob.peer.dispose()
  })

  test('dispose waits for an in-flight ledger bootstrap and its notices', async () => {
    const hub = new FakeHub()
    const rs = new Uint8Array(32).fill(0x6a)
    const timing = { timeoutMs: 5000, getDelayMs: () => 0, deadlineMs: 10000 }
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret: rs,
      options: { epoch: 1, members, recovery: timing },
    })
    await bob.peer.commit({
      build: buildLedgerCommit({ member: bob, tokens: ['role:carol=admin'] }),
    })
    const events: Array<RecoveryEvent> = []
    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret: rs,
      options: {
        epoch: 1,
        members,
        recovery: timing,
        onRecovery: (event) => {
          events.push(event)
        },
      },
    })
    let releasePersist: () => void = () => {}
    const persistGate = new Promise<void>((resolve) => {
      releasePersist = resolve
    })
    const bootstrap = alice.mls.bootstrapLedger.bind(alice.mls)
    vi.spyOn(alice.mls, 'bootstrapLedger').mockImplementation(async (tokens) => {
      await persistGate
      await bootstrap(tokens)
    })
    const attempt = alice.peer.recover().catch((error: unknown) => error)
    await vi.waitFor(() => expect(alice.mls.bootstrapLedger).toHaveBeenCalled(), {
      timeout: 10_000,
      interval: 10,
    })
    let disposed = false
    const disposal = alice.peer.dispose().then(() => {
      disposed = true
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(disposed).toBe(false)
    releasePersist()
    await disposal
    const atDispose = [...events]
    expect(await attempt).toBeInstanceOf(PeerDisposedError)
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(events).toEqual(atDispose)
    await bob.peer.dispose()
  })

  test('dispose during ledger request creation settles recovery without a gather timer', async () => {
    const hub = new FakeHub()
    const rs = new Uint8Array(32).fill(0x67)
    const timing = { timeoutMs: 5000, getDelayMs: () => 0, deadlineMs: 10000 }
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret: rs,
      options: { epoch: 1, members, recovery: timing },
    })
    await bob.peer.commit({
      build: buildLedgerCommit({ member: bob, tokens: ['role:carol=admin'] }),
    })
    const events: Array<RecoveryEvent> = []
    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret: rs,
      options: {
        epoch: 1,
        members,
        recovery: timing,
        onRecovery: (event) => {
          events.push(event)
        },
      },
    })
    let releaseRequest: () => void = () => {}
    const requestGate = new Promise<void>((resolve) => {
      releaseRequest = resolve
    })
    const createRequest = alice.mls.createRecoveryRequest.bind(alice.mls)
    let requests = 0
    vi.spyOn(alice.mls, 'createRecoveryRequest').mockImplementation(async (requestID) => {
      if (++requests === 2) await requestGate
      return createRequest(requestID)
    })
    const setTimer = vi.spyOn(globalThis, 'setTimeout')
    const attempt = alice.peer.recover().then(
      () => 'resolved',
      (error: unknown) => error,
    )
    await vi.waitFor(() => expect(requests).toBe(2), { timeout: 10_000, interval: 10 })
    const gatherTimersBeforeDispose = setTimer.mock.calls.filter(
      (call) => (call[1] ?? 0) > 8000 && (call[1] ?? 0) <= 10000,
    ).length
    const disposal = alice.peer.dispose()
    releaseRequest()
    await disposal
    let promptTimer: ReturnType<typeof setTimeout> | undefined
    const outcome = await Promise.race([
      attempt,
      new Promise((resolve) => {
        promptTimer = setTimeout(() => resolve('still gathering'), 200)
      }),
    ])
    clearTimeout(promptTimer)
    expect(outcome).toBeInstanceOf(PeerDisposedError)
    await alice.peer.drained()
    expect(events.map((event) => event.phase)).toEqual(['started'])
    expect(
      setTimer.mock.calls.filter((call) => (call[1] ?? 0) > 8000 && (call[1] ?? 0) <= 10000),
    ).toHaveLength(gatherTimersBeforeDispose)
    setTimer.mockRestore()
    await bob.peer.dispose()
  })

  test('a completed ledger gather releases its dispose finish', async () => {
    const hub = new FakeHub()
    const rs = new Uint8Array(32).fill(0x68)
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret: rs,
      options: { epoch: 1, members, recovery },
    })
    await bob.peer.commit({
      build: buildLedgerCommit({ member: bob, tokens: ['role:carol=admin'] }),
    })
    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret: rs,
      options: { epoch: 1, members, recovery },
    })
    const add = Set.prototype.add
    let gatherFinishes: Set<unknown> | undefined
    Set.prototype.add = function <TValue>(this: Set<TValue>, value: TValue): Set<TValue> {
      if (typeof value === 'function' && value.name === 'finishOnDispose') {
        gatherFinishes = this
      }
      return add.call(this, value)
    }
    try {
      expect((await alice.peer.recover()).advanced).toBe(true)
    } finally {
      Set.prototype.add = add
    }
    expect(gatherFinishes).toBeDefined()
    await alice.peer.dispose()
    expect(gatherFinishes?.size).toBe(0)
    await bob.peer.dispose()
  })

  test('the hub carries a gathered ledger, and never sees a body', async () => {
    const hub = new FakeHub()
    const rs = new Uint8Array(32).fill(0x61)

    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret: rs,
      options: { epoch: 1, members, recovery },
    })
    const role = 'role:carol=admin'
    await bob.peer.commit({ build: buildLedgerCommit({ member: bob, tokens: [role] }) })

    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret: rs,
      options: { epoch: 1, members, recovery },
    })

    const result = await alice.peer.recover()
    expect(result.advanced).toBe(true)
    expect(await alice.mls.isLedgerComplete()).toBe(true)
    expect(alice.mls.ledgerIDs()).toEqual([memoryEntryID(role)])
    expect(alice.mls.fold().get('role:carol')).toBe('admin')

    expect(ledgerReplies({ hub, rs })).toHaveLength(1)
    expect(leakedBody(hub, role)).toBe(false)

    await alice.peer.dispose()
    await bob.peer.dispose()
  })

  test('a stranger who mints a request gets nothing, and a member still does', async () => {
    const hub = new FakeHub()
    const rs = new Uint8Array(32).fill(0x62)

    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret: rs,
      options: { epoch: 1, members, recovery },
    })
    const carol = makeMLSPeer({
      hub,
      localDID: 'carol',
      recoverySecret: rs,
      options: { epoch: 1, members, recovery },
    })
    await carol.peer.replay()
    await bob.peer.commit({
      build: buildLedgerCommit({ member: bob, tokens: ['role:carol=admin'] }),
    })

    await askForTheLedger({
      hub,
      rs,
      senderDID: 'mallory',
      requestID: 'anon-1',
      request: new Uint8Array(),
    })
    await flush(120)
    expect(ledgerReplies({ hub, rs, requestID: 'anon-1' })).toHaveLength(0)

    const mallory = createMemoryGroupMLS({ recoverySecret: rs, localDID: 'mallory' })
    await askForTheLedger({
      hub,
      rs,
      senderDID: 'mallory',
      requestID: 'anon-2',
      request: await mallory.createRecoveryRequest({ purpose: 'ledger', requestID: 'anon-2' }),
    })
    await flush(120)
    expect(ledgerReplies({ hub, rs, requestID: 'anon-2' })).toHaveLength(0)

    const aliceMLS = createMemoryGroupMLS({ recoverySecret: rs, localDID: 'alice' })
    await askForTheLedger({
      hub,
      rs,
      senderDID: 'alice',
      requestID: 'member-1',
      request: await aliceMLS.createRecoveryRequest({ purpose: 'ledger', requestID: 'member-1' }),
    })
    await vi.waitFor(
      () => expect(ledgerReplies({ hub, rs, requestID: 'member-1' })).toHaveLength(2),
      {
        timeout: 10_000,
        interval: 10,
      },
    )

    await bob.peer.dispose()
    await carol.peer.dispose()
  })

  test('a removed member gets nothing from a responder that has applied the removal', async () => {
    const hub = new FakeHub()
    const rs = new Uint8Array(32).fill(0x63)

    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret: rs,
      options: { epoch: 1, members, recovery },
    })
    await bob.peer.commit({
      build: buildLedgerCommit({ member: bob, tokens: ['role:carol=admin'] }),
    })

    const carol = createMemoryGroupMLS({ recoverySecret: rs, localDID: 'carol' })
    await askForTheLedger({
      hub,
      rs,
      senderDID: 'carol',
      requestID: 'carol-1',
      request: await carol.createRecoveryRequest({ purpose: 'ledger', requestID: 'carol-1' }),
    })
    await vi.waitFor(
      () => expect(ledgerReplies({ hub, rs, requestID: 'carol-1' })).toHaveLength(1),
      {
        timeout: 10_000,
        interval: 10,
      },
    )

    await bob.peer.commit({ build: buildRemoveCommit({ member: bob, victimDID: 'carol' }) })
    expect(bob.mls.leaves()).not.toContain('carol')

    await askForTheLedger({
      hub,
      rs,
      senderDID: 'carol',
      requestID: 'carol-2',
      request: await carol.createRecoveryRequest({ purpose: 'ledger', requestID: 'carol-2' }),
    })
    await flush(120)
    expect(ledgerReplies({ hub, rs, requestID: 'carol-2' })).toHaveLength(0)

    await bob.peer.dispose()
  })

  test('a requester at an older epoch than the responder still bootstraps', async () => {
    const hub = new FakeHub()
    const rs = new Uint8Array(32).fill(0x64)
    const pair = ['alice', 'bob']

    let serving = false
    let bobEpochAtReply = -1
    const bobCrypto = createFakeCrypto({ epoch: 1, localDID: 'bob' })
    const bobMLS = createMemoryGroupMLS({
      recoverySecret: rs,
      epoch: 1,
      localDID: 'bob',
      members: pair,
      serveLedger: (ledger) => {
        bobEpochAtReply = bobMLS.epoch()
        return serving ? ledger : []
      },
      onAdvance: (e) => bobCrypto.setEpoch(e),
    })
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret: rs,
      options: { mls: bobMLS, crypto: bobCrypto, recovery },
    })
    const role = 'role:carol=admin'
    await bob.peer.commit({ build: buildLedgerCommit({ member: bob, tokens: [role] }) })

    const aliceCrypto = createFakeCrypto({ epoch: 1, localDID: 'alice' })
    const aliceMLS = createMemoryGroupMLS({
      recoverySecret: rs,
      epoch: 1,
      localDID: 'alice',
      members: pair,
      onAdvance: (e) => aliceCrypto.setEpoch(e),
    })
    const stranded = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret: rs,
      options: {
        mls: aliceMLS,
        crypto: aliceCrypto,
        recovery,
      },
    })

    expect(await stranded.peer.recover()).toEqual({ advanced: false, reenact: [] })
    expect(await aliceMLS.isLedgerComplete()).toBe(false)
    const strandedAt = aliceMLS.epoch()
    await stranded.peer.dispose()

    serving = true
    await bob.peer.commit({ build: buildLedgerCommit({ member: bob, tokens: [] }) })
    await bob.peer.commit({ build: buildLedgerCommit({ member: bob, tokens: [] }) })
    expect(bobMLS.epoch()).toBeGreaterThan(strandedAt)

    let aliceEpochAtBootstrap = -1
    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret: rs,
      options: {
        mls: {
          ...aliceMLS,
          bootstrapLedger: async (tokens) => {
            aliceEpochAtBootstrap = aliceMLS.epoch()
            await aliceMLS.bootstrapLedger(tokens)
          },
        },
        crypto: aliceCrypto,
        recovery,
      },
    })
    await vi.waitFor(async () => expect(await aliceMLS.isLedgerComplete()).toBe(true), {
      timeout: 10_000,
      interval: 10,
    })

    expect(aliceEpochAtBootstrap).toBe(strandedAt)
    expect(bobEpochAtReply).toBeGreaterThan(aliceEpochAtBootstrap)
    expect(await aliceMLS.isLedgerComplete()).toBe(true)
    expect(aliceMLS.fold().get('role:carol')).toBe('admin')
    expect(leakedBody(hub, role)).toBe(false)

    await alice.peer.dispose()
    await bob.peer.dispose()
  })

  test('a responder that withholds an entry is rejected, and the next honest reply is folded', async () => {
    const hub = new FakeHub()
    const rs = new Uint8Array(32).fill(0x65)

    const bobCrypto = createFakeCrypto({ epoch: 1, localDID: 'bob' })
    const bobMLS = createMemoryGroupMLS({
      recoverySecret: rs,
      epoch: 1,
      localDID: 'bob',
      members,
      serveLedger: (ledger) => ledger.slice(0, ledger.length - 1),
      onAdvance: (e) => bobCrypto.setEpoch(e),
    })
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret: rs,
      options: {
        mls: bobMLS,
        crypto: bobCrypto,
        recovery: { ...recovery, getDelayMs: () => 5 },
      },
    })
    const carol = makeMLSPeer({
      hub,
      localDID: 'carol',
      recoverySecret: rs,
      options: {
        epoch: 1,
        members,
        recovery: { ...recovery, getDelayMs: () => 60 },
      },
    })
    await carol.peer.replay()

    const entries = ['role:carol=admin', 'role:dave=member', 'role:carol=member']
    await bob.peer.commit({ build: buildLedgerCommit({ member: bob, tokens: entries }) })

    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret: rs,
      options: { epoch: 1, members, recovery },
    })
    controlRecoveryClock(60)
    const attempt = alice.peer.recover()
    await drainUntil({
      done: () => ledgerReplies({ hub, rs }).length === 2,
      description: 'two ledger replies',
    })
    const result = await attempt

    expect(ledgerReplies({ hub, rs })).toHaveLength(2)
    expect(result.advanced).toBe(true)
    expect(await alice.mls.isLedgerComplete()).toBe(true)
    expect(alice.mls.ledgerIDs()).toEqual(entries.map(memoryEntryID))
    expect(alice.mls.fold().get('role:carol')).toBe('member')

    await alice.peer.dispose()
    await bob.peer.dispose()
    await carol.peer.dispose()
  })
})
