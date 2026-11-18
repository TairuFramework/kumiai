import type { GatherOptions } from '@kumiai/broadcast'
import { BroadcastClient } from '@kumiai/broadcast'
import { createMemorySourceWire } from '@kumiai/rpc-conformance'
import { defer } from '@sozai/async'
import { describe, expect, test, vi } from 'vitest'

import { PeerDisposedError } from '../src/errors.js'
import { encodeHandshakeFrame, HANDSHAKE_KIND } from '../src/handshake.js'
import { encodeLedgerRequest, encodeRecoveryRequest } from '../src/recovery.js'
import { rendezvousTopic } from '../src/topic.js'
import { createMemoryAnchorStore } from './fixtures/anchor.js'
import { createMemoryAppCursorStore } from './fixtures/app-cursor.js'
import { createFakeCrypto, createTestCompletion } from './fixtures/fake-crypto.js'
import { FakeHub } from './fixtures/fake-hub.js'
import { createMemoryHostDatabase } from './fixtures/host-db.js'
import { createMemoryGroupMLS, requireCapturedRecovery } from './fixtures/memory-group-mls.js'
import { createMemoryAppOutbox } from './fixtures/outbox.js'
import { buildLedgerCommit, makeMLSPeer } from './fixtures/peer.js'
import { createVersionedGroupPeer as createGroupPeer } from './fixtures/versioned-peer.js'

function gate() {
  let release = (): void => {}
  const promise = new Promise<void>((resolve) => {
    release = resolve
  })
  return { promise, release }
}

async function pausedDrain(peer: { drained(): Promise<void> }) {
  let drainSettledWhileHostPaused = false
  const promise = peer.drained().then(() => {
    drainSettledWhileHostPaused = true
  })
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(drainSettledWhileHostPaused).toBe(false)
  return { promise }
}

