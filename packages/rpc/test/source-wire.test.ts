import { encodeEventFrame } from '@kumiai/broadcast'
import { describe, expect, test, vi } from 'vitest'

import { createHubMux } from '../src/hub-mux.js'
import { createGroupPeer } from '../src/peer.js'
import { createMemoryAnchorStore } from './fixtures/anchor.js'
import { createMemoryAppCursorStore } from './fixtures/app-cursor.js'
import { memoryApplicationPorts } from './fixtures/app-publication.js'
import { createFakeCrypto, createTestCompletion } from './fixtures/fake-crypto.js'
import { FakeHub } from './fixtures/fake-hub.js'
import { createMemoryGroupMLS } from './fixtures/memory-group-mls.js'
import { memoryOperationHost } from './fixtures/peer.js'

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => {
    resolve = r
  })
  return { promise, resolve }
}

function authority() {
  let reason: Error | undefined
  const listeners = new Set<(error: Error) => void>()
  const gate = Object.freeze({
    binding: Object.freeze({
      key: Object.freeze({ groupID: 'wire', incarnation: 1 }),
      generation: 1,
    }),
    assertInvocation() {
      if (reason) throw reason
    },
    onRevoked(listener: (error: Error) => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  })
  return {
    gate,
    close(error: Error) {
      reason = error
      for (const listener of listeners) listener(error)
    },
  }
}

describe('source wire admission', () => {
  test('deferred wire refuses before terminal proof', async () => {
    const a = authority()
    const hub = new FakeHub()
    const ready = deferred()
    const subscribe = hub.subscribe.bind(hub)
    vi.spyOn(hub, 'subscribe').mockImplementation(async (...args) => {
      await ready.promise
      return subscribe(...args)
    })
    const fetch = vi.spyOn(hub, 'fetchTopic')
    const publish = vi.spyOn(hub, 'publish')
    const mux = createHubMux({ hub, localDID: 'local', sourceWire: a.gate })
    mux.retainTopic('topic')
    const fetching = mux.fetchTopic({ topicID: 'topic' }).catch((e: unknown) => e)
    const terminal = new Error('terminal submitted; proof pending')
    try {
      a.close(terminal)
      ready.resolve()
      const fetched = await fetching
      const published = await mux
        .publish({ topicID: 'topic', payload: new Uint8Array() })
        .catch((error: unknown) => error)
      expect(fetch, 'closed deferred fetch never invokes transport').toHaveBeenCalledTimes(0)
      expect(publish, 'closed publish never invokes transport').toHaveBeenCalledTimes(0)
      expect(fetched).toBe(terminal)
      expect(published).toBe(terminal)
    } finally {
      ready.resolve()
      await mux.dispose()
    }
  })

  test('old wire gate stays revoked after rollback and readmission', async () => {
    const old = authority()
    const hub = new FakeHub()
    const params = { hub, localDID: 'local', sourceWire: old.gate }
    const mux = createHubMux(params)
    const payload = new Uint8Array([1])
    await mux.publish({ topicID: 'topic', payload })
    const error = new Error('superseded')
    old.close(error)
    params.sourceWire = authority().gate
    const fresh = createHubMux(params)
    try {
      await fresh.publish({ topicID: 'topic', payload })
      await expect(mux.publish({ topicID: 'topic', payload })).rejects.toBe(error)
      await expect(
        mux.mailbox.publish({ senderDID: 'local', topicID: 'topic', payload }),
      ).rejects.toBe(error)
      await expect(mux.bus.publish('topic', payload)).rejects.toBe(error)
    } finally {
      await mux.dispose()
      await fresh.dispose()
    }
  })

  test('submitted transport can settle without authorising follow-up', async () => {
    const a = authority()
    const hub = new FakeHub()
    const response = deferred()
    const entered = deferred()
    const publish = hub.publish.bind(hub)
    vi.spyOn(hub, 'publish').mockImplementation(async (params) => {
      entered.resolve()
      await response.promise
      return publish(params)
    })
    const mux = createHubMux({ hub, localDID: 'local', sourceWire: a.gate })
    const submitted = mux.publish({ topicID: 'topic', payload: new Uint8Array() })
    try {
      await entered.promise
      const error = new Error('closed')
      a.close(error)
      response.resolve()
      expect(await submitted).toHaveProperty('sequenceID')
      await expect(mux.fetchTopic({ topicID: 'topic' })).rejects.toBe(error)
    } finally {
      response.resolve()
      await mux.dispose()
    }
  })

  test('peer reports revocation to its owner', async () => {
    const a = authority()
    const hub = new FakeHub()
    const notices: Array<unknown> = []
    const crypto = createFakeCrypto({ epoch: 1, localDID: 'local' })
    const peer = createGroupPeer({
      hub,
      sourceWire: a.gate,
      onSourceRevoked: (error) => {
        notices.push(error)
      },
      completion: createTestCompletion(),
      crypto,
      localDID: 'local',
      protocols: {
        chat: {
          posted: { type: 'event', data: { type: 'object' } },
          echo: { type: 'request', param: { type: 'object' }, result: { type: 'object' } },
        },
      },
      handlers: { chat: {} as never },
    })
    const error = new Error('displaced')
    try {
      await peer.resync()
      await peer.protocol('chat').dispatch('posted', { data: {} })
      expect(crypto.starts.wrap).toBe(1)
      const client = await peer.protocol('chat').to('remote')
      const starts = crypto.starts
      const exports = vi.spyOn(crypto, 'exportSecret')
      const publish = vi.spyOn(hub, 'publish')
      const fetch = vi.spyOn(hub, 'fetchTopic')
      a.close(error)
      expect(notices).toEqual([error])
      await expect(peer.protocol('chat').dispatch('posted', { data: {} })).rejects.toBe(error)
      expect(crypto.starts, 'revoked peer starts no additional source crypto').toEqual(starts)
      await expect(client.request('echo', { param: {} })).rejects.toBe(error)
      await expect(peer.resync()).rejects.toBe(error)
      await expect(peer.protocol('chat').to('remote')).rejects.toBe(error)
      peer.reauthorize()
      await peer.retryAppDelivery()
      expect(await peer.outcomes()).toEqual([])
      expect(await peer.replay()).toEqual({})
      await peer.ack('saved-outcome')
      expect(exports, 'revoked continuations derive no new source secrets').toHaveBeenCalledTimes(0)
      expect(crypto.starts, 'retained client starts no additional source crypto').toEqual(starts)
      expect(publish).toHaveBeenCalledTimes(0)
      expect(fetch).toHaveBeenCalledTimes(0)
    } finally {
      await peer.dispose()
    }
  })
})

test.each(['fetchTopic', 'publish'] as const)(
  'transport getter cannot close admission after the %s check',
  async (method) => {
    const a = authority()
    const hub = new FakeHub()
    const mux = createHubMux({ hub, localDID: 'local', sourceWire: a.gate })
    await mux.publish({ topicID: 'topic', payload: new Uint8Array() })
    let invocations = 0
    const error = new Error('closed by transport getter')
    const original = hub[method].bind(hub)
    Object.defineProperty(hub, method, {
      get() {
        a.close(error)
        return (...args: Array<unknown>) => {
          invocations++
          return Reflect.apply(original, hub, args)
        }
      },
    })
    try {
      const result = await (method === 'publish'
        ? mux.publish({ topicID: 'topic', payload: new Uint8Array() })
        : mux.fetchTopic({ topicID: 'topic' })
      ).catch((error: unknown) => error)
      expect(invocations, 'closed transport starts no effect').toBe(0)
      expect(result).toBe(error)
    } finally {
      await mux.dispose()
    }
  },
)

test('standalone hosts expose admission without handing RPC revocation control', async () => {
  const { createMemorySourceWire } = await import('@kumiai/rpc-conformance')
  const gate = createMemorySourceWire()
  expect(Reflect.get(gate, 'revoke')).toBeUndefined()
  expect(Reflect.get(gate, 'reopen')).toBeUndefined()
  expect(() => gate.assertInvocation()).not.toThrow()
})

test('provisional source revocation retains unpublished outbox records', async () => {
  vi.useFakeTimers()
  const a = authority()
  const crypto = createFakeCrypto({ epoch: 1, localDID: 'local' })
  const mls = createMemoryGroupMLS({ epoch: 1, localDID: 'local', members: ['local'] })
  const application = memoryApplicationPorts(mls, crypto)
  const entry = {
    seq: 1,
    protocol: 'chat',
    prc: 'posted',
    data: encodeEventFrame('posted', {}),
    lastAttempt: null,
    status: 'accepted' as const,
  }
  await application.appOutbox.put(entry)
  const peer = createGroupPeer({
    sourceWire: a.gate,
    completion: createTestCompletion(mls.control().key),
    ...application,
    appOutboxLimit: 16,
    hub: new FakeHub(),
    crypto,
    mls,
    anchorStore: createMemoryAnchorStore({ backing: mls.anchorStore() }),
    appCursorStore: createMemoryAppCursorStore(),
    ...memoryOperationHost(mls),
    localDID: 'local',
    protocols: {},
    handlers: {},
  })
  try {
    await peer.resync()
    a.close(new Error('closing outcome unknown'))
    await vi.advanceTimersByTimeAsync(1000)
    expect(await application.appOutbox.list(), 'closure is not terminal commit proof').toEqual([
      entry,
    ])
    vi.spyOn(mls, 'sendAdmission').mockReturnValue({
      epoch: 1,
      admissible: false,
      reason: 'terminal',
    })
    await vi.advanceTimersByTimeAsync(60000)
    expect(
      await application.appOutbox.list(),
      'proven terminal clearing stays source-free',
    ).toEqual([])
  } finally {
    await peer.dispose()
    vi.useRealTimers()
  }
})
