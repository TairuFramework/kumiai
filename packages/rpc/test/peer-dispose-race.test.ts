import { BroadcastClient } from '@kumiai/broadcast'
import { AuthorizationDeniedError, type StoredMessage } from '@kumiai/hub-protocol'
import type { HubReceiveSubscription, LogHub } from '@kumiai/hub-tunnel'
import { controlRecoveryClock, drainUntil, FakeHub } from '@kumiai/rpc-testing'
import { describe, expect, test, vi } from 'vitest'

import { decodeHandshakeFrame, HANDSHAKE_KIND } from '../src/handshake.js'
import type { SubscribeFailure } from '../src/hub-mux.js'
import { PeerDisposedError } from '../src/index.js'
import { createFakeCrypto, type FakeCrypto } from './fixtures/fake-crypto.js'
import { createMemoryCommitJournal, type MemoryCommitJournal } from './fixtures/journal.js'
import { createMemoryGroupMLS, type MemoryGroupMLS } from './fixtures/memory-group-mls.js'
import { buildLedgerCommit, buildRemoveCommit, makeMLSPeer } from './fixtures/peer.js'
import { createRecordingHub } from './fixtures/recording-hub.js'

const flush = (ms = 40) => new Promise((r) => setTimeout(r, ms))
const members = ['alice', 'bob']

describe('dispose against an establishing directed session', { concurrent: false }, () => {
  test('to() queued behind init does not hand back a client after dispose', async () => {
    const hub = new FakeHub()
    const rs = new Uint8Array(32).fill(0x81)
    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret: rs,
      options: { epoch: 1, members },
    })

    const pending = alice.peer.protocol('chat').to('bob')
    await alice.peer.dispose()

    await expect(pending).rejects.toBeInstanceOf(PeerDisposedError)
  })

  test('a call made after dispose names the disposal, not a missing protocol', async () => {
    const hub = new FakeHub()
    const rs = new Uint8Array(32).fill(0x82)
    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret: rs,
      options: { epoch: 1, members },
    })
    await flush()
    await alice.peer.dispose()

    await expect(
      alice.peer.protocol('chat').dispatch('chat/changed', { data: {} }),
    ).rejects.toBeInstanceOf(PeerDisposedError)
  })

  test('resync() after dispose refuses rather than rebuilding onto a disposed mux', async () => {
    const hub = new FakeHub()
    const rs = new Uint8Array(32).fill(0x83)
    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret: rs,
      options: { epoch: 1, members },
    })
    await flush()
    await alice.peer.dispose()

    await expect(alice.peer.resync()).rejects.toBeInstanceOf(PeerDisposedError)
  })
})

describe('dispose against an in-flight subscribe', { concurrent: false }, () => {
  test('a subscribe still in flight when dispose returns does not report to the disposed host', async () => {
    const fake = new FakeHub()
    const rs = new Uint8Array(32).fill(0x84)
    const threeMembers = ['alice', 'bob', 'carol']

    const initialTopics = new Set<string>()
    let disposeReturned = false
    let capturingInitial = true
    const pendingRejects: Array<() => void> = []
    const failures: Array<SubscribeFailure> = []

    const hub: LogHub = {
      publish: (params) => fake.publish(params),
      subscribe: ({ subscriberDID, topicID, ...options }) => {
        if (capturingInitial) {
          initialTopics.add(topicID)
          return fake.subscribe({ subscriberDID, topicID, ...options })
        }
        if (subscriberDID === 'bob' && !initialTopics.has(topicID)) {
          return new Promise<void>((_resolve, reject) => {
            pendingRejects.push(() =>
              reject(new AuthorizationDeniedError(`refused after dispose: ${topicID}`)),
            )
          })
        }
        return fake.subscribe({ subscriberDID, topicID, ...options })
      },
      unsubscribe: ({ subscriberDID, topicID }) => fake.unsubscribe({ subscriberDID, topicID }),
      receive: ({ subscriberDID }) => fake.receive({ subscriberDID }),
      fetchTopic: (params) => fake.fetchTopic(params),
    }

    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret: rs,
      options: { epoch: 1, members: threeMembers },
    })
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret: rs,
      options: {
        epoch: 1,
        members: threeMembers,
        onSubscribeFailed: (failure) => {
          if (disposeReturned) failures.push(failure)
        },
      },
    })
    await flush()
    capturingInitial = false

    const aliceCommit = alice.peer
      .commit({ build: buildRemoveCommit({ member: alice, victimDID: 'carol' }) })
      .catch(() => {})
    await flush()

    expect(pendingRejects.length).toBeGreaterThan(0)

    await bob.peer.dispose()
    disposeReturned = true

    for (const reject of pendingRejects) reject()
    await flush(50)

    expect(failures).toEqual([])

    await alice.peer.dispose()
    await aliceCommit
  })
})

