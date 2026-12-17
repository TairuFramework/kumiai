import { stdout } from 'node:process'
import { setTimeout } from 'node:timers/promises'
import { createSigningIdentity } from '@kokuin/token'
import { afterEach, describe, expect, expectTypeOf, test, vi } from 'vitest'

import type { PendingCommit } from '../src/commit.js'
import type { PendingRecovery } from '../src/crypto.js'
import { CommitBuildHooksError, PeerDisposedError } from '../src/errors.js'
import {
  createHostBoundary,
  peerHostFields,
  pendingCommitHostMembers,
  pendingRecoveryHostMembers,
  wrapPeerHost,
  wrapPendingCommit,
  wrapPendingRecovery,
} from '../src/host-boundary.js'
import { notifyHost } from '../src/host-notice.js'
import type { GroupPeerMLSParams, GroupPeerParams } from '../src/peer.js'
import type { GroupProtocolDefinition } from '../src/protocol.js'

afterEach(() => vi.restoreAllMocks())

async function assertPaused(path: string, invoke: (pause: Promise<void>) => unknown) {
  const boundary = createHostBoundary()
  const pause = Promise.withResolvers<void>()
  const method = path.split('.').at(-1) as string
  const port = boundary.wrap({ [method]: () => invoke(pause.promise) })
  const callable = port[method]
  if (callable == null) throw new Error('Missing host method')
  const call = callable()
  boundary.close()
  let settled = false
  const drain = boundary.drained(Promise.resolve()).then(() => {
    settled = true
  })
  await Promise.resolve()
  await Promise.resolve()
  expect(settled).toBe(false)
  pause.resolve()
  await call
  await drain
  expect(settled).toBe(true)
  expect(() => callable()).toThrow(PeerDisposedError)
}