describe('peer host drain', { concurrent: false }, () => {
  test('an unrelated provider fail-stop does not reject empty application drainage', async () => {
    const failure = new AbortController()
    const appOutbox = Object.assign(createMemoryAppOutbox(), { failureSignal: failure.signal })
    const member = makeMLSPeer(new FakeHub(), 'alice', new Uint8Array(32).fill(0x34), {
      appOutbox,
    })
    try {
      await member.peer.replay()
      failure.abort(new Error('Unrelated control ownership conflict'))
      await member.peer.dispose()
      await expect(member.peer.drained()).resolves.toBeUndefined()
      expect(await appOutbox.list()).toEqual([])
    } finally {
      await member.peer.dispose()
    }
  })

  test.each(['certification', 'finalisation'] as const)(
    'disposal retains submitted settlement completion / %s',
    async (phase) => {
      const pause = gate()
      const entered = defer<void>()
      const hub = new FakeHub()
      const member = makeMLSPeer(hub, 'alice', new Uint8Array(32).fill(0x33))
      await member.peer.replay()
      const method = phase === 'certification' ? 'recordSettlement' : 'remove'
      if (method === 'recordSettlement') {
        const record = member.appOutbox.recordSettlement.bind(member.appOutbox)
        member.appOutbox.recordSettlement = async (...args) => {
          const result = await record(...args)
          entered.resolve()
          await pause.promise
          return result
        }
      } else {
        const remove = member.appOutbox.remove.bind(member.appOutbox)
        member.appOutbox.remove = async (...args) => {
          await remove(...args)
          entered.resolve()
          await pause.promise
        }
      }
      try {
        await member.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'frozen' } })
        await entered.promise
        await member.peer.dispose()
        let drained = false
        const drain = member.peer.drained().then(() => {
          drained = true
        })
        await new Promise((resolve) => setTimeout(resolve, 0))
        expect(drained).toBe(false)
        const handedOff = hub.published.length
        pause.release()
        await drain
        expect(await member.appOutbox.list()).toEqual([])
        expect(
          (await member.appOutbox.events()).filter((event) => event.kind === 'published'),
        ).toHaveLength(1)
        expect(hub.published).toHaveLength(handedOff)
      } finally {
        pause.release()
        await member.peer.dispose()
        await member.peer.drained()
      }
    },
  )

  test('drainedWaitsForInFlightJournalPut', async () => {
    for (const path of ['build', 'apply', 'adopt']) {
      const pause = gate()
      let entered = false
      let disposed = false
      let hostCallsAfterDispose = 0
      const database = createMemoryHostDatabase()
      const control = database.control('alice', { groupID: 'memory-group', incarnation: 1 })
      const apply = control.apply
      control.apply = async (changes, id) => {
        if (disposed) hostCallsAfterDispose++
        if (path === 'apply' && changes.putOperations?.[0]?.stage === 'intent') {
          entered = true
          await pause.promise
        }
        await apply(changes, id)
      }
      const member = makeMLSPeer(new FakeHub(), 'alice', new Uint8Array(32).fill(0x73), {
        database,
        control,
      })
      const request = buildLedgerCommit(member, ['role:alice=member'], {
        onBuild: async () => {
          if (path === 'build') {
            entered = true
            await pause.promise
          }
        },
        onAdopt: async (adopt) => {
          if (disposed) hostCallsAfterDispose++
          if (path === 'adopt') {
            entered = true
            await pause.promise
          }
          return adopt()
        },
      })
      const operation = member.peer.commit(request)
      const owned = operation.catch(() => {})
      await vi.waitFor(() => expect(entered).toBe(true))
      disposed = true
      await member.peer.dispose()
      const drain = await pausedDrain(member.peer)
      pause.release()
      await drain.promise
      await owned
      expect(hostCallsAfterDispose).toBe(0)
    }
  })

  test('drainedWaitsForAbandonedPortPromise', async () => {
    const pause = gate()
    let entered = false
    let hostCallsAfterDispose = 0
    let disposed = false
    const pending = {
      persistOpened: async () => {
        if (disposed) hostCallsAfterDispose++
      },
      complete: async () => {
        if (disposed) hostCallsAfterDispose++
      },
      list: async () => {
        if (disposed) hostCallsAfterDispose++
        entered = true
        await pause.promise
        return []
      },
    }
    const crypto = createFakeCrypto({ epoch: 1, localDID: 'alice', pending })
    const member = makeMLSPeer(new FakeHub(), 'alice', new Uint8Array(32).fill(0x71), { crypto })
    await vi.waitFor(() => expect(entered).toBe(true))
    disposed = true
    await member.peer.dispose()
    const drain = await pausedDrain(member.peer)
    pause.release()
    await drain.promise
    expect(hostCallsAfterDispose).toBe(0)
  })

  test.each(['anchorStore.load', 'anchorStore.save', 'crypto.exportSecret'])(
    'drains paused construction %s',
    async (path) => {
      const pause = gate()
      let entered = false
      const crypto = createFakeCrypto({ epoch: 1, localDID: 'alice' })
      const anchorStore = createMemoryAnchorStore()
      if (path === 'anchorStore.load') {
        const load = anchorStore.load
        anchorStore.load = async () => {
          entered = true
          await pause.promise
          return load()
        }
      } else if (path === 'anchorStore.save') {
        const save = anchorStore.save
        anchorStore.save = async (...args) => {
          entered = true
          await pause.promise
          return save(...args)
        }
      } else {
        const exportSecret = crypto.exportSecret
        crypto.exportSecret = async (...args) => {
          entered = true
          await pause.promise
          return exportSecret(...args)
        }
      }
      const member = makeMLSPeer(new FakeHub(), 'alice', new Uint8Array(32).fill(0x72), {
        crypto,
        anchorStore,
      })
      await vi.waitFor(() => expect(entered).toBe(true))
      await member.peer.dispose()
      const drain = await pausedDrain(member.peer)
      pause.release()
      await drain.promise
    },
  )

  test('drains supplied completion after delivering a retained event', async () => {
    const pause = gate()
    const hub = new FakeHub()
    const secret = new Uint8Array(32).fill(0x7b)
    const appCursorStore = createMemoryAppCursorStore()
    const save = appCursorStore.save
    let entered = false
    let delivered = 0
    let disposed = false
    let hostCallsAfterDispose = 0
    appCursorStore.save = async (...args) => {
      if (disposed) hostCallsAfterDispose++
      entered = true
      await pause.promise
      return save(...args)
    }
    const bob = makeMLSPeer(hub, 'bob', secret, {
      members: ['bob', 'alice'],
      appCursorStore,
      completion: {
        key: { groupID: 'memory-group', incarnation: 1 },
        async complete(ids) {
          entered = true
          await pause.promise
          for (const id of ids) await bob.crypto.pending?.complete(id)
        },
        async transact() {
          throw new Error('No transactional handler')
        },
      },
      handlers: {
        'chat/posted': () => {
          delivered++
        },
      },
    })
    const alice = makeMLSPeer(hub, 'alice', secret, { members: ['bob', 'alice'] })
    try {
      await alice.peer
        .protocol('chat')
        .dispatch('chat/posted', { data: { text: 'durable cursor' } })
      await vi.waitFor(() => expect(entered).toBe(true))
      disposed = true
      await bob.peer.dispose()
      const drain = await pausedDrain(bob.peer)
      pause.release()
      await drain.promise
      expect(delivered).toBe(1)
      expect(hostCallsAfterDispose).toBe(0)
    } finally {
      pause.release()
      await Promise.all([alice.peer.dispose(), bob.peer.dispose()])
      await Promise.all([alice.peer.drained(), bob.peer.drained()])
    }
  })

  test('drains a ledger opener abandoned by its recovery gather', async () => {
    const pause = gate()
    const hub = new FakeHub()
    const secret = new Uint8Array(32).fill(0x74)
    const members = ['alice', 'bob']
    const recovery = { timeoutMs: 1000, getDelayMs: () => 0, deadlineMs: 3000 }
    const bob = makeMLSPeer(hub, 'bob', secret, { members, recovery })
    await bob.peer.commit(buildLedgerCommit(bob, ['role:bob=member']))
    const crypto = createFakeCrypto({ epoch: 1, localDID: 'alice' })
    const mls = createMemoryGroupMLS({
      recoverySecret: secret,
      epoch: 1,
      localDID: 'alice',
      members,
      onAdvance: (epoch) => crypto.setEpoch(epoch),
    })
    let entered = false
    const open = mls.openSealedLedger
    mls.openSealedLedger = async (...args) => {
      entered = true
      await pause.promise
      return open(...args)
    }
    const alice = makeMLSPeer(hub, 'alice', secret, { crypto, mls, members, recovery })
    const recovering = alice.peer.recover().catch(() => {})
    // Bounded by the gather deadline, not the 1s waitFor default.
    await vi.waitFor(() => expect(entered).toBe(true), { timeout: recovery.deadlineMs })
    await alice.peer.dispose()
    await recovering
    const drain = await pausedDrain(alice.peer)
    pause.release()
    await drain.promise
    await bob.peer.dispose()
  })

  test('drainedWaitsForReturnedRecoveryAdoption', async () => {
    const hub = new FakeHub()
    const secret = new Uint8Array(32).fill(0x36)
    const pause = gate()
    const members = ['alice', 'bob']
    const recovery = { timeoutMs: 60, deadlineMs: 600, getDelayMs: () => 0 }
    const alice = makeMLSPeer(hub, 'alice', secret, { members, recovery })
    const bob = makeMLSPeer(hub, 'bob', secret, { members, recovery })
    const apply = requireCapturedRecovery(bob.mls).applyRecovery.bind(
      requireCapturedRecovery(bob.mls),
    )
    let accepting = false
    requireCapturedRecovery(bob.mls).applyRecovery = async (...args) => {
      const pending = await apply(...args)
      if (pending == null || 'renewalRequired' in pending) return pending
      return {
        ...pending,
        onAccepted: async (...acceptedArgs) => {
          accepting = true
          await pause.promise
          await pending.onAccepted(...acceptedArgs)
        },
      }
    }
    const recovering = bob.peer.recover().catch(() => {})
    try {
      await vi.waitFor(() => expect(accepting).toBe(true))
      await bob.peer.dispose()
      const drain = await pausedDrain(bob.peer)
      pause.release()
      await drain.promise
      await recovering
    } finally {
      pause.release()
      await Promise.all([alice.peer.dispose(), bob.peer.dispose()])
    }
  })

  test.each(['crypto.unwrap', 'handler', 'gather.onReply'])(
    'drains paused %s and refuses a later reply observer',
    async (path) => {
      const pause = gate()
      const hub = new FakeHub()
      const chat = {
        'chat/echo': { type: 'request', param: { type: 'object' }, result: { type: 'string' } },
      } as const
      let entered = false
      let observerCalls = 0
      const crypto = createFakeCrypto({ epoch: 1, localDID: 'bob' })
      let armed = false
      const unwrap = crypto.unwrap
      crypto.unwrap = async (...args) => {
        if (armed && path === 'crypto.unwrap') {
          entered = true
          await pause.promise
        }
        return unwrap(...args)
      }
      const bob = createGroupPeer({
        sourceWire: createMemorySourceWire(),
        completion: createTestCompletion(),
        hub,
        crypto,
        localDID: 'bob',
        protocols: { chat },
        handlers: {
          chat: {
            'chat/echo': async () => {
              if (path === 'handler') {
                entered = true
                await pause.promise
              }
              return 'hello'
            },
          },
        },
      })
      const alice = createGroupPeer({
        sourceWire: createMemorySourceWire(),
        completion: createTestCompletion(),
        hub,
        crypto: createFakeCrypto({ epoch: 1, localDID: 'alice' }),
        localDID: 'alice',
        protocols: { chat },
        handlers: { chat: { 'chat/echo': () => 'alice' } },
      })
      const controller = new AbortController()
      let deliveredObserver: GatherOptions['onReply']
      const gather = BroadcastClient.prototype.gather
      const capture = vi.spyOn(BroadcastClient.prototype, 'gather').mockImplementation(function (
        this: BroadcastClient,
        { prc, prm, ...options },
      ) {
        deliveredObserver = options?.onReply
        return gather.call(this, { prc, prm, ...options })
      })
      try {
        await new Promise((resolve) => setTimeout(resolve, 30))
        armed = true
        const gathering = alice.protocol('chat').gather('chat/echo', {
          param: {},
          quorum: 1,
          timeoutMs: 1000,
          signal: controller.signal,
          onReply: async () => {
            observerCalls++
            if (path === 'gather.onReply') {
              entered = true
              await pause.promise
            }
          },
        })
        await vi.waitFor(() => expect(entered).toBe(true))
        controller.abort()
        const owner = path === 'gather.onReply' ? alice : bob
        await owner.dispose()
        const drain = await pausedDrain(owner)
        pause.release()
        await drain.promise
        await gathering.catch(() => {})
        await alice.dispose()
        await alice.drained()
        const before = observerCalls
        expect(() => deliveredObserver?.({ senderDID: 'bob', value: 'late' })).toThrow(
          PeerDisposedError,
        )
        expect(observerCalls).toBe(before)
      } finally {
        pause.release()
        capture.mockRestore()
        await Promise.all([alice.dispose(), bob.dispose()])
        await Promise.all([alice.drained(), bob.drained()])
      }
    },
  )

  test('portCallAfterDisposeRejects', async () => {
    const pause = gate()
    const hub = new FakeHub()
    const database = createMemoryHostDatabase()
    const control = database.control('alice', { groupID: 'memory-group', incarnation: 1 })
    const apply = control.apply
    let entered = false
    control.apply = async (changes, id) => {
      await apply(changes, id)
      if (changes.commitOnce?.acceptedAs !== undefined) {
        entered = true
        await pause.promise
      }
    }
    const member = makeMLSPeer(hub, 'alice', new Uint8Array(32).fill(0x76), { database, control })
    const adopted = vi.spyOn(member.mls, 'adoptOperation')
    const operation = member.peer.commit(buildLedgerCommit(member, ['role:alice=member']))
    const owned = operation.catch(() => {})
    await vi.waitFor(() => expect(entered).toBe(true))
    await member.peer.dispose()
    const drain = await pausedDrain(member.peer)
    pause.release()
    await expect(operation).rejects.toBeInstanceOf(PeerDisposedError)
    await owned
    await drain.promise
    expect(adopted).not.toHaveBeenCalled()
    expect((await control.load()).commitOnce?.acceptedAs).toBeDefined()
    const replacement = makeMLSPeer(hub, 'alice', new Uint8Array(32).fill(0x76), {
      restartOf: member,
    })
    await replacement.peer.replay()
    expect((await replacement.control.load()).operations).toEqual([])
    expect(replacement.mls.epoch()).toBe(2)
    expect(await replacement.mls.getLedger()).toEqual(['role:alice=member'])
    await replacement.peer.dispose()
    await replacement.peer.drained()
  })

  test('portCallAfterDisposeRejects: replacement replays the outbox entry', async () => {
    const pause = gate()
    const hub = new FakeHub()
    const secret = new Uint8Array(32).fill(0x76)
    const database = createMemoryHostDatabase()
    const control = database.control('alice', { groupID: 'memory-group', incarnation: 1 })
    const apply = control.apply
    let entered = false
    control.apply = async (changes, id) => {
      await apply(changes, id)
      if (changes.commitOnce?.acceptedAs !== undefined) {
        entered = true
        await pause.promise
      }
    }
    const member = makeMLSPeer(hub, 'alice', secret, { database, control })
    const operation = member.peer.commit(buildLedgerCommit(member, ['proof'], { revokes: true }))
    const observed = operation.catch(() => {})
    await vi.waitFor(() => expect(entered).toBe(true))
    await member.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'survived' } })
    await member.peer.dispose()
    const drain = await pausedDrain(member.peer)
    pause.release()
    await expect(operation).rejects.toBeInstanceOf(PeerDisposedError)
    await observed
    await drain.promise
    expect(await member.appOutbox.list()).toHaveLength(1)
    expect((await control.load()).commitOnce?.revokes).toBe(true)
    const replacement = makeMLSPeer(hub, 'alice', secret, { restartOf: member })
    try {
      await replacement.peer.replay()
      await vi.waitFor(async () => expect(await replacement.appOutbox.list()).toEqual([]))
      expect((await replacement.control.load()).operations).toEqual([])
      expect(hub.published.filter((frame) => frame.logPosition != null)).toHaveLength(2)
      expect(replacement.mls.epoch()).toBe(2)
    } finally {
      await replacement.peer.dispose()
      await replacement.peer.drained()
    }
  })

  test('a reply timer firing after disposal invokes no host port', async () => {
    const hub = new FakeHub()
    const secret = new Uint8Array(32).fill(0x77)
    const member = makeMLSPeer(hub, 'bob', secret, {
      members: ['alice', 'bob'],
      recovery: { getDelayMs: () => 60000 },
    })
    await member.peer.replay()
    const callbacks: Array<() => void> = []
    const original = globalThis.setTimeout
    const timers = vi
      .spyOn(globalThis, 'setTimeout')
      .mockImplementation((callback, delay, ...args) => {
        if (delay === 60000) callbacks.push(() => callback(...args))
        return original(callback, delay, ...args)
      })
    const sealGroupInfo = vi.spyOn(member.mls, 'sealGroupInfo')
    const sealLedger = vi.spyOn(member.mls, 'sealLedger')
    const isLedgerComplete = vi.spyOn(member.mls, 'isLedgerComplete')
    try {
      const sender = createMemoryGroupMLS({
        recoverySecret: secret,
        localDID: 'alice',
        members: ['alice', 'bob'],
      })
      for (const kind of [HANDSHAKE_KIND.recoveryRequest, HANDSHAKE_KIND.ledgerRequest]) {
        const id = crypto.randomUUID()
        const { request } = await sender.createRecoveryRequest({ requestID: id })
        const payload =
          kind === HANDSHAKE_KIND.recoveryRequest
            ? encodeRecoveryRequest({ requestID: id, request })
            : encodeLedgerRequest({ requestID: id, request })
        await hub.publish({
          senderDID: 'alice',
          topicID: rendezvousTopic(secret),
          payload: encodeHandshakeFrame({ kind, payload }),
        })
      }
      await vi.waitFor(() => expect(callbacks).toHaveLength(2))
      await member.peer.dispose()
      await member.peer.drained()
      sealGroupInfo.mockClear()
      sealLedger.mockClear()
      isLedgerComplete.mockClear()
      for (const callback of callbacks) callback()
      await new Promise((resolve) => original(resolve, 0))
      expect(sealGroupInfo).not.toHaveBeenCalled()
      expect(sealLedger).not.toHaveBeenCalled()
      expect(isLedgerComplete).not.toHaveBeenCalled()
    } finally {
      timers.mockRestore()
      await member.peer.dispose()
    }
  })

  test('drains fire-and-forget recovery notices without changing the lane result', async () => {
    const pause = gate()
    let entered = false
    let notices = 0
    const crypto = createFakeCrypto({ epoch: 1, localDID: 'alice' })
    const mls = createMemoryGroupMLS({
      localDID: 'alice',
      onAdvance: (epoch) => crypto.setEpoch(epoch),
    })
    mls.prepareRecovery = async () => 'renewal-required'
    const member = makeMLSPeer(new FakeHub(), 'alice', new Uint8Array(32).fill(0x7a), {
      crypto,
      mls,
      onRecovery: async () => {
        notices++
        entered = true
        await pause.promise
        throw new Error('observer failure')
      },
    })
    expect(await member.peer.recover()).toEqual({ advanced: false, reenact: [] })
    expect(entered).toBe(true)
    await member.peer.dispose()
    const drain = await pausedDrain(member.peer)
    const before = notices
    pause.release()
    await drain.promise
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(notices).toBe(before)
  })

  test('drainedBeforeDisposeRejects', async () => {
    const member = makeMLSPeer(new FakeHub(), 'alice', new Uint8Array(32).fill(0x78))
    await expect(member.peer.drained()).rejects.toThrow('dispose')
    await expect(
      member.peer.commit(buildLedgerCommit(member, ['role:alice=member'])),
    ).resolves.toMatchObject({})
    expect(member.mls.epoch()).toBe(2)
    await member.peer.dispose()
    await member.peer.drained()
  })

  test('drain resolves after a rejected teardown without hiding the dispose rejection', async () => {
    const error = new Error('transport close failed')
    const fake = new FakeHub()
    const member = makeMLSPeer(
      {
        publish: (params) => fake.publish(params),
        subscribe: ({ subscriberDID: did, topicID: topic, ...options }) =>
          fake.subscribe({ subscriberDID: did, topicID: topic, ...options }),
        unsubscribe: ({ subscriberDID: did, topicID: topic }) =>
          fake.unsubscribe({ subscriberDID: did, topicID: topic }),
        fetchTopic: (params) => fake.fetchTopic(params),
        receive: ({ subscriberDID: did }) => {
          const inner = fake.receive({ subscriberDID: did })
          const iterator = inner[Symbol.asyncIterator]()
          return {
            [Symbol.asyncIterator]: () => ({
              next: () => iterator.next(),
              return: () => {
                throw error
              },
            }),
          }
        },
      },
      'alice',
      new Uint8Array(32).fill(0x79),
    )
    await member.peer.replay()
    await expect(member.peer.dispose()).rejects.toBe(error)
    await expect(member.peer.drained()).resolves.toBeUndefined()
  })
})