describe('dispose against a commit made afterwards', { concurrent: false }, () => {
  test('commit() after dispose writes nothing to the hub', async () => {
    const fake = new FakeHub()
    const rs = new Uint8Array(32).fill(0x85)

    let recording = false
    const calls: Array<string> = []
    const record = (call: string): void => {
      if (recording) calls.push(call)
    }

    const hub: LogHub = {
      publish: (params) => {
        record(`publish:${params.topicID}`)
        return fake.publish(params)
      },
      subscribe: ({ subscriberDID, topicID, ...options }) => {
        record(`subscribe:${topicID}`)
        return fake.subscribe({ subscriberDID, topicID, ...options })
      },
      unsubscribe: ({ subscriberDID, topicID }) => {
        record(`unsubscribe:${topicID}`)
        return fake.unsubscribe({ subscriberDID, topicID })
      },
      receive: ({ subscriberDID }) => {
        record('receive')
        return fake.receive({ subscriberDID })
      },
      fetchTopic: (params) => {
        record(`fetchTopic:${params.topicID}`)
        return fake.fetchTopic(params)
      },
    }

    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret: rs,
      options: { epoch: 1, members },
    })
    await flush()
    await alice.peer.dispose()
    recording = true

    const op = alice.peer.commit({
      build: buildLedgerCommit({ member: alice, tokens: ['post-dispose'] }),
    })
    const owned = op.catch(() => {})
    await flush()

    expect(calls).toEqual([])
    await expect(op).rejects.toBeInstanceOf(PeerDisposedError)
    await owned
  })
})

describe('dispose against a replay made afterwards', { concurrent: false }, () => {
  test('replay() after dispose asks the group for nothing', async () => {
    controlRecoveryClock(5)
    const fake = new FakeHub()
    const rs = new Uint8Array(32).fill(0x86)
    const healMembers = ['alice', 'bob', 'carol']

    const recorder = createRecordingHub(fake)

    const bobCrypto = createFakeCrypto({ epoch: 1, localDID: 'bob' })
    const bobMLS = createMemoryGroupMLS({
      recoverySecret: rs,
      epoch: 1,
      localDID: 'bob',
      members: healMembers,
      serveLedger: (ledger) => ledger.slice(0, ledger.length - 1),
      onAdvance: (e) => bobCrypto.setEpoch(e),
    })
    const bob = makeMLSPeer({
      hub: fake,
      localDID: 'bob',
      recoverySecret: rs,
      options: {
        mls: bobMLS,
        crypto: bobCrypto,
        members: healMembers,
        recovery: { timeoutMs: 100, getDelayMs: () => 5, deadlineMs: 400 },
      },
    })
    await bob.peer.resync()
    await bob.peer.commit({
      build: buildLedgerCommit({ member: bob, tokens: ['role:carol=admin', 'role:dave=admin'] }),
    })
    await bob.peer.resync()

    const alice = makeMLSPeer({
      hub: recorder.hub,
      localDID: 'alice',
      recoverySecret: rs,
      options: {
        epoch: 1,
        members: healMembers,
        recovery: { timeoutMs: 100, getDelayMs: () => 5, deadlineMs: 400 },
      },
    })
    await alice.peer.resync()
    const open = vi.spyOn(alice.mls, 'openSealedLedger')
    const recovery = alice.peer.recover()
    await drainUntil({
      done: () => open.mock.results.some((result) => result.type === 'return'),
      description: 'ledger open return',
    })
    await vi.advanceTimersByTimeAsync(400)
    await recovery
    expect(await alice.mls.isLedgerComplete()).toBe(false)

    await alice.peer.dispose()
    recorder.start()

    const op = alice.peer.replay()
    const owned = op.catch(() => {})
    await vi.advanceTimersByTimeAsync(150)

    expect(recorder.calls()).toEqual([])
    await expect(op).rejects.toBeInstanceOf(PeerDisposedError)
    await owned

    await bob.peer.dispose()
  })
})