describe('host invocation boundary', () => {
  test.each(['prepareCommitBuild', 'commitBuildFramed'])(
    'rejects an MLS port implementing only %s with a typed error',
    (hook) => {
      const boundary = createHostBoundary()
      const construct = () => wrapPeerHost(boundary, { mls: { [hook]: async () => {} } })
      expect(construct).toThrow(CommitBuildHooksError)
      expect(construct).toThrowError(
        expect.objectContaining({
          name: 'CommitBuildHooksError',
          message: expect.stringContaining('prepareCommitBuild and commitBuildFramed'),
        }),
      )
    },
  )

  test.each([false, true])('accepts MLS ports with both hooks or neither (hooks: %s)', (hooks) => {
    const boundary = createHostBoundary()
    const mls = hooks
      ? { prepareCommitBuild: async () => {}, commitBuildFramed: async () => {} }
      : {}
    expect(() => wrapPeerHost(boundary, { mls })).not.toThrow()
  })

  test('waits for a paused method and refuses its later invocation', async () => {
    const output = vi.spyOn(stdout, 'write').mockImplementation(() => true)
    await assertPaused('host.write', async (pause) => {
      await pause
    })
    expect(output).not.toHaveBeenCalled()
  })

  test('selects named acceptance members without touching returned data', async () => {
    const boundary = createHostBoundary()
    const pause = Promise.withResolvers<void>()
    let calls = 0
    const data = Object.freeze({ validate: () => true })
    let inspected = 0
    const bytes = new Proxy(new Uint8Array([1]), {
      ownKeys(target) {
        inspected++
        return Reflect.ownKeys(target)
      },
      getOwnPropertyDescriptor(target, key) {
        inspected++
        return Reflect.getOwnPropertyDescriptor(target, key)
      },
    })
    const receiver = Object.freeze({
      delegated: null,
      signRotation: async () => {
        throw new Error('Missing delegation')
      },
      epoch: 1,
      markBindingUnusable: () => {},
      confirmationKey: async () => new Uint8Array(32),
      judgeVerdict: async () => 'authoritative' as const,
      commit: bytes,
      tokens: [],
      bodies: [],
      kind: 'ledger' as const,
      journal: bytes,
      data,
      hubWitness: { needsController: true },
      onDiscarded: () => {},
      get onAccepted() {
        return async function (this: { data: typeof data }) {
          expect(this.data).toBe(data)
          calls++
          await pause.promise
        }
      },
    })
    const commit = wrapPendingCommit(boundary, receiver)
    const recovery = wrapPendingRecovery(boundary, receiver)
    expect(commit.commit).toBe(bytes)
    expect(recovery.commit).toBe(bytes)
    const accepting = recovery.onAccepted()
    boundary.close()
    expect(commit.hubWitness).toBe(receiver.hubWitness)
    let settled = false
    const drain = boundary.drained(Promise.resolve()).then(() => {
      settled = true
    })
    await Promise.resolve()
    expect(settled).toBe(false)
    pause.resolve()
    await accepting
    await drain
    expect(() => commit.onAccepted()).toThrow(PeerDisposedError)
    expect(calls).toBe(1)
    expect(inspected).toBe(0)
  })

  test.each(Object.entries(peerHostFields).filter(([, kind]) => kind === 'callback'))(
    'drains and closes the selected construction callback %s',
    async (field) => {
      const boundary = createHostBoundary()
      const pause = Promise.withResolvers<void>()
      const callback = vi.fn(async () => pause.promise)
      const selected = wrapPeerHost(boundary, { [field]: callback })
      const invoking = selected[field]?.()
      boundary.close()
      let settled = false
      const drain = boundary.drained(Promise.resolve()).then(() => {
        settled = true
      })
      await Promise.resolve()
      await Promise.resolve()
      expect(settled).toBe(false)
      pause.resolve()
      await invoking
      await drain
      expect(() => selected[field]?.()).toThrow(PeerDisposedError)
      expect(callback).toHaveBeenCalledTimes(1)
    },
  )

  test('classifies construction exclusions and named returned members', () => {
    expectTypeOf(peerHostFields).toMatchTypeOf<
      Record<
        keyof GroupPeerParams<Record<string, GroupProtocolDefinition>> | keyof GroupPeerMLSParams,
        string
      >
    >()
    expectTypeOf(pendingRecoveryHostMembers).toMatchTypeOf<Record<keyof PendingRecovery, string>>()
    expectTypeOf(pendingCommitHostMembers).toMatchTypeOf<Record<keyof PendingCommit, string>>()
    expect(peerHostFields.hub).toBe('transport')
    expect(peerHostFields.runtime).toBe('runtime')
    expect(peerHostFields.protocols).toBe('data')
    expect(peerHostFields.handlers).toBe('handlers')
    expect(peerHostFields.appOutbox).toBe('port')
    expect(peerHostFields.appOutboxLimit).toBe('data')
    expect(peerHostFields.onAppOutboxCleared).toBe('callback')
    expect(pendingRecoveryHostMembers.onAccepted).toBe('host')
    expect(pendingRecoveryHostMembers.epoch).toBe('data')
    expect(pendingRecoveryHostMembers.confirmationKey).toBe('host')
    expect(pendingRecoveryHostMembers.judgeVerdict).toBe('host')
    expect(pendingCommitHostMembers.onAccepted).toBe('host')
    expect(pendingCommitHostMembers.signRotation).toBe('host')
  })

  test('counts a notice even though notifyHost abandons its promise and swallows errors', async () => {
    const output = vi.spyOn(stdout, 'write').mockImplementation(() => true)
    const boundary = createHostBoundary()
    const pause = Promise.withResolvers<void>()
    let calls = 0
    const callback = boundary.wrap(async () => {
      calls++
      await pause.promise
      throw new Error('observer error')
    })
    notifyHost(callback, undefined)
    boundary.close()
    let settled = false
    const drain = boundary.drained(Promise.resolve()).then(() => {
      settled = true
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(settled).toBe(false)
    notifyHost(callback, undefined)
    expect(calls).toBe(1)
    pause.resolve()
    await drain
    expect(output).not.toHaveBeenCalled()
  })

  test('preserves receiver, reused callable identity and synchronous results without counting a wrapper twice', async () => {
    const boundary = createHostBoundary()
    class Port {
      #value = 7
      read() {
        return this.#value
      }
    }
    const port = new Port()
    const wrapped = boundary.wrap(port)
    expect(wrapped.read()).toBe(7)
    expect(wrapped.read).toBe(wrapped.read)
    expect(boundary.wrap(wrapped)).toBe(wrapped)
    let calls = 0
    const shared = () => {
      calls++
      return 9
    }
    const aliases = boundary.wrap({ first: shared, second: shared })
    expect(aliases.first).toBe(aliases.second)
    expect(aliases.first()).toBe(9)
    expect(calls).toBe(1)
    boundary.close()
    await boundary.drained(Promise.resolve())
    expect(() => wrapped.read()).toThrow(PeerDisposedError)
  })

  test('settles synchronous throws, rejected promises and throwing or rejecting thenables', async () => {
    const syncBoundary = createHostBoundary()
    const syncError = new Error('sync')
    expect(() =>
      syncBoundary.wrap(() => {
        throw syncError
      })(),
    ).toThrow(syncError)
    syncBoundary.close()
    await syncBoundary.drained(Promise.resolve())
    for (const action of [
      () => {
        throw new Error('sync')
      },
      () => Promise.reject(new Error('promise')),
      () => ({
        // biome-ignore lint/suspicious/noThenProperty: Exercise thenable settlement.
        then() {
          throw new Error('then throws')
        },
      }),
      () => ({
        // biome-ignore lint/suspicious/noThenProperty: Exercise thenable rejection.
        then(_resolve: unknown, reject: (error: Error) => void) {
          reject(new Error('then rejects'))
        },
      }),
    ]) {
      const boundary = createHostBoundary()
      let rejected = false
      try {
        await (boundary.wrap(action)() as unknown)
      } catch (error) {
        rejected = true
        expect(error).toBeInstanceOf(Error)
      }
      expect(rejected).toBe(true)
      boundary.close()
      await boundary.drained(Promise.reject(new Error('teardown')))
    }
  })

  test('never inspects or wraps ordinary byte, token, schema or callable-bearing data', async () => {
    const boundary = createHostBoundary()
    const bytes = new Uint8Array([1, 2])
    const identity = createSigningIdentity({ privateKey: new Uint8Array(32).fill(0x75) })
    const token = await identity.signToken({ payload: { sub: identity.id } })
    const schema = { 'chat/echo': { type: 'request', param: { type: 'object' } } }
    let inspections = 0
    const values = [bytes, token, schema, { validate: () => true }].map(
      (value) =>
        new Proxy(value, {
          ownKeys(target) {
            inspections++
            return Reflect.ownKeys(target)
          },
          getOwnPropertyDescriptor(target, key) {
            inspections++
            return Reflect.getOwnPropertyDescriptor(target, key)
          },
        }),
    )
    for (const data of values) {
      const view = boundary.wrap({ data, read: () => data, readAsync: async () => data })
      expect(view.data).toBe(data)
      expect(view.read()).toBe(data)
      expect(await view.readAsync()).toBe(data)
    }
    expect(inspections).toBe(0)
  })

  test('supports frozen host objects and accessor-defined callables with their original receiver', async () => {
    const boundary = createHostBoundary()
    let getterCalls = 0
    const port = Object.freeze({
      value: 7,
      get read() {
        getterCalls++
        return function (this: { value: number }) {
          return this.value
        }
      },
      plain() {
        return this.value
      },
    })
    const wrapped = boundary.wrap(port)
    expect(wrapped.plain()).toBe(7)
    expect(wrapped.read()).toBe(7)
    boundary.close()
    await boundary.drained(Promise.resolve())
    const before = getterCalls
    expect(() => wrapped.read()).toThrow(PeerDisposedError)
    expect(getterCalls).toBe(before)
  })

  test('observes an abandoned rejecting callback while preserving its rejection for callers', async () => {
    const error = new Error('observer failed')
    const unhandled = vi.fn()
    process.on('unhandledRejection', unhandled)
    try {
      const boundary = createHostBoundary()
      const callback = boundary.wrap(async () => {
        throw error
      })
      callback()
      boundary.close()
      await boundary.drained(Promise.resolve())
      await setTimeout(0)
      expect(unhandled).not.toHaveBeenCalled()
      const live = createHostBoundary()
      await expect(
        live.wrap(async () => {
          throw error
        })(),
      ).rejects.toBe(error)
    } finally {
      process.off('unhandledRejection', unhandled)
    }
  })

  test('requires close and waits for teardown without starting disposal', async () => {
    const boundary = createHostBoundary()
    await expect(boundary.drained(Promise.resolve())).rejects.toThrow('closed')
    const teardown = Promise.withResolvers<void>()
    boundary.close()
    let settled = false
    const drain = boundary.drained(teardown.promise).then(() => {
      settled = true
    })
    await Promise.resolve()
    expect(settled).toBe(false)
    teardown.resolve()
    await drain
  })
})

test('a closed recovery boundary refuses signing and discard while raw cleanup runs', async () => {
  const boundary = createHostBoundary()
  const onDiscarded = vi.fn()
  const raw: PendingRecovery = {
    epoch: 1,
    commit: new Uint8Array([1]),
    delegated: null,
    signRotation: async () => {
      throw new Error('Missing delegation')
    },
    onDiscarded,
    markBindingUnusable: () => {},
    confirmationKey: async () => new Uint8Array(32),
    judgeVerdict: async () => 'advisory',
    onAccepted: async () => {},
  }
  const wrapped = wrapPendingRecovery(boundary, raw)
  boundary.close()
  expect(() =>
    wrapped.signRotation({
      chainID: new Uint8Array(32),
      committerDID: 'did:key:rejoiner',
      commitTopic: 'A'.repeat(43),
      expectedHead: null,
      publishID: 'recovery',
    }),
  ).toThrow(PeerDisposedError)
  expect(() => wrapped.onDiscarded()).toThrow(PeerDisposedError)
  boundary.cleanup(() => raw.onDiscarded())
  expect(onDiscarded).toHaveBeenCalledOnce()
})

test.each([
  ['registrationStore', 'get'],
  ['registrationStore', 'put'],
  ['registrationStore', 'clear'],
  ['adoptionObligations', 'put'],
  ['adoptionObligations', 'list'],
  ['adoptionObligations', 'clear'],
  ['controllerSigner', 'controllerKey'],
  ['controllerSigner', 'signController'],
  ['crypto', 'hubAnchor'],
  ['crypto', 'hubEpochKey'],
  ['crypto', 'signHubProof'],
  ['crypto', 'signHubDelegation'],
  ['mls', 'hubAnchor'],
  ['mls', 'hubController'],
])('drains new host member %s.%s even after its caller stops waiting', async (field, method) => {
  const boundary = createHostBoundary()
  const release = Promise.withResolvers<void>()
  const effect = vi.fn()
  const port = {
    [method]: async () => {
      effect()
      await release.promise
      throw new Error('lost response after effect')
    },
  }
  const selected = wrapPeerHost(boundary, { [field]: port })
  const work = selected[field]?.[method]?.()
  boundary.close()
  let drained = false
  const drain = boundary.drained(Promise.resolve()).then(() => {
    drained = true
  })
  await Promise.resolve()
  expect(drained).toBe(false)
  expect(effect).toHaveBeenCalledOnce()
  release.resolve()
  await expect(work).rejects.toThrow('lost response after effect')
  await drain
  expect(() => selected[field]?.[method]?.()).toThrow(PeerDisposedError)
})

test('anchored hub boundary drains started chain, pacer, receive close and gate work without disposing a shared hub', async () => {
  const { wrapAnchoredHub } = await import('../src/host-boundary.js')
  const { FakeHub } = await import('@kumiai/rpc-testing')
  const fake = new FakeHub()
  const boundary = createHostBoundary()
  const release = Promise.withResolvers<void>()
  const dispose = vi.fn()
  const chain = {
    audience: 'did:key:hub',
    info: async () => {
      await release.promise
      throw new Error('held lookup')
    },
    register: async () => {
      throw new Error('unexpected register')
    },
    prove: async () => {
      throw new Error('unexpected prove')
    },
    bind: async () => {
      throw new Error('unexpected bind')
    },
    control: async () => {
      throw new Error('unexpected control')
    },
  }
  const close = vi.fn(async () => {
    await release.promise
    return { done: true as const, value: undefined }
  })
  const raw = {
    chain,
    dispose,
    connectionGate: {
      expectedStoreID: 'store',
      ready: async () => {
        await release.promise
      },
      drained: async () => {},
    },
    publish: async () => {
      await release.promise
      return { sequenceID: '1' }
    },
    subscribe: (params: Parameters<typeof fake.subscribe>[0]) => fake.subscribe(params),
    fetchTopic: (params: Parameters<typeof fake.fetchTopic>[0]) => fake.fetchTopic(params),
    receive: () => ({
      [Symbol.asyncIterator]: () => ({
        next: async () => {
          await release.promise
          return { done: true as const, value: undefined }
        },
        return: close,
      }),
    }),
  }
  const hub = wrapAnchoredHub(boundary, raw)
  const selectedChain = hub.chain
  const selectedGate = hub.connectionGate
  if (selectedChain == null || selectedGate == null) throw new Error('Missing hub capability')
  const started: Array<Promise<unknown>> = [
    selectedChain.info({ chainID: 'chain' }).catch(() => {}),
    hub.publish({ senderDID: 'alice', topicID: 'topic', payload: new Uint8Array() }),
    selectedGate.ready(),
  ]
  const iterator = hub.receive({ subscriberDID: 'alice' })[Symbol.asyncIterator]()
  started.push(iterator.next())
  boundary.close()
  const closing = iterator.return?.()
  let settled = false
  const drain = boundary.drained(Promise.resolve()).then(() => {
    settled = true
  })
  await Promise.resolve()
  expect(settled).toBe(false)
  expect(() => selectedChain.prove({ proof: new Uint8Array() })).toThrow(PeerDisposedError)
  release.resolve()
  await Promise.all(started)
  await closing
  await drain
  expect(close).toHaveBeenCalledOnce()
  expect(dispose).not.toHaveBeenCalled()
})

test('anchored hub proof factories drain independently of a cancelled request and refuse late invocation', async () => {
  const { wrapAnchoredHub } = await import('../src/host-boundary.js')
  const { FakeHub } = await import('@kumiai/rpc-testing')
  const raw = new FakeHub()
  const boundary = createHostBoundary()
  const release = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  let retained: (() => Promise<string>) | undefined
  const rawPublish = raw.publish
  raw.publish = async (params) => {
    retained = params.proof
    void retained?.()
    throw new Error('cancelled while proof still running')
  }
  const hub = wrapAnchoredHub(boundary, raw)
  await expect(
    hub.publish({
      senderDID: 'alice',
      topicID: 'topic',
      payload: new Uint8Array(),
      proof: async () => {
        entered.resolve()
        await release.promise
        return 'signed'
      },
    }),
  ).rejects.toThrow('cancelled')
  await entered.promise
  boundary.close()
  let settled = false
  const draining = boundary.drained(Promise.resolve()).then(() => {
    settled = true
  })
  await Promise.resolve()
  expect(settled).toBe(false)
  expect(() => retained?.()).toThrow(PeerDisposedError)
  release.resolve()
  await draining
  raw.publish = rawPublish
})

test('anchored hub unsubscription remains tracked cleanup after the boundary closes', async () => {
  const { wrapAnchoredHub } = await import('../src/host-boundary.js')
  const { FakeHub } = await import('@kumiai/rpc-testing')
  const raw = new FakeHub()
  const boundary = createHostBoundary()
  const hub = wrapAnchoredHub(boundary, raw)
  await hub.subscribe({ subscriberDID: 'alice', topicID: 'topic' })
  expect(raw.subscriberCount('topic')).toBe(1)
  boundary.close()
  await hub.unsubscribe?.({ subscriberDID: 'alice', topicID: 'topic' })
  await boundary.drained(Promise.resolve())
  expect(raw.subscriberCount('topic')).toBe(0)
})

test('drain rechecks cleanup started after its idle wake', async () => {
  const boundary = createHostBoundary()
  const first = Promise.withResolvers<void>()
  const second = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  const work = boundary.wrap(() => first.promise)()
  boundary.close()
  let settled = false
  const drain = boundary.drained(Promise.resolve()).then(() => {
    settled = true
  })
  await Promise.resolve()
  const continuation = work.then(() =>
    boundary.cleanup(async () => {
      entered.resolve()
      await second.promise
    }),
  )
  first.resolve()
  await entered.promise
  await Promise.resolve()
  await Promise.resolve()
  expect(settled).toBe(false)
  second.resolve()
  await continuation
  await drain
  expect(settled).toBe(true)
})
