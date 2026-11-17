import { encodeEventFrame } from '@kumiai/broadcast'
import { createPendingDrainDouble } from '@kumiai/rpc-conformance'
import { describe, expect, test, vi } from 'vitest'

import type { ControlChanges } from '../src/control/types.js'
import { bindControlBatch, publicControlSnapshot } from '../src/control-batch.js'
import { decodeHandshakeFrame, HANDSHAKE_KIND } from '../src/handshake.js'
import { createHubMux } from '../src/hub-mux.js'
import { commitTopic } from '../src/topic.js'
import { createMemoryAnchorStore } from './fixtures/anchor.js'
import { createMemoryAppCursorStore } from './fixtures/app-cursor.js'
import { memoryApplicationPorts } from './fixtures/app-publication.js'
import {
  completeTestRecord,
  createFakeCrypto,
  createTestCompletion,
} from './fixtures/fake-crypto.js'
import { FakeHub } from './fixtures/fake-hub.js'
import { createMemoryGroupMLS } from './fixtures/memory-group-mls.js'
import { openedDeliveryContext } from './fixtures/opened-delivery.js'
import { makeMLSPeer, memoryOperationHost } from './fixtures/peer.js'
import { createVersionedGroupPeer as createGroupPeer } from './fixtures/versioned-peer.js'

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
    assertRequest(_request: object) {
      this.assertInvocation()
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
      await expect(mux.bus.publish({ topicID: 'topic', payload })).rejects.toBe(error)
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
      a.close(new Error('later teardown'))
      expect(notices, 'only the first revocation is reported').toEqual([error])
      await expect(peer.protocol('chat').dispatch('posted', { data: {} })).rejects.toBe(error)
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
    data: encodeEventFrame({ prc: 'posted', data: {} }),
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

test('buffered control settlement after revocation has no unhandled rejection', async () => {
  const a = authority()
  const hub = new FakeHub()
  const secret = new Uint8Array(32).fill(73)
  const mls = createMemoryGroupMLS({ epoch: 1, localDID: 'local', recoverySecret: secret })
  const crypto = createFakeCrypto({ epoch: 1, localDID: 'local' })
  const host = memoryOperationHost(mls)
  const entered = deferred()
  const release = deferred()
  const unhandled: Array<unknown> = []
  const onUnhandled = (error: unknown) => unhandled.push(error)
  process.on('unhandledRejection', onUnhandled)
  let runs = 0
  bindControlBatch(mls, {
    key: host.control.key,
    async run(work) {
      runs++
      const changes: Array<{ value: ControlChanges; id: string }> = []
      const snapshot = publicControlSnapshot(await host.control.load())
      const unexpected = async (): Promise<never> => {
        throw new Error('Unexpected private work')
      }
      const value = await work.prepare({
        source: await mls.readRecoverySource(),
        control: () => snapshot,
        anchor: () => null,
        readEpoch: mls.readEpoch,
        isLedgerComplete: mls.isLedgerComplete,
        readCommitHeader: unexpected,
        rosterEntries: unexpected,
        exportSecret: unexpected,
        validation: host.validation,
        prepareOwn: unexpected,
        prepareCommit: unexpected,
        consumeOwnOccurrence: unexpected,
        stageControl: (value, id) => {
          changes.push({ value, id })
        },
        stageAnchor: () => {
          throw new Error('Unexpected anchor')
        },
      })
      for (const change of changes) await host.control.apply(change.value, change.id)
      entered.resolve()
      await release.promise
      return {
        value,
        epoch: 1,
        control: publicControlSnapshot(await host.control.load()),
        anchor: null,
      }
    },
  })
  const peer = createGroupPeer({
    sourceWire: a.gate,
    hub,
    crypto,
    mls,
    ...host,
    completion: createTestCompletion(host.control.key),
    ...memoryApplicationPorts(mls, crypto),
    appOutboxLimit: 16,
    anchorStore: createMemoryAnchorStore({ backing: mls.anchorStore() }),
    appCursorStore: createMemoryAppCursorStore(),
    localDID: 'local',
    protocols: {},
    handlers: {},
  })
  try {
    await peer.outcomes()
    const releaseFetch = deferred()
    const fetch = hub.fetchTopic.bind(hub)
    vi.spyOn(hub, 'fetchTopic').mockImplementation(async (input) => {
      await releaseFetch.promise
      return fetch(input)
    })
    for (let i = 0; i < 2; i++)
      await hub.publish({
        topicID: commitTopic(secret),
        senderDID: 'other',
        payload: new Uint8Array([255]),
        retain: 'log',
      })
    releaseFetch.resolve()
    await entered.promise
    expect((await host.control.load()).cursor?.position).not.toBeNull()
    a.close(new Error('provisional closure'))
    release.resolve()
    await peer.outcomes()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(unhandled, 'settled control continuation handles revocation').toEqual([])
    expect(runs, 'no next buffered occurrence starts').toBe(1)
  } finally {
    release.resolve()
    await peer.dispose()
    process.off('unhandledRejection', onUnhandled)
  }
})

test.each([
  'saved plaintext',
  'terminal outbox',
  'terminal empty pending',
  'retry before anchor settles',
  'initial source read',
] as const)('startup revocation preserves source-free completion: %s', async (mode) => {
  vi.useFakeTimers()
  const a = authority()
  const hub = new FakeHub()
  const crypto = createFakeCrypto({ epoch: 1, localDID: 'local' })
  const mls = createMemoryGroupMLS({ epoch: 1, localDID: 'local' })
  const host = memoryOperationHost(mls)
  const application = memoryApplicationPorts(mls, crypto)
  const record = completeTestRecord(
    {
      frame: { id: 'saved', protocol: 'chat', topicID: 'old-topic', segment: 1, position: 'Z' },
      payload: encodeEventFrame({ prc: 'posted', data: {} }),
      senderDID: 'other',
    },
    host.control.key,
    'posted',
    1,
  )
  const pending = mode === 'terminal empty pending' ? [] : [record]
  const provisional =
    mode === 'saved plaintext' ||
    mode === 'retry before anchor settles' ||
    mode === 'initial source read'
  if (provisional)
    pending.push({ ...record, frame: { ...record.frame, id: 'saved-earlier', position: 'Y' } })
  const list = vi.fn(async () => [...pending])
  crypto.pending = {
    ...createPendingDrainDouble(),
    list,
    complete: async (id) => {
      const index = pending.findIndex((record) => record.frame.id === id)
      if (index !== -1) pending.splice(index, 1)
    },
  }
  const seen: Array<string> = []
  const handler = vi.fn(async (ctx: { frame?: { position: string } }) => {
    if (ctx.frame === undefined) throw new Error('Missing saved frame reference')
    seen.push(ctx.frame.position)
  })
  await application.appOutbox.put({
    seq: 1,
    protocol: 'chat',
    prc: 'posted',
    data: encodeEventFrame({ prc: 'posted', data: {} }),
    lastAttempt: null,
    status: 'accepted',
  })
  const anchor = createMemoryAnchorStore({ backing: mls.anchorStore() })
  const entered = deferred()
  const release = deferred()
  const load = anchor.load.bind(anchor)
  const closure = new Error('startup closure unknown')
  if (mode === 'initial source read') {
    vi.spyOn(mls, 'readEpoch').mockImplementationOnce(async () => {
      entered.resolve()
      await release.promise
      throw closure
    })
  } else {
    vi.spyOn(anchor, 'load').mockImplementation(async () => {
      entered.resolve()
      await release.promise
      return load()
    })
  }
  const peer = createGroupPeer({
    sourceWire: a.gate,
    hub,
    crypto,
    mls,
    ...host,
    ...application,
    appOutboxLimit: 16,
    anchorStore: anchor,
    completion: createTestCompletion(host.control.key, crypto.pending),
    openedDeliveryContext,
    appCursorStore: createMemoryAppCursorStore(),
    localDID: 'local',
    protocols: { chat: { posted: { type: 'event', retain: 'log', data: { type: 'object' } } } },
    handlers: { chat: { posted: handler } },
  })
  try {
    await entered.promise
    const reads = vi.spyOn(mls, 'readEpoch').mockClear()
    const exports = vi.spyOn(crypto, 'exportSecret')
    const publish = vi.spyOn(hub, 'publish')
    const fetch = vi.spyOn(hub, 'fetchTopic')
    a.close(closure)
    if (mode === 'retry before anchor settles') {
      await peer.retryAppDelivery()
      await vi.advanceTimersByTimeAsync(0)
      expect(list, 'retry restores without waiting for source startup').toHaveBeenCalledOnce()
      // user ruling 2026-11-14: a retry cannot grant plaintext-only order before commit.
      expect(handler, 'parked startup keeps unproven plaintext held').not.toHaveBeenCalled()
      expect(pending).toHaveLength(2)
    }
    release.resolve()
    await peer.outcomes()
    expect(
      list,
      'revoked readiness restores records before a retry can help',
    ).toHaveBeenCalledOnce()
    await peer.retryAppDelivery()
    await vi.advanceTimersByTimeAsync(0)
    if (provisional) {
      expect(list, 'revoked startup restores saved records').toHaveBeenCalled()
      // user ruling 2026-11-14: all three parked-startup rows wait for committed terminal proof.
      expect(handler, 'uncommitted startup keeps saved plaintext held').not.toHaveBeenCalled()
      expect(pending).toHaveLength(2)
      expect(
        await application.appOutbox.list(),
        'provisional closure retains acceptance',
      ).toHaveLength(1)
    }
    vi.spyOn(mls, 'sendAdmission').mockReturnValue({
      epoch: 1,
      admissible: false,
      reason: 'terminal',
    })
    await vi.waitFor(
      async () => {
        expect(
          await application.appOutbox.list(),
          'terminal completion starts after revoked startup',
        ).toEqual([])
      },
      { timeout: 120000 },
    )
    expect(handler, 'saved plaintext drains before terminal clearing').toHaveBeenCalledTimes(
      mode === 'terminal empty pending' ? 0 : provisional ? 2 : 1,
    )
    expect(pending).toEqual([])
    if (provisional) expect(seen, 'committed plaintext uses position order').toEqual(['Y', 'Z'])
    expect(reads).not.toHaveBeenCalled()
    expect(exports).not.toHaveBeenCalled()
    expect(publish).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
  } finally {
    release.resolve()
    await peer.dispose()
    vi.useRealTimers()
  }
})

test('revoked nonterminal outcome acknowledgement is storage-only', async () => {
  const a = authority()
  const crypto = createFakeCrypto({ epoch: 1, localDID: 'local' })
  const mls = createMemoryGroupMLS({ epoch: 1, localDID: 'local' })
  const host = memoryOperationHost(mls)
  const peer = createGroupPeer({
    sourceWire: a.gate,
    hub: new FakeHub(),
    crypto,
    mls,
    ...host,
    ...memoryApplicationPorts(mls, crypto),
    appOutboxLimit: 16,
    anchorStore: createMemoryAnchorStore({ backing: mls.anchorStore() }),
    appCursorStore: createMemoryAppCursorStore(),
    completion: createTestCompletion(host.control.key),
    localDID: 'local',
    protocols: {},
    handlers: {},
  })
  try {
    await peer.outcomes()
    await host.control.apply(
      { putOutcomes: [{ id: 'saved', opID: null, at: 1, kind: 'unknown' }] },
      'save',
    )
    const reads = vi.spyOn(mls, 'readEpoch')
    a.close(new Error('ack closure'))
    await expect(peer.ack('saved'), 'ack settles after its deletion').resolves.toBeUndefined()
    expect((await host.control.load()).outcomes).toEqual([])
    expect(reads, 'storage acknowledgement never reads source epoch').not.toHaveBeenCalled()
  } finally {
    await peer.dispose()
  }
})

test('revoked saved recovery acknowledgement releases and zeros the owned key', async () => {
  const a = authority()
  const hub = new FakeHub()
  const secret = new Uint8Array(32).fill(89)
  const members = ['alice', 'bob']
  const bob = makeMLSPeer(hub, 'bob', secret, { epoch: 2, members })
  const mls = createMemoryGroupMLS({ epoch: 1, localDID: 'alice', recoverySecret: secret, members })
  const keys: Array<Uint8Array> = []
  const create = mls.createRecoveryRequest.bind(mls)
  vi.spyOn(mls, 'createRecoveryRequest').mockImplementation(async (...args) => {
    const result = await create(...args)
    keys.push(result.requestKey)
    return result
  })
  const retire = vi.spyOn(mls, 'releaseRecoveryRequest')
  const alice = makeMLSPeer(hub, 'alice', secret, { mls, members, sourceWire: a.gate })
  const entered = deferred()
  const release = deferred()
  const publish = hub.publish.bind(hub)
  vi.spyOn(hub, 'publish').mockImplementation(async (input) => {
    if (
      input.senderDID === 'alice' &&
      input.topicID === commitTopic(secret) &&
      input.retain === 'log'
    ) {
      entered.resolve()
      await release.promise
    }
    return publish(input)
  })
  const recovery = alice.peer.recover().catch((error: unknown) => error)
  try {
    await entered.promise
    const saved = (await alice.control.load()).rejoin
    if (saved === null) throw new Error('Missing saved recovery')
    expect(keys).toHaveLength(1)
    const key = keys[0]
    if (key === undefined) throw new Error('Missing owned request key')
    expect(
      key.some((byte) => byte !== 0),
      'live recovery owns key material',
    ).toBe(true)
    a.close(new Error('publication closure'))
    await alice.control.apply(
      { deleteRejoin: true, putOutcomes: [{ id: 'ack', opID: null, at: 1, kind: 'unknown' }] },
      'delete-recovery',
    )
    await expect(
      alice.peer.ack('ack'),
      'completion acknowledgement bypasses source gate',
    ).resolves.toBeUndefined()
    expect(retire, 'saved request retires after its record disappears').toHaveBeenCalledOnce()
    expect(key, 'owned key is zeroed after retirement').toEqual(new Uint8Array(key.length))
    expect((await alice.control.load()).outcomes).toEqual([])
  } finally {
    release.resolve()
    await recovery
    await Promise.all([alice.peer.dispose(), bob.peer.dispose()])
    await Promise.all([alice.peer.drained(), bob.peer.drained()])
  }
})

test('crypto getter revocation refuses the raw source primitive', async () => {
  const a = authority()
  const crypto = createFakeCrypto({ epoch: 1, localDID: 'local' })
  const peer = createGroupPeer({
    sourceWire: a.gate,
    hub: new FakeHub(),
    crypto,
    completion: createTestCompletion(),
    localDID: 'local',
    protocols: { chat: { posted: { type: 'event', data: { type: 'object' } } } },
    handlers: { chat: {} as never },
  })
  try {
    await peer.protocol('chat').dispatch('posted', { data: {} })
    expect(crypto.starts.wrap, 'live primitive calibration').toBe(1)
    const wrap = crypto.wrap.bind(crypto)
    const error = new Error('closed by crypto getter')
    Object.defineProperty(crypto, 'wrap', {
      get() {
        a.close(error)
        return wrap
      },
    })
    const result = await peer
      .protocol('chat')
      .dispatch('posted', { data: {} })
      .catch((error: unknown) => error)
    expect(crypto.starts.wrap, 'closed getter cannot start raw crypto').toBe(1)
    expect(result).toBe(error)
  } finally {
    await peer.dispose()
  }
})

test.each(['ledger gather', 'captured candidate', 'legacy candidate'] as const)(
  'revocation retires the outstanding %s request without source admission',
  async (mode) => {
    const a = authority()
    const hub = new FakeHub()
    const secret = new Uint8Array(32).fill(92)
    const members = ['alice', 'bob']
    const mls = createMemoryGroupMLS({
      epoch: 1,
      localDID: 'alice',
      recoverySecret: secret,
      members,
    })
    const bob =
      mode === 'ledger gather' ? undefined : makeMLSPeer(hub, 'bob', secret, { epoch: 2, members })
    if (mode === 'legacy candidate') mls.capturedRecovery = undefined
    const keys: Array<Uint8Array> = []
    const entered = deferred()
    const release = deferred()
    const create = mls.createRecoveryRequest.bind(mls)
    vi.spyOn(mls, 'createRecoveryRequest').mockImplementation(async (...args) => {
      const result = await create(...args)
      keys.push(result.requestKey)
      return result
    })
    const retire = vi.spyOn(mls, 'releaseRecoveryRequest')
    if (mode === 'ledger gather') {
      vi.spyOn(mls, 'isLedgerComplete').mockResolvedValue(false)
      const publish = hub.publish.bind(hub)
      vi.spyOn(hub, 'publish').mockImplementation(async (input) => {
        if (decodeHandshakeFrame(input.payload).kind === HANDSHAKE_KIND.ledgerRequest)
          entered.resolve()
        return publish(input)
      })
    } else {
      async function pauseCandidate<TResult>(candidate: Promise<TResult>): Promise<TResult> {
        const result = await candidate
        entered.resolve()
        await release.promise
        return result
      }
      const captured = mls.capturedRecovery
      if (captured === undefined) {
        const apply = mls.applyRecovery.bind(mls)
        vi.spyOn(mls, 'applyRecovery').mockImplementation((...args) =>
          pauseCandidate(apply(...args)),
        )
      } else {
        const apply = captured.applyRecovery.bind(captured)
        vi.spyOn(captured, 'applyRecovery').mockImplementation((...args) =>
          pauseCandidate(apply(...args)),
        )
      }
    }
    const alice = makeMLSPeer(hub, 'alice', secret, {
      mls,
      members,
      sourceWire: a.gate,
      recovery: { timeoutMs: 1000, deadlineMs: 5000, getDelayMs: () => 0 },
    })
    if (bob !== undefined) await Promise.all([alice.peer.replay(), bob.peer.replay()])
    const work = (mode === 'ledger gather' ? alice.peer.replay() : alice.peer.recover()).catch(
      (error: unknown) => error,
    )
    try {
      await entered.promise
      expect(
        keys[0]?.some((byte) => byte !== 0),
        'request owns private material',
      ).toBe(true)
      const closure = new Error('outstanding request revoked')
      a.close(closure)
      release.resolve()
      const result = await work
      if (mode !== 'ledger gather')
        expect(result, 'cleanup preserves the original refusal').toBe(closure)
      expect(retire, 'retirement bypasses revoked source admission').toHaveBeenCalledOnce()
      for (const key of keys)
        expect(key, 'outstanding private request is zeroed').toEqual(new Uint8Array(key.length))
      expect((await alice.control.load()).rejoin).toBeNull()
    } finally {
      release.resolve()
      await work
      await Promise.all([alice.peer.dispose(), bob?.peer.dispose()])
      await Promise.all([alice.peer.drained(), bob?.peer.drained()])
    }
  },
)

test('revoked recovery reconciliation retires its temporary request', async () => {
  const a = authority()
  const hub = new FakeHub()
  const secret = new Uint8Array(32).fill(93)
  const members = ['alice', 'bob']
  const bob = makeMLSPeer(hub, 'bob', secret, { epoch: 2, members })
  const mls = createMemoryGroupMLS({ epoch: 1, localDID: 'alice', recoverySecret: secret, members })
  const entered = deferred()
  const release = deferred()
  const keys: Array<Uint8Array> = []
  const create = mls.createRecoveryRequest.bind(mls)
  vi.spyOn(mls, 'createRecoveryRequest').mockImplementation(async (...args) => {
    const result = await create(...args)
    keys.push(result.requestKey)
    if (keys.length === 2) {
      entered.resolve()
      await release.promise
    }
    return result
  })
  const retire = vi.spyOn(mls, 'releaseRecoveryRequest')
  const alice = makeMLSPeer(hub, 'alice', secret, {
    mls,
    members,
    sourceWire: a.gate,
    recovery: { timeoutMs: 1000, deadlineMs: 5000, getDelayMs: () => 0 },
  })
  const publish = hub.publish.bind(hub)
  vi.spyOn(hub, 'publish').mockImplementation(async (input) => {
    if (
      input.senderDID === 'alice' &&
      input.topicID === commitTopic(secret) &&
      input.retain === 'log'
    )
      throw new Error('retain built candidate for reconciliation')
    return publish(input)
  })
  let work: Promise<unknown> | undefined
  try {
    await Promise.all([alice.peer.replay(), bob.peer.replay()])
    await alice.peer.recover().catch(() => {})
    expect((await alice.control.load()).rejoin?.stage).toBe('built')
    work = alice.peer.recover().catch((error: unknown) => error)
    await Promise.race([
      entered.promise,
      work.then((result) => {
        throw new Error(
          `Reconciliation did not start: ${JSON.stringify(result)}; requests=${keys.length}`,
        )
      }),
    ])
    expect(keys).toHaveLength(2)
    const closure = new Error('reconciliation revoked')
    a.close(closure)
    release.resolve()
    expect(await work, 'reconciliation interruption retains its established result').toMatchObject({
      advanced: false,
    })
    expect(retire, 'reconciliation retirement bypasses revoked source').toHaveBeenCalledOnce()
    const temporary = keys[1]
    expect(temporary, 'temporary reconciliation key is zeroed').toEqual(new Uint8Array(32))
    expect(
      keys[0]?.some((byte) => byte !== 0),
      'saved candidate retains its owned request',
    ).toBe(true)
  } finally {
    release.resolve()
    await work
    await Promise.all([alice.peer.dispose(), bob.peer.dispose()])
    await Promise.all([alice.peer.drained(), bob.peer.drained()])
  }
})