describe('dispose against a recover made afterwards', { concurrent: false }, () => {
  test('recover() after dispose asks the group for nothing', async () => {
    const fake = new FakeHub()
    const rs = new Uint8Array(32).fill(0x87)

    const recorder = createRecordingHub(fake)

    const alice = makeMLSPeer({
      hub: recorder.hub,
      localDID: 'alice',
      recoverySecret: rs,
      options: {
        epoch: 1,
        members,
        recovery: { timeoutMs: 50, getDelayMs: () => 5, deadlineMs: 200 },
      },
    })
    await flush()
    await alice.peer.dispose()
    recorder.start()

    const op = alice.peer.recover()
    const owned = op.catch(() => {})
    await flush(120)

    expect(recorder.calls()).toEqual([])
    await expect(op).rejects.toBeInstanceOf(PeerDisposedError)
    await owned
  })
})

describe('dispose against a commit delivery queued behind a lane operation', {
  concurrent: false,
}, () => {
  test('a delivery that resumes after dispose does not pull the commit log', async () => {
    const fake = new FakeHub()
    const rs = new Uint8Array(32).fill(0x88)

    const recorder = createRecordingHub(fake)

    let openGate = (): void => {}
    const gate = new Promise<void>((resolve) => {
      openGate = resolve
    })
    let gateArmed = false
    const real = createMemoryCommitJournal()
    const journal: MemoryCommitJournal = {
      ...real,
      async get() {
        if (gateArmed) {
          gateArmed = false
          await gate
        }
        return await real.get()
      },
    }

    const alice = makeMLSPeer({
      hub: fake,
      localDID: 'alice',
      recoverySecret: rs,
      options: { epoch: 1, members },
    })
    const bob = makeMLSPeer({
      hub: recorder.hub,
      localDID: 'bob',
      recoverySecret: rs,
      options: { epoch: 1, members, journal },
    })
    await flush()

    gateArmed = true
    const holder = bob.peer.replay()
    const holderRejected = expect(holder).rejects.toBeInstanceOf(PeerDisposedError)
    await flush()

    await alice.peer.commit({
      build: buildLedgerCommit({ member: alice, tokens: ['queued-behind-the-lane'] }),
    })
    await flush()

    await bob.peer.dispose()
    recorder.start()

    openGate()
    await holderRejected
    await flush(80)

    expect(recorder.calls()).toEqual([])

    await alice.peer.dispose()
  })
})

describe('dispose against a ledger reply whose timer already fired', { concurrent: false }, () => {
  test('the sealed ledger is not published after dispose', async () => {
    controlRecoveryClock(0)
    const fake = new FakeHub()
    const rs = new Uint8Array(32).fill(0x89)

    const recorder = createRecordingHub(fake)

    let sealEntered = false
    let sealResumed = false
    let openGate = (): void => {}
    const gate = new Promise<void>((resolve) => {
      openGate = resolve
    })

    const bobCrypto = createFakeCrypto({ epoch: 1, localDID: 'bob' })
    const bobInner = createMemoryGroupMLS({
      recoverySecret: rs,
      epoch: 1,
      localDID: 'bob',
      members,
      onAdvance: (e) => bobCrypto.setEpoch(e),
    })
    const bobMLS: MemoryGroupMLS = {
      ...bobInner,
      async sealLedger(request: Uint8Array) {
        sealEntered = true
        await gate
        sealResumed = true
        return await bobInner.sealLedger(request)
      },
    }

    const bob = makeMLSPeer({
      hub: recorder.hub,
      localDID: 'bob',
      recoverySecret: rs,
      options: {
        mls: bobMLS,
        crypto: bobCrypto,
        members,
        recovery: { timeoutMs: 120, getDelayMs: () => 0, deadlineMs: 600 },
      },
    })
    await bob.peer.resync()
    await bob.peer.commit({ build: buildLedgerCommit({ member: bob, tokens: ['circle:x=Bob'] }) })
    await bob.peer.resync()

    const alice = makeMLSPeer({
      hub: fake,
      localDID: 'alice',
      recoverySecret: rs,
      options: {
        epoch: 1,
        members,
        recovery: { timeoutMs: 120, getDelayMs: () => 0, deadlineMs: 600 },
      },
    })
    await alice.peer.resync()

    const rejoin = alice.peer.recover()
    await drainUntil({ done: () => sealEntered, description: 'bob parks on the seal' })
    await vi.advanceTimersByTimeAsync(600)
    await rejoin

    expect(sealEntered).toBe(true)

    await bob.peer.dispose()
    recorder.start()

    openGate()
    await drainUntil({ done: () => sealResumed, description: 'the parked seal resumes' })
    await vi.advanceTimersByTimeAsync(80)

    expect(sealResumed).toBe(true)

    expect(recorder.calls()).toEqual([])

    await alice.peer.dispose()
  })
})

describe('dispose against a recovery reply whose timer already fired', {
  concurrent: false,
}, () => {
  test('the sealed group info is not published after dispose', async () => {
    const fake = new FakeHub()
    const rs = new Uint8Array(32).fill(0x8a)

    const recorder = createRecordingHub(fake)

    let sealEntered = false
    let sealResumed = false
    let openGate = (): void => {}
    const gate = new Promise<void>((resolve) => {
      openGate = resolve
    })

    const bobCrypto = createFakeCrypto({ epoch: 1, localDID: 'bob' })
    const bobInner = createMemoryGroupMLS({
      recoverySecret: rs,
      epoch: 1,
      localDID: 'bob',
      members,
      onAdvance: (e) => bobCrypto.setEpoch(e),
    })
    const bobMLS: MemoryGroupMLS = {
      ...bobInner,
      async sealGroupInfo(request: Uint8Array) {
        sealEntered = true
        await gate
        sealResumed = true
        return await bobInner.sealGroupInfo(request)
      },
    }

    const bob = makeMLSPeer({
      hub: recorder.hub,
      localDID: 'bob',
      recoverySecret: rs,
      options: {
        mls: bobMLS,
        crypto: bobCrypto,
        members,
        recovery: { timeoutMs: 120, getDelayMs: () => 0, deadlineMs: 600 },
      },
    })
    await flush()

    const alice = makeMLSPeer({
      hub: fake,
      localDID: 'alice',
      recoverySecret: rs,
      options: {
        epoch: 1,
        members,
        recovery: { timeoutMs: 120, getDelayMs: () => 0, deadlineMs: 600 },
      },
    })
    await flush()

    const rejoin = alice.peer.recover().catch(() => {})
    await flush(80)

    expect(sealEntered).toBe(true)

    await bob.peer.dispose()
    recorder.start()

    openGate()
    await flush(80)

    expect(sealResumed).toBe(true)

    expect(recorder.calls()).toEqual([])

    await rejoin
    await alice.peer.dispose()
  })
})

describe('dispose against a requester ledger reply already in its IIFE', {
  concurrent: false,
}, () => {
  test('bootstrapLedger is not called after dispose', async () => {
    controlRecoveryClock(0)
    const fake = new FakeHub()
    const rs = new Uint8Array(32).fill(0x8b)

    let openEntered = false
    let openResumed = false
    let bootstrapCalls = 0
    let openGate = (): void => {}
    const gate = new Promise<void>((resolve) => {
      openGate = resolve
    })

    const aliceCrypto = createFakeCrypto({ epoch: 1, localDID: 'alice' })
    const aliceInner = createMemoryGroupMLS({
      recoverySecret: rs,
      epoch: 1,
      localDID: 'alice',
      members,
      onAdvance: (e) => aliceCrypto.setEpoch(e),
    })
    const aliceMLS: MemoryGroupMLS = {
      ...aliceInner,
      async openSealedLedger({ sealed, requestID }) {
        openEntered = true
        await gate
        openResumed = true
        return await aliceInner.openSealedLedger({ sealed, requestID })
      },
      async bootstrapLedger(tokens: Array<string>) {
        bootstrapCalls++
        return await aliceInner.bootstrapLedger(tokens)
      },
    }

    const bob = makeMLSPeer({
      hub: fake,
      localDID: 'bob',
      recoverySecret: rs,
      options: {
        epoch: 1,
        members,
        recovery: { timeoutMs: 120, getDelayMs: () => 0, deadlineMs: 600 },
      },
    })
    await bob.peer.resync()
    await bob.peer.commit({ build: buildLedgerCommit({ member: bob, tokens: ['circle:x=Bob'] }) })
    await bob.peer.resync()

    const alice = makeMLSPeer({
      hub: fake,
      localDID: 'alice',
      recoverySecret: rs,
      options: {
        mls: aliceMLS,
        crypto: aliceCrypto,
        members,
        recovery: { timeoutMs: 120, getDelayMs: () => 0, deadlineMs: 600 },
      },
    })
    await alice.peer.resync()

    const rejoin = alice.peer.recover().catch(() => {})

    await drainUntil({ done: () => openEntered, description: 'alice parks on the open' })

    await alice.peer.dispose()
    openGate()
    await drainUntil({ done: () => openResumed, description: 'the parked open resumes' })
    await vi.advanceTimersByTimeAsync(600)
    await rejoin

    expect(openResumed).toBe(true)

    expect(bootstrapCalls).toBe(0)

    await rejoin
    await bob.peer.dispose()
  })
})

type HeldReceive = {
  hub: LogHub
  whenHeld: Promise<void>
  deliverHeld: () => void
}

const hubHoldingLedgerReply = (fake: FakeHub, holderDID: string): HeldReceive => {
  let resolveHeld: () => void = () => {}
  const whenHeld = new Promise<void>((r) => {
    resolveHeld = r
  })
  let deliverHeld: () => void = () => {}

  const wrap = (inner: HubReceiveSubscription): HubReceiveSubscription => {
    const innerIter = inner[Symbol.asyncIterator]()
    const queue: Array<StoredMessage> = []
    let resolveNext: ((r: IteratorResult<StoredMessage>) => void) | undefined
    let closed = false
    let held: StoredMessage | undefined

    const emit = (message: StoredMessage): void => {
      if (resolveNext != null) {
        const resolve = resolveNext
        resolveNext = undefined
        resolve({ value: message, done: false })
      } else {
        queue.push(message)
      }
    }
    const end = (): void => {
      closed = true
      if (resolveNext != null) {
        const resolve = resolveNext
        resolveNext = undefined
        resolve({ value: undefined as unknown as StoredMessage, done: true })
      }
    }
    const isLedgerReply = (message: StoredMessage): boolean => {
      try {
        return decodeHandshakeFrame(message.payload).kind === HANDSHAKE_KIND.ledgerReply
      } catch {
        return false
      }
    }

    void (async () => {
      while (true) {
        let result: IteratorResult<StoredMessage>
        try {
          result = await innerIter.next()
        } catch {
          end()
          return
        }
        if (result.done) {
          end()
          return
        }
        if (held == null && isLedgerReply(result.value)) {
          held = result.value
          resolveHeld()
          continue
        }
        emit(result.value)
      }
    })()

    deliverHeld = (): void => {
      if (held == null) return
      const message = held
      held = undefined
      emit(message)
    }

    const iterator: AsyncIterator<StoredMessage> = {
      next: () => {
        if (queue.length > 0) {
          return Promise.resolve({ value: queue.shift() as StoredMessage, done: false })
        }
        if (closed)
          return Promise.resolve({ value: undefined as unknown as StoredMessage, done: true })
        return new Promise((resolve) => {
          resolveNext = resolve
        })
      },
      return: () => {
        inner.return?.()
        return Promise.resolve({ value: undefined as unknown as StoredMessage, done: true })
      },
    }
    return {
      [Symbol.asyncIterator]: () => iterator,
      return: () => inner.return?.(),
      ack: inner.ack?.bind(inner),
    }
  }

  const hub: LogHub = {
    publish: (params) => fake.publish(params),
    subscribe: ({ subscriberDID, topicID, ...options }) =>
      fake.subscribe({ subscriberDID, topicID, ...options }),
    unsubscribe: ({ subscriberDID, topicID }) => fake.unsubscribe({ subscriberDID, topicID }),
    receive: ({ subscriberDID }) => {
      const inner = fake.receive({ subscriberDID })
      return subscriberDID === holderDID ? wrap(inner) : inner
    },
    fetchTopic: (params) => fake.fetchTopic(params),
  }

  return { hub, whenHeld, deliverHeld: () => deliverHeld() }
}

describe('dispose against a ledger reply delivered inside the dispose window', {
  concurrent: false,
}, () => {
  test('the early guard drops the reply before openSealedLedger', async () => {
    const fake = new FakeHub()
    const rs = new Uint8Array(32).fill(0x8f)
    const held = hubHoldingLedgerReply(fake, 'alice')

    let openEntered = false

    const aliceCrypto = createFakeCrypto({ epoch: 1, localDID: 'alice' })
    const aliceInner = createMemoryGroupMLS({
      recoverySecret: rs,
      epoch: 1,
      localDID: 'alice',
      members,
      onAdvance: (e) => aliceCrypto.setEpoch(e),
    })
    const aliceMLS: MemoryGroupMLS = {
      ...aliceInner,
      async openSealedLedger({ sealed, requestID }) {
        openEntered = true
        return await aliceInner.openSealedLedger({ sealed, requestID })
      },
    }

    const bob = makeMLSPeer({
      hub: fake,
      localDID: 'bob',
      recoverySecret: rs,
      options: {
        epoch: 1,
        members,
        recovery: { timeoutMs: 120, getDelayMs: () => 0, deadlineMs: 600 },
      },
    })
    await flush()
    await bob.peer.commit({ build: buildLedgerCommit({ member: bob, tokens: ['circle:x=Bob'] }) })
    await flush()

    const alice = makeMLSPeer({
      hub: held.hub,
      localDID: 'alice',
      recoverySecret: rs,
      options: {
        mls: aliceMLS,
        crypto: aliceCrypto,
        members,
        recovery: { timeoutMs: 120, getDelayMs: () => 0, deadlineMs: 600 },
      },
    })
    await flush()

    const rejoin = alice.peer.recover().catch(() => {})

    await held.whenHeld
    await flush()
    expect(openEntered).toBe(false)

    held.deliverHeld()
    const disposing = alice.peer.dispose()
    await disposing
    await flush(40)

    expect(openEntered).toBe(false)

    await rejoin
    await bob.peer.dispose()
  })
})

describe('dispose against a lane op already inside the commit mutex', { concurrent: false }, () => {
  test('an in-flight publish is refused, not written to the hub', async () => {
    const fake = new FakeHub()
    const rs = new Uint8Array(32).fill(0x8c)
    const recorder = createRecordingHub(fake)

    let buildEntered = false
    let releaseBuild = (): void => {}
    const buildGate = new Promise<void>((resolve) => {
      releaseBuild = resolve
    })

    const alice = makeMLSPeer({
      hub: recorder.hub,
      localDID: 'alice',
      recoverySecret: rs,
      options: { epoch: 1, members },
    })
    await flush()

    const op = alice.peer.commit({
      build: buildLedgerCommit({
        member: alice,
        tokens: ['post-dispose'],
        options: {
          onBuild: async () => {
            buildEntered = true
            await buildGate
          },
        },
      }),
    })
    const owned = op.catch(() => {})
    await flush()
    expect(buildEntered).toBe(true)

    const disposing = alice.peer.dispose()
    recorder.start()
    releaseBuild()

    await expect(op).rejects.toBeInstanceOf(PeerDisposedError)
    await disposing
    await owned
    expect(recorder.calls()).toEqual([])
  })
})

describe('dispose against a lane op parked before the mux bus-publish route', {
  concurrent: false,
}, () => {
  test('an in-flight broadcast parked on wrap before dispose is refused after dispose, not written to the hub', async () => {
    const fake = new FakeHub()
    const rs = new Uint8Array(32).fill(0x8d)
    const recorder = createRecordingHub(fake)

    let wrapEntered = false
    let releaseWrap = (): void => {}
    const wrapGate = new Promise<void>((resolve) => {
      releaseWrap = resolve
    })
    let gateArmed = false

    const aliceCrypto = createFakeCrypto({ epoch: 1, localDID: 'alice' })
    const gatedCrypto: FakeCrypto = {
      ...aliceCrypto,
      wrap: async ({ bytes }) => {
        if (gateArmed) {
          gateArmed = false
          wrapEntered = true
          await wrapGate
        }
        return aliceCrypto.wrap({ bytes })
      },
    }

    const alice = makeMLSPeer({
      hub: recorder.hub,
      localDID: 'alice',
      recoverySecret: rs,
      options: {
        crypto: gatedCrypto,
        epoch: 1,
        members,
      },
    })
    await flush()

    gateArmed = true
    const op = alice.peer
      .protocol('chat')
      .dispatch('chat/changed', { data: { text: 'post-dispose' } })
    const owned = op.catch(() => {})
    await flush()
    expect(wrapEntered).toBe(true)

    const disposing = alice.peer.dispose()
    recorder.start()
    releaseWrap()

    await expect(op).rejects.toBeInstanceOf(PeerDisposedError)
    await disposing
    await owned
    expect(recorder.calls()).toEqual([])
  })
})

describe('dispose against a lane op parked before the mux mailbox-publish route', {
  concurrent: false,
}, () => {
  test('an in-flight directed publish parked on wrap before dispose is refused after dispose, not written to the hub', async () => {
    const fake = new FakeHub()
    const rs = new Uint8Array(32).fill(0x8e)
    const recorder = createRecordingHub(fake)

    let wrapEntered = false
    let releaseWrap = (): void => {}
    const wrapGate = new Promise<void>((resolve) => {
      releaseWrap = resolve
    })
    let gateArmed = false

    const aliceCrypto = createFakeCrypto({ epoch: 1, localDID: 'alice' })
    const gatedCrypto: FakeCrypto = {
      ...aliceCrypto,
      wrap: async ({ bytes }) => {
        if (gateArmed) {
          gateArmed = false
          wrapEntered = true
          await wrapGate
        }
        return aliceCrypto.wrap({ bytes })
      },
    }

    const alice = makeMLSPeer({
      hub: recorder.hub,
      localDID: 'alice',
      recoverySecret: rs,
      options: {
        crypto: gatedCrypto,
        epoch: 1,
        members,
      },
    })
    await flush()

    const client = await alice.peer.protocol('chat').to('bob')
    gateArmed = true
    const op = client.sendEvent('chat/changed', { data: {} })
    const owned = op.catch(() => {})
    await flush()
    expect(wrapEntered).toBe(true)

    const disposing = alice.peer.dispose()
    recorder.start()
    releaseWrap()

    await expect(op).rejects.toMatchObject({
      reason: 'CONNECTION_LOST',
      cause: expect.any(PeerDisposedError),
    })
    await disposing
    await owned
    expect(recorder.calls()).toEqual([])
  })
})

function controllableReceiveHub(
  gate: Promise<unknown> = Promise.resolve(),
  returnThrows?: unknown,
): {
  hub: LogHub
  returnCalls: () => number
} {
  gate.catch(() => {})
  const fake = new FakeHub()
  let returnCalls = 0
  const hub: LogHub = {
    subscribe: ({ subscriberDID, topicID, ...options }) =>
      fake.subscribe({ subscriberDID, topicID, ...options }),
    unsubscribe: ({ subscriberDID, topicID }) => fake.unsubscribe({ subscriberDID, topicID }),
    publish: (params) => fake.publish(params),
    fetchTopic: (params) => fake.fetchTopic(params),
    receive: ({ subscriberDID }) => {
      const inner = fake.receive({ subscriberDID })
      const iterator = inner[Symbol.asyncIterator]()
      return {
        [Symbol.asyncIterator]: () => ({
          next: () => iterator.next(),
          return: () => {
            returnCalls++
            if (returnThrows !== undefined) throw returnThrows
            return (async () => {
              await gate
              return iterator.return ? iterator.return() : { done: true as const, value: undefined }
            })()
          },
        }),
        ack: inner.ack?.bind(inner),
      }
    },
  }
  return { hub, returnCalls: () => returnCalls }
}

function rejectNextClientDispose(error: Error): () => void {
  const spy = vi
    .spyOn(BroadcastClient.prototype, 'dispose')
    .mockImplementationOnce(() => Promise.reject(error))
  return () => spy.mockRestore()
}

function countClientDisposes(): { count: () => number; restore: () => void } {
  const original = BroadcastClient.prototype.dispose
  let calls = 0
  const spy = vi.spyOn(BroadcastClient.prototype, 'dispose').mockImplementation(function (
    this: BroadcastClient,
    ...args: Parameters<BroadcastClient['dispose']>
  ) {
    calls++
    return original.apply(this, args)
  })
  return { count: () => calls, restore: () => spy.mockRestore() }
}

describe('dispose reaches mux teardown and is idempotent', { concurrent: false }, () => {
  test('a child dispose failure still reaches mux teardown (Slice 1)', async () => {
    const { hub, returnCalls } = controllableReceiveHub()
    const rs = new Uint8Array(32).fill(0x90)
    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret: rs,
      options: { epoch: 1, members },
    })
    await flush()

    const childError = new Error('client dispose failed')
    const restore = rejectNextClientDispose(childError)
    let caught: unknown
    try {
      await alice.peer.dispose()
    } catch (error) {
      caught = error
    } finally {
      restore()
    }

    expect(caught).toBeInstanceOf(AggregateError)
    const aggregate = caught as AggregateError
    expect(aggregate.message).toBe('Group epoch teardown failed')
    expect(aggregate.errors).toEqual([childError])

    expect(returnCalls()).toBe(1)
  })

  test('both teardownEpoch and mux dispose failing surfaces an AggregateError of both (Slice 1)', async () => {
    const muxError = new Error('mux dispose failed')
    const { hub, returnCalls } = controllableReceiveHub(Promise.resolve(), muxError)
    const rs = new Uint8Array(32).fill(0x91)
    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret: rs,
      options: { epoch: 1, members },
    })
    await flush()

    const childError = new Error('client dispose failed')
    const restore = rejectNextClientDispose(childError)
    let caught: unknown
    try {
      await alice.peer.dispose()
    } catch (error) {
      caught = error
    } finally {
      restore()
    }

    expect(caught).toBeInstanceOf(AggregateError)
    const aggregate = caught as AggregateError
    expect(aggregate.message).toBe('Peer dispose failed')
    expect(aggregate.errors).toHaveLength(2)

    expect(returnCalls()).toBe(1)
  })

  test('dispose completes cleanly on a started peer and clears inboxLane (Slice 3)', async () => {
    const hub = new FakeHub()
    const rs = new Uint8Array(32).fill(0x92)
    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret: rs,
      options: { epoch: 1, members },
    })
    await flush()

    await expect(alice.peer.dispose()).resolves.toBeUndefined()

    await expect(alice.peer.protocol('chat').to('bob')).rejects.toBeInstanceOf(PeerDisposedError)
  })

  test('concurrent dispose calls share one promise and run the body once (Slice 4/C)', async () => {
    const { hub, returnCalls } = controllableReceiveHub()
    const rs = new Uint8Array(32).fill(0x93)
    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret: rs,
      options: { epoch: 1, members },
    })
    await flush()

    const { count, restore } = countClientDisposes()
    let first: Promise<void>
    let second: Promise<void>
    try {
      first = alice.peer.dispose()
      second = alice.peer.dispose()
      expect(second).toBe(first)
      await Promise.all([first, second])
    } finally {
      restore()
    }

    expect(returnCalls()).toBe(1)
    expect(count()).toBe(1)
  })
})
