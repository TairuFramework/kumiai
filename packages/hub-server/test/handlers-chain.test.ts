import { Client } from '@enkaku/client'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { encodePeer4, randomIdentity } from '@kokuin/token'
import type { HubKeyPair, HubStatement } from '@kumiai/hub-chain'
import {
  deriveChainID,
  deriveNodeID,
  digestSignedHubStatement,
  encodeSignedHubStatement,
  signHubStatement,
} from '@kumiai/hub-chain'
import type { FetchTopicParams, HubProtocol, HubStore } from '@kumiai/hub-protocol'
import { NodeUnknownError, openWakeHint, StaleViewError } from '@kumiai/hub-protocol'
import { createMemoryWakeRegistry } from '@kumiai/hub-wake'
import { p256 } from '@noble/curves/nist.js'
import { fromB64U, toB64, toB64U } from '@sozai/codec'
import { describe, expect, test, vi } from 'vitest'

import { createChainLayer } from '../src/chain.js'
import type { CreateHandlersParams, HubStoreErrorEvent } from '../src/handlers.js'
import { createHandlers } from '../src/handlers.js'
import { createHub } from '../src/hub.js'
import { createMemoryStore } from '../src/memoryStore.js'
import { HubClientRegistry } from '../src/registry.js'
import { createTopicPolicy } from '../src/topic-policy.js'
import type { WakeDispatcher } from '../src/wake.js'
import { createWakeDispatcher } from '../src/wake.js'
import {
  chainBytes,
  chainID,
  child,
  childID,
  commitTag,
  commitTopic,
  controller,
  DID,
  delegate,
  genesis,
  genesisKey,
  key,
  memberTag,
  memberTopic,
  NOW,
  nextController,
  proof,
  rendezvous,
  rendezvousTag,
  rendezvousTopic,
  root,
  rootBytes,
  rootID,
  rotation,
  SERVER,
  signed,
  WITNESS,
} from './fixtures/chain.js'
import { deviceIdentity } from './fixtures/device.js'
import { publicHubError } from './public-hub-error.js'

function delegation(overrides: Partial<Extract<HubStatement, { kind: 'delegation' }>> = {}) {
  return signed(
    {
      kind: 'delegation',
      chainID: chainBytes,
      parent: rootBytes,
      delegateKey: delegate.publicKey,
      requesterDID: DID,
      notAfter: NOW + 60,
      nonce: key(11).publicKey,
      ...overrides,
    },
    root,
  )
}

function handover(overrides: Partial<Extract<HubStatement, { kind: 'controllerHandover' }>> = {}) {
  return signHubStatement({
    statement: {
      kind: 'controllerHandover',
      chainID: chainBytes,
      epoch: 7,
      controllerKey: nextController.publicKey,
      index: 1,
      ...overrides,
    },
    secretKey: controller.secretKey,
  })
}

function context(param: Record<string, unknown>, did = DID): never {
  return { param, message: { payload: { iss: did } } } as never
}

async function setup(overrides: Partial<CreateHandlersParams> = {}) {
  const store = overrides.store ?? createMemoryStore()
  const registry = overrides.registry ?? new HubClientRegistry()
  const handlers = createHandlers({
    store,
    registry,
    serverDID: SERVER,
    now: () => NOW,
    ...overrides,
  })
  await handlers['hub/v1/chain/register'](
    context(
      { genesisKey: toB64(genesisKey.publicKey), genesis: toB64(genesis()) },
      overrides.rateLimits == null ? DID : 'did:key:registrar',
    ),
  )
  const prove = (bytes = proof(), did = DID) =>
    handlers['hub/v1/chain/prove'](context({ proof: toB64(bytes) }, did))
  const publish = (extra: Record<string, unknown> = {}) =>
    handlers['hub/v1/publish'](
      context({
        topicID: commitTopic,
        payload: toB64(child.publicKey),
        rotation: toB64(rotation()),
        publishID: 'rotation-1',
        expectedHead: null,
        ...extra,
      }),
    )
  return { store, registry, handlers, prove, publish }
}

const invalid = publicHubError({ code: 'KM02', reason: 'INVALID_STATEMENT' })

function recordingDispatcher(params: {
  store: HubStore
  registry: HubClientRegistry
  notify: (params: { did: string; topicID: string; sequenceID: string }) => void
  onStoreError?: (event: HubStoreErrorEvent) => void
}): WakeDispatcher {
  const privateKey = p256.utils.randomSecretKey()
  const authSecret = crypto.getRandomValues(new Uint8Array(16))
  const policy = createTopicPolicy({
    ...params,
    serverDID: SERVER,
    now: () => NOW,
    reportStoreError: (event) => params.onStoreError?.(event),
  })
  return createWakeDispatcher({
    canWake: policy.canWake,
    registry: {
      get: async (did) => ({
        did,
        kind: 'webpush',
        endpoint: 'https://push.example/a',
        publicKey: toB64U(p256.getPublicKey(privateKey, false)),
        authSecret: toB64U(authSecret),
      }),
      put: async () => {},
      delete: async () => {},
    },
    sender: {
      send: async ({ registration, body }) => {
        const hint = openWakeHint({ body, opener: { privateKey, authSecret } })
        params.notify({ did: registration.did, topicID: hint.topicID, sequenceID: hint.sequenceID })
        return 'delivered'
      },
    },
  })
}

describe('chain handlers', () => {
  test('guard schema limits and errors round trip', async () => {
    for (const action of ['hub/v1/topic/fetch', 'hub/v1/subscribe'] as const) {
      const { handlers } = await setup({ rateLimits: { perDID: { rate: 0, burst: 1 } } })
      const param = { topicID: memberTopic, requireBound: chainID, proof: 'invalid' }
      await expect(handlers[action](context(param))).rejects.toSatisfy(
        publicHubError({ code: 'KM05', reason: 'TOPIC_NOT_BOUND' }),
      )
      await expect(handlers[action](context(param))).rejects.toSatisfy(
        publicHubError({ code: 'KM07', reason: 'RATE_LIMITED' }),
      )
    }
  })

  test.each(['mailbox', 'log', 'commit'] as const)(
    'wake hints require possession of the frame node (%s)',
    async (kind) => {
      const notify = vi.fn()
      const store = createMemoryStore()
      const registry = new HubClientRegistry()
      const dispatcher = recordingDispatcher({ store, registry, notify })
      const { handlers, prove, publish } = await setup({
        store,
        registry,
        wake: {
          registry: createMemoryWakeRegistry(),
          dispatcher,
        },
      })
      await prove()
      await handlers['hub/v1/chain/bind'](context({ chainID, tags: [memberTag] }))
      const accepted = await publish()
      const childNode = fromB64U(childID)
      await prove(proof({ node: childNode }, child))
      const rootOnlyDID = 'did:key:root-only'
      const childOnlyDID = 'did:key:child-only'
      await prove(proof({ requesterDID: rootOnlyDID }), rootOnlyDID)
      await prove(proof({ requesterDID: childOnlyDID, node: childNode }, child), childOnlyDID)
      const topicID = kind === 'commit' ? commitTopic : memberTopic
      for (const did of [rootOnlyDID, childOnlyDID]) {
        await handlers['hub/v1/subscribe'](context({ topicID }, did))
      }
      const result = await handlers['hub/v1/publish'](
        context(
          kind === 'commit'
            ? {
                topicID,
                payload: toB64(key(12).publicKey),
                rotation: toB64(
                  rotation(
                    {
                      parent: childNode,
                      epoch: 9,
                      childKey: key(12).publicKey,
                      expectedHead: accepted.sequenceID,
                      publishID: 'rotation-2',
                    },
                    child,
                  ),
                ),
                expectedHead: accepted.sequenceID,
                publishID: 'rotation-2',
              }
            : { topicID, payload: toB64(child.publicKey), node: childID, retain: kind },
        ),
      )
      await vi.waitFor(() =>
        expect(notify.mock.calls).toEqual([
          [{ did: childOnlyDID, topicID, sequenceID: result.sequenceID }],
        ]),
      )
      await dispatcher.dispose()
    },
  )

  test.each([false, true])(
    'wake checks let later recipients and the receipt complete while a read is held (proved=%s)',
    async (proved) => {
      const entered = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      const notify = vi.fn()
      const store = createMemoryStore()
      const registry = new HubClientRegistry()
      const dispatcher = recordingDispatcher({ store, registry, notify })
      const { handlers, prove, publish } = await setup({
        store,
        registry,
        wake: {
          registry: createMemoryWakeRegistry(),
          dispatcher,
        },
      })
      await prove()
      await handlers['hub/v1/chain/bind'](context({ chainID, tags: [memberTag] }))
      await publish()
      const childNode = fromB64U(childID)
      await prove(proof({ node: childNode }, child))
      const heldDID = 'did:key:held'
      const laterDID = 'did:key:later'
      for (const did of [heldDID, laterDID, WITNESS]) {
        await prove(
          proof(
            { requesterDID: did, node: did === heldDID && !proved ? rootBytes : childNode },
            did === heldDID && !proved ? root : child,
          ),
          did,
        )
        await handlers['hub/v1/subscribe'](context({ topicID: memberTopic }, did))
      }
      const fetchPending = store.fetchPending.bind(store)
      vi.spyOn(store, 'fetchPending').mockImplementation(async (params) => {
        if (params.recipientDID === heldDID) {
          entered.resolve()
          await resume.promise
        }
        return fetchPending(params)
      })
      const abort = new AbortController()
      const frames: Array<{ sequenceID: string }> = []
      const receiving = handlers['hub/v1/receive']({
        message: { payload: { iss: WITNESS } },
        param: {},
        signal: abort.signal,
        readable: new ReadableStream({ start: (controller) => controller.close() }),
        writable: new WritableStream({
          write: (frame) => {
            frames.push(frame)
          },
        }),
      } as never)
      await vi.waitFor(() => expect(registry.isWriterBound(WITNESS)).toBe(true))
      const receipt = vi.fn()
      const publication = Promise.resolve(
        handlers['hub/v1/publish'](
          context({ topicID: memberTopic, payload: toB64(child.publicKey), node: childID }),
        ),
      ).then((result) => {
        receipt(result)
        return result
      })
      try {
        await entered.promise
        await vi.waitFor(() => {
          expect(receipt).toHaveBeenCalledOnce()
          expect(frames).toHaveLength(1)
          expect(notify).toHaveBeenCalledOnce()
        })
        const result = await publication

        expect(frames[0]?.sequenceID).toBe(result.sequenceID)
        expect(notify).toHaveBeenCalledWith({
          did: laterDID,
          topicID: memberTopic,
          sequenceID: result.sequenceID,
        })
        resume.resolve()
        await vi.waitFor(() => expect(notify).toHaveBeenCalledTimes(proved ? 2 : 1))
        await new Promise<void>((resolve) => setImmediate(resolve))
        expect(notify.mock.calls).toEqual([
          [{ did: laterDID, topicID: memberTopic, sequenceID: result.sequenceID }],
          ...(proved
            ? [[{ did: heldDID, topicID: memberTopic, sequenceID: result.sequenceID }]]
            : []),
        ])
      } finally {
        resume.resolve()
        await publication
        abort.abort()
        await receiving

        await dispatcher.dispose()
      }
    },
  )

  test.each(['version', 'revision'] as const)(
    'wake checks refresh a stale %s after the pending-read barrier',
    async (change) => {
      const entered = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      const notify = vi.fn()
      const onStoreError = vi.fn()
      const store = createMemoryStore()
      const registry = new HubClientRegistry()
      const dispatcher = recordingDispatcher({ store, registry, notify, onStoreError })
      const { handlers, prove, publish } = await setup({
        store,
        registry,
        wake: {
          registry: createMemoryWakeRegistry(),
          dispatcher,
        },
        onStoreError,
      })
      await prove()
      await prove(proof({ requesterDID: WITNESS }), WITNESS)
      await handlers['hub/v1/chain/bind'](context({ chainID, tags: [memberTag] }))
      await handlers['hub/v1/subscribe'](context({ topicID: memberTopic }, WITNESS))
      const fetchPending = store.fetchPending.bind(store)
      const reads = vi.spyOn(store, 'fetchPending').mockImplementationOnce(async (params) => {
        entered.resolve()
        await resume.promise
        return fetchPending(params)
      })
      const publication = handlers['hub/v1/publish'](
        context({ topicID: memberTopic, payload: toB64(root.publicKey), node: rootID }),
      )
      try {
        await entered.promise
        if (change === 'version') await publish()
        else await store.recordRendezvousProof({ chainID, did: WITNESS })
        resume.resolve()
        const result = await publication
        await vi.waitFor(() =>
          expect(notify).toHaveBeenCalledWith({
            did: WITNESS,
            topicID: memberTopic,
            sequenceID: result.sequenceID,
          }),
        )

        expect(reads).toHaveBeenCalledTimes(2)
        expect(reads.mock.calls[1]?.[0]).toMatchObject({
          recipientDID: WITNESS,
          chainID,
          from: result.sequenceID,
          limit: 1,
          expect: {
            version: await store.getChainVersion({ chainID }),
            proof: {
              did: WITNESS,
              revision: (await store.getProof({ chainID, did: WITNESS }))?.revision,
            },
          },
        })
        expect(onStoreError).toHaveBeenCalledExactlyOnceWith({
          method: 'wake',
          did: WITNESS,
          error: expect.any(StaleViewError),
        })
      } finally {
        resume.resolve()
        await publication

        await dispatcher.dispose()
      }
    },
  )

  test.each(['failure', 'stale'] as const)('wake checks fail closed on %s', async (kind) => {
    const notify = vi.fn()
    const onStoreError = vi.fn()
    const store = createMemoryStore()
    const registry = new HubClientRegistry()
    const dispatcher = recordingDispatcher({ store, registry, notify, onStoreError })
    const { handlers, prove } = await setup({
      store,
      registry,
      wake: {
        registry: createMemoryWakeRegistry(),
        dispatcher,
      },
      onStoreError,
    })
    await prove()
    await prove(proof({ requesterDID: WITNESS }), WITNESS)
    await handlers['hub/v1/chain/bind'](context({ chainID, tags: [memberTag] }))
    await handlers['hub/v1/subscribe'](context({ topicID: memberTopic }, WITNESS))
    const error =
      kind === 'stale' ? new StaleViewError('Changed snapshot') : new Error('Store failed')
    const reads = vi.spyOn(store, 'fetchPending').mockRejectedValue(error)
    await handlers['hub/v1/publish'](
      context({ topicID: memberTopic, payload: toB64(root.publicKey), node: rootID }),
    )
    await vi.waitFor(() => expect(onStoreError).toHaveBeenCalledTimes(kind === 'stale' ? 3 : 1))

    await dispatcher.dispose()
    expect(reads).toHaveBeenCalledTimes(kind === 'stale' ? 3 : 1)
    expect(notify).not.toHaveBeenCalled()
    for (const [event] of onStoreError.mock.calls) {
      expect(event).toEqual({ method: 'wake', did: WITNESS, error })
    }
  })

  test('a rendezvous publish through the hub does not wake a subscriber without proof', async () => {
    const identity = randomIdentity()
    const publisherIdentity = randomIdentity()
    const { store, prove } = await setup({ serverDID: identity.id })
    await store.subscribe({
      subscriberDID: WITNESS,
      topicID: rendezvousTopic,
      chain: { chainID, kind: 'rendezvous' },
    })
    await prove(
      proof({ audience: identity.id, requesterDID: publisherIdentity.id }),
      publisherIdentity.id,
    )
    const reads = vi.spyOn(store, 'getProof')
    const wakeRegistry = createMemoryWakeRegistry()
    const get = vi.spyOn(wakeRegistry, 'get')
    const send = vi.fn(async () => 'delivered' as const)
    const transports = new DirectTransports<
      AnyServerMessageOf<HubProtocol>,
      AnyClientMessageOf<HubProtocol>
    >()
    const hub = createHub({
      identity,
      store,
      now: () => NOW,
      purge: false,
      transport: transports.server,
      wake: { registry: wakeRegistry, sender: { send } },
    })
    const publisher = new Client<HubProtocol>({
      identity: publisherIdentity,
      serverID: identity.id,
      transport: transports.client,
    })
    try {
      await publisher.request('hub/v1/publish', {
        param: { topicID: rendezvousTopic, payload: toB64(root.publicKey) },
      })
      await vi.waitFor(() => expect(reads).toHaveBeenCalledWith({ chainID, did: WITNESS }))
      await hub.dispose()
      expect(get).not.toHaveBeenCalled()
      expect(send).not.toHaveBeenCalled()
    } finally {
      await hub.dispose()
      await transports.dispose()
    }
  })

  test.each(['proof', 'pending', 'rejection'] as const)(
    'hub disposal waits for a held wake %s read before stopping the dispatcher',
    async (stage) => {
      const entered = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      const stopped = vi.fn()
      const onStoreError = vi.fn()
      const hubIdentity = randomIdentity()
      const publisherIdentity = randomIdentity()
      const { store: base, handlers, prove } = await setup({ serverDID: hubIdentity.id })
      await prove(proof({ audience: hubIdentity.id }))
      await prove(
        proof({ audience: hubIdentity.id, requesterDID: publisherIdentity.id }),
        publisherIdentity.id,
      )
      await prove(proof({ audience: hubIdentity.id, requesterDID: WITNESS }), WITNESS)
      await handlers['hub/v1/chain/bind'](context({ chainID, tags: [memberTag] }))
      await handlers['hub/v1/subscribe'](context({ topicID: memberTopic }, WITNESS))
      const error = new Error('Held read failed')
      const pendingRead = vi.fn(async (params: Parameters<HubStore['fetchPending']>[0]) => {
        entered.resolve()
        await resume.promise
        expect(stopped).not.toHaveBeenCalled()
        if (stage === 'rejection') throw error
        return base.fetchPending(params)
      })
      const store: HubStore = {
        ...base,
        async getProof(params) {
          if (stage === 'proof' && params.did === WITNESS) {
            entered.resolve()
            await resume.promise
          }
          expect(stopped).not.toHaveBeenCalled()
          return base.getProof(params)
        },
        fetchPending: pendingRead,
      }
      const wakeRegistry = createMemoryWakeRegistry()
      const send = vi.fn(async () => 'delivered' as const)
      const getRegistration = vi.fn((did: string) => wakeRegistry.get(did))
      const transports = new DirectTransports<
        AnyServerMessageOf<HubProtocol>,
        AnyClientMessageOf<HubProtocol>
      >()
      const hub = createHub({
        identity: hubIdentity,
        now: () => NOW,
        transport: transports.server,
        store,
        purge: false,
        wake: {
          registry: { ...wakeRegistry, get: getRegistration },
          sender: { send },
        },
        onStoreError,
      })
      const publisher = new Client<HubProtocol>({
        identity: publisherIdentity,
        serverID: hubIdentity.id,
        transport: transports.client,
      })
      try {
        const publication = publisher.request('hub/v1/publish', {
          param: { topicID: memberTopic, payload: toB64(root.publicKey), node: rootID },
        })
        await entered.promise
        await publication
        const disposing = hub.dispose()
        expect(hub.dispose()).toBe(disposing)
        const disposed = disposing.then(stopped)
        try {
          await new Promise<void>((resolve) => setImmediate(resolve))
          expect(stopped).not.toHaveBeenCalled()
          expect(getRegistration).not.toHaveBeenCalled()
        } finally {
          resume.resolve()
          await disposed
        }
        expect(stopped).toHaveBeenCalledOnce()
        expect(send).not.toHaveBeenCalled()
        expect(pendingRead).toHaveBeenCalledOnce()
        if (stage === 'rejection') {
          expect(getRegistration).not.toHaveBeenCalled()
          expect(onStoreError).toHaveBeenCalledExactlyOnceWith({
            method: 'wake',
            did: WITNESS,
            error,
          })
        } else {
          expect(getRegistration).not.toHaveBeenCalled()
          expect(onStoreError).not.toHaveBeenCalled()
        }
        await hub.dispose()
        expect(stopped).toHaveBeenCalledOnce()
      } finally {
        resume.resolve()
        await hub.dispose()
        await transports.dispose()
      }
    },
  )

  test('hub disposal closes wake admission before a second publication', async () => {
    const entered = Promise.withResolvers<void>()
    const resumeFirst = Promise.withResolvers<void>()
    const resumeSecond = Promise.withResolvers<void>()
    const stopped = vi.fn()
    const onStoreError = vi.fn()
    const readsAfterTeardown: Array<string> = []
    const hubIdentity = randomIdentity()
    const publisherIdentity = randomIdentity()
    const { store: base, handlers, prove } = await setup({ serverDID: hubIdentity.id })
    await prove(proof({ audience: hubIdentity.id }))
    await prove(
      proof({ audience: hubIdentity.id, requesterDID: publisherIdentity.id }),
      publisherIdentity.id,
    )
    await prove(proof({ audience: hubIdentity.id, requesterDID: WITNESS }), WITNESS)
    await handlers['hub/v1/chain/bind'](context({ chainID, tags: [memberTag] }))
    await handlers['hub/v1/subscribe'](context({ topicID: memberTopic }, WITNESS))
    const proofRead = vi.fn(async (params: Parameters<HubStore['getProof']>[0]) => {
      if (proofRead.mock.calls.length === 1) {
        entered.resolve()
        await resumeFirst.promise
      } else {
        await resumeSecond.promise
      }
      if (stopped.mock.calls.length !== 0) readsAfterTeardown.push('getProof')
      return base.getProof(params)
    })
    const pendingRead = vi.fn(async (params: Parameters<HubStore['fetchPending']>[0]) => {
      if (stopped.mock.calls.length !== 0) readsAfterTeardown.push('fetchPending')
      return base.fetchPending(params)
    })
    const store: HubStore = {
      ...base,
      getProof: (params) => (params.did === WITNESS ? proofRead(params) : base.getProof(params)),
      getChainVersion(params) {
        if (stopped.mock.calls.length !== 0) readsAfterTeardown.push('getChainVersion')
        return base.getChainVersion(params)
      },
      fetchPending: pendingRead,
    }
    const wakeRegistry = createMemoryWakeRegistry()
    const getRegistration = vi.fn((did: string) => wakeRegistry.get(did))
    const transports = new DirectTransports<
      AnyServerMessageOf<HubProtocol>,
      AnyClientMessageOf<HubProtocol>
    >()
    const hub = createHub({
      identity: hubIdentity,
      now: () => NOW,
      transport: transports.server,
      store,
      purge: false,
      wake: {
        registry: { ...wakeRegistry, get: getRegistration },
        sender: { send: async () => 'delivered' },
      },
      onStoreError,
    })
    const publisher = new Client<HubProtocol>({
      identity: publisherIdentity,
      serverID: hubIdentity.id,
      transport: transports.client,
    })
    try {
      const first = publisher.request('hub/v1/publish', {
        param: { topicID: memberTopic, payload: toB64(root.publicKey), node: rootID },
      })
      await entered.promise
      await first
      const disposing = hub.dispose()
      const disposed = disposing.then(stopped)
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(stopped).not.toHaveBeenCalled()
      const second = await publisher.request('hub/v1/publish', {
        param: { topicID: memberTopic, payload: toB64(child.publicKey), node: rootID },
      })
      expect(second.sequenceID).toEqual(expect.any(String))
      expect(stopped).not.toHaveBeenCalled()
      resumeFirst.resolve()
      await disposed
      expect(stopped).toHaveBeenCalledOnce()
      resumeSecond.resolve()
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(readsAfterTeardown).toEqual([])
      expect(proofRead).toHaveBeenCalledOnce()
      expect(pendingRead).toHaveBeenCalledOnce()
      expect(getRegistration).not.toHaveBeenCalled()
      expect(onStoreError).not.toHaveBeenCalled()
    } finally {
      resumeFirst.resolve()
      resumeSecond.resolve()
      await hub.dispose()
      await new Promise<void>((resolve) => setImmediate(resolve))
      await transports.dispose()
    }
  })

  test('node fetch refusals do no binding, proof, replay or frame store work', async () => {
    const { store, handlers } = await setup()
    const methods = [
      'getTopicBinding',
      'getProof',
      'recordProof',
      'findAcceptedRotation',
      'publish',
      'fetchTopic',
      'fetchPending',
    ] as const
    const calls = methods.map((method) => vi.spyOn(store, method))
    try {
      await expect(
        handlers['hub/v1/topic/fetch'](
          context({ topicID: memberTopic, node: rootID, proof: '!', liveHead: true }),
        ),
      ).rejects.toMatchObject({ code: 'KM02', data: { reason: 'INVALID_PAYLOAD' } })
      for (const call of calls) expect(call).not.toHaveBeenCalled()
    } finally {
      for (const call of calls) call.mockRestore()
    }
  })

  test.each([
    'proof-before',
    'proof-after',
    'adopt-before',
    'adopt-after',
    'unsubscribe-before',
    'unsubscribe-after',
    'binding-before',
    'binding-after',
  ] as const)('guard survives reconnect and stale view refresh (%s)', async (change) => {
    const base = createMemoryStore()
    const requests: Array<FetchTopicParams> = []
    let armed = false
    let changed = false
    let bindingChanged = false
    const mutation = async () => {
      if (change.startsWith('proof')) await base.recordProof({ chainID, did: DID, nodeID: childID })
      if (change.startsWith('adopt'))
        await base.adoptByController({
          chainID,
          parentID: rootID,
          childID,
          seq: 1,
          controllerKey: controller.publicKey,
        })
      if (change.startsWith('unsubscribe'))
        await base.unsubscribe({ subscriberDID: DID, topicID: memberTopic })
      if (change.startsWith('binding')) bindingChanged = true
    }
    const store: HubStore = {
      ...base,
      getTopicBinding: async (params) =>
        bindingChanged && params.topicID === memberTopic
          ? { chainID: 'different-chain', kind: 'member' }
          : base.getTopicBinding(params),
      fetchTopic: async (params) => {
        if (!armed) return base.fetchTopic(params)
        requests.push(params)
        if (bindingChanged) throw new StaleViewError('Topic binding changed')
        if (!changed && (change.endsWith('before') || requests.length === 2)) {
          changed = true
          await mutation()
          if (bindingChanged) throw new StaleViewError('Topic binding changed')
        }
        return base.fetchTopic(params)
      },
    }
    const { handlers, prove, publish } = await setup({ store })
    await prove()
    await handlers['hub/v1/chain/bind'](context({ chainID, tags: [memberTag] }))
    await handlers['hub/v1/subscribe'](context({ topicID: memberTopic }))
    const ids: Array<string> = []
    for (let index = 0; index < 20; index++)
      ids.push(
        (
          await base.publish({
            senderDID: DID,
            topicID: memberTopic,
            payload: new Uint8Array(300_000),
            retain: 'log',
            chain: { chainID, kind: 'member', nodeID: rootID },
          })
        ).sequenceID,
      )
    await publish()
    if (!change.startsWith('proof')) await prove(proof({ node: fromB64U(childID) }, child))
    const last = await base.publish({
      senderDID: DID,
      topicID: memberTopic,
      payload: root.publicKey,
      retain: 'log',
      chain: { chainID, kind: 'member', nodeID: rootID },
    })
    const writer = 'did:key:child-writer'
    await base.recordProof({ chainID, did: writer, nodeID: childID })
    await base.publish({
      senderDID: writer,
      topicID: memberTopic,
      payload: child.publicKey,
      retain: 'log',
      chain: { chainID, kind: 'member', nodeID: childID },
    })
    armed = true
    const fetch = handlers['hub/v1/topic/fetch'](
      context({ topicID: memberTopic, node: rootID, requireBound: chainID }),
    )
    if (change === 'unsubscribe-before')
      await expect(fetch).rejects.toMatchObject({
        code: 'KM02',
        data: { reason: 'NOT_SUBSCRIBED' },
      })
    else if (change.startsWith('binding'))
      await expect(fetch).rejects.toMatchObject({
        code: 'KM05',
        data: { reason: 'TOPIC_NOT_BOUND' },
      })
    else {
      const result = await fetch
      expect(result.messages.length).toBeGreaterThan(0)
      expect(result.messages.length).toBeLessThan(ids.length)
      expect(result.messages.every((message) => message.node === rootID)).toBe(true)
      expect(result.head).toBe(last.sequenceID)
      expect(result.oldest).toBe(ids[0])
      expect(result.gap).toBe(false)
      expect(JSON.stringify(result).length).toBeLessThan(7_162_000)
    }
    expect(requests.every((params) => params.read?.node === rootID)).toBe(true)
    expect(requests.every((params) => params.requireBound === chainID)).toBe(true)
    if (change.endsWith('after')) expect(requests.length).toBeGreaterThanOrEqual(2)
  })

  test('encoded node fields cross the fetch response byte boundary', async () => {
    const { store, handlers, prove } = await setup()
    await prove()
    await handlers['hub/v1/chain/bind'](context({ chainID, tags: [memberTag] }))
    await handlers['hub/v1/subscribe'](context({ topicID: memberTopic }))
    const maximum = Math.floor(((16 * 1024 * 1024 - 64 * 1024) * 3) / 7)
    const encoder = new TextEncoder()
    const wire = (sequenceID: string, payload: Uint8Array) => ({
      sequenceID,
      senderDID: DID,
      topicID: memberTopic,
      payload: toB64(payload),
    })
    const empty = JSON.stringify({
      messages: [wire('000000000001', new Uint8Array()), wire('000000000002', new Uint8Array())],
      head: '000000000002',
      oldest: '000000000001',
      gap: false,
    })
    const payloadBytes = Math.floor((maximum - encoder.encode(empty).byteLength - 4) / 4) * 3
    const firstPayload = new Uint8Array(2_600_001)
    const secondPayload = new Uint8Array(payloadBytes - firstPayload.byteLength)
    const ids: Array<string> = []
    for (const payload of [firstPayload, secondPayload]) {
      ids.push(
        (
          await store.publish({
            senderDID: DID,
            topicID: memberTopic,
            payload,
            retain: 'log',
            chain: { chainID, kind: 'member', nodeID: rootID },
          })
        ).sequenceID,
      )
    }
    const candidate = {
      messages: [wire(ids[0] ?? '', firstPayload), wire(ids[1] ?? '', secondPayload)],
      head: ids[1],
      oldest: ids[0],
      gap: false,
    }
    const withNodes = {
      ...candidate,
      messages: candidate.messages.map((message) => ({ ...message, node: rootID })),
    }
    expect(encoder.encode(JSON.stringify(candidate)).byteLength).toBeLessThanOrEqual(maximum)
    expect(encoder.encode(JSON.stringify(withNodes)).byteLength).toBeGreaterThan(maximum)
    const result = await handlers['hub/v1/topic/fetch'](
      context({ topicID: memberTopic, node: rootID, requireBound: chainID }),
    )
    expect(result.messages.map((message) => message.sequenceID)).toEqual(ids.slice(0, 1))
    expect(result).toMatchObject({ head: ids[1], oldest: ids[0], gap: false })
    expect(encoder.encode(JSON.stringify(result)).byteLength).toBe(
      encoder.encode(JSON.stringify({ ...withNodes, messages: withNodes.messages.slice(0, 1) }))
        .byteLength,
    )
    expect(encoder.encode(JSON.stringify(result)).byteLength).toBeLessThanOrEqual(maximum)
  })

  test.each([
    ['member', undefined],
    ['member', null],
    ['commit', undefined],
    ['commit', null],
  ] as const)(
    'fetch skips a missing %s node %s and returns later valid rows',
    async (kind, nodeID) => {
      const base = createMemoryStore()
      let invalidID: string | undefined
      let allMalformed = false
      const errors: Array<HubStoreErrorEvent> = []
      const store: HubStore = {
        ...base,
        fetchTopic: async (params) => {
          const page = await base.fetchTopic(params)
          return {
            ...page,
            messages: page.messages.map((message) =>
              allMalformed || message.sequenceID === invalidID ? { ...message, nodeID } : message,
            ),
          }
        },
      }
      const { handlers, prove, publish } = await setup({
        store,
        onStoreError: (event) => errors.push(event),
      })
      await prove()
      const topicID = kind === 'member' ? memberTopic : commitTopic
      if (kind === 'member')
        await handlers['hub/v1/chain/bind'](context({ chainID, tags: [memberTag] }))
      await handlers['hub/v1/subscribe'](context({ topicID }))
      const ids: Array<string> = []
      for (let index = 0; index < 17; index++) {
        const accepted =
          kind === 'member'
            ? await base.publish({
                senderDID: DID,
                topicID,
                payload: root.publicKey,
                retain: 'log',
                chain: { chainID, kind: 'member', nodeID: rootID },
              })
            : await publish({
                expectedHead: ids.at(-1) ?? null,
                publishID: `malformed-${index}`,
                rotation: toB64(
                  rotation({
                    childKey: key(30 + index).publicKey,
                    expectedHead: ids.at(-1) ?? null,
                    publishID: `malformed-${index}`,
                  }),
                ),
              })
        ids.push(accepted.sequenceID)
      }
      invalidID = ids[0]
      const ack = vi.spyOn(store, 'ack')
      const result = await handlers['hub/v1/topic/fetch'](context({ topicID, node: rootID }))
      expect(result.messages.map((message) => message.sequenceID)).toEqual(ids.slice(1))
      expect(errors).toHaveLength(1)
      expect(errors[0]?.error).toBeInstanceOf(NodeUnknownError)
      allMalformed = true
      const skipped = await handlers['hub/v1/topic/fetch'](context({ topicID, node: rootID }))
      expect(skipped).toEqual({ messages: [], head: ids.at(-1), oldest: ids[0], gap: false })
      expect(ack).not.toHaveBeenCalled()
    },
  )

  test('inline C proof never chooses P publication node', async () => {
    const { store, handlers, prove, publish } = await setup()
    await prove()
    await prove(proof({ requesterDID: WITNESS }), WITNESS)
    await handlers['hub/v1/chain/bind'](context({ chainID, tags: [memberTag] }))
    await handlers['hub/v1/subscribe'](context({ topicID: memberTopic }, WITNESS))
    await publish()
    const result = await handlers['hub/v1/publish'](
      context({
        topicID: memberTopic,
        payload: toB64(child.publicKey),
        retain: 'log',
        node: childID,
        proof: toB64(proof({ node: fromB64U(childID) }, child)),
      }),
    )
    const atPWithInlineC = await handlers['hub/v1/publish'](
      context({
        topicID: memberTopic,
        payload: toB64(root.publicKey),
        retain: 'log',
        node: rootID,
        proof: toB64(proof({ node: fromB64U(childID) }, child)),
      }),
    )
    await prove()
    const atP = await handlers['hub/v1/publish'](
      context({
        topicID: memberTopic,
        payload: toB64(root.publicKey),
        retain: 'log',
        node: rootID,
      }),
    )
    const atCAfterLateP = await handlers['hub/v1/publish'](
      context({
        topicID: memberTopic,
        payload: toB64(child.publicKey),
        retain: 'log',
        node: childID,
      }),
    )
    const frames = (await store.fetch({ recipientDID: WITNESS })).messages
    expect(frames.find((frame) => frame.sequenceID === result.sequenceID)?.nodeID).toBe(childID)
    expect(frames.find((frame) => frame.sequenceID === atP.sequenceID)?.nodeID).toBe(rootID)
    expect
      .soft(frames.find((frame) => frame.sequenceID === atPWithInlineC.sequenceID)?.nodeID)
      .toBe(rootID)
    expect
      .soft(frames.find((frame) => frame.sequenceID === atCAfterLateP.sequenceID)?.nodeID)
      .toBe(childID)
  })

  test('node is valid only on member publishes', async () => {
    const { store, handlers, prove, publish } = await setup()
    await prove()
    await handlers['hub/v1/chain/bind'](context({ chainID, tags: [memberTag] }))
    const insert = vi.spyOn(store, 'publish')
    for (const params of [
      { topicID: memberTopic },
      { topicID: 'unbound', node: rootID },
      { topicID: rendezvousTopic, node: rootID },
      {
        topicID: commitTopic,
        node: rootID,
        rotation: toB64(rotation()),
        publishID: 'rotation-1',
        expectedHead: null,
      },
    ]) {
      await expect(
        handlers['hub/v1/publish'](context({ payload: toB64(root.publicKey), ...params })),
      ).rejects.toSatisfy(invalid)
    }
    expect(insert).not.toHaveBeenCalled()
    await publish()
    insert.mockClear()
    const record = vi.spyOn(store, 'recordProof')
    await expect(
      handlers['hub/v1/publish'](
        context({
          topicID: commitTopic,
          payload: toB64(child.publicKey),
          rotation: toB64(rotation()),
          publishID: 'rotation-1',
          node: rootID,
          get proof() {
            throw new Error('Unexpected proof access')
          },
          get handover() {
            throw new Error('Unexpected handover access')
          },
          get delegation() {
            throw new Error('Unexpected delegation access')
          },
        }),
      ),
    ).rejects.toSatisfy(invalid)
    expect(insert).not.toHaveBeenCalled()
    expect(record).not.toHaveBeenCalled()
  })

  test.each([
    ['controllerIndex stays 0 with an unadopted handover', 0],
    ['controllerIndex is 1 after a handover is adopted', 1],
    ['controllerIndex stays 1 after further adoptions without a handover', 2],
  ])('%s', async (_, adoptions) => {
    const { handlers, publish, prove } = await setup()
    await prove()
    const h = handover()
    const first = await publish({
      rotation: toB64(rotation({ handover: digestSignedHubStatement(h) })),
      handover: toB64(encodeSignedHubStatement(h)),
    })
    if (adoptions >= 1) {
      await handlers['hub/v1/chain/control'](
        context({
          statement: toB64(
            signed(
              {
                kind: 'controllerAdoption',
                chainID: chainBytes,
                parent: rootBytes,
                child: fromB64U(childID),
                seq: 1,
              },
              controller,
            ),
          ),
        }),
      )
    }
    if (adoptions === 2) {
      const grandchild = key(12)
      const grandchildBytes = deriveNodeID({ chainID: chainBytes, publicKey: grandchild.publicKey })
      await prove(proof({ node: fromB64U(childID) }, child))
      await publish({
        rotation: toB64(
          rotation(
            {
              parent: fromB64U(childID),
              epoch: 9,
              childKey: grandchild.publicKey,
              expectedHead: first.sequenceID,
              publishID: 'rotation-2',
            },
            child,
          ),
        ),
        publishID: 'rotation-2',
        expectedHead: first.sequenceID,
      })
      await handlers['hub/v1/chain/control'](
        context({
          statement: toB64(
            signed(
              {
                kind: 'controllerAdoption',
                chainID: chainBytes,
                parent: fromB64U(childID),
                child: grandchildBytes,
                seq: 2,
              },
              nextController,
            ),
          ),
        }),
      )
    }
    await expect(handlers['hub/v1/chain/info'](context({ chainID }))).resolves.toMatchObject({
      controllerIndex: adoptions === 0 ? 0 : 1,
    })
  })

  test.each([
    ['hides node heads from a caller without a recorded proof', 'none'],
    ['returns node heads to a caller with an epoch proof', 'epoch'],
    ['returns node heads to a caller with only a rendezvous proof', 'rendezvous'],
  ])('chain/info %s', async (_, kind) => {
    const { handlers, prove, publish, store } = await setup()
    await prove()
    const accepted = await publish()
    if (kind === 'epoch') {
      await prove(proof({ requesterDID: WITNESS }), WITNESS)
    }
    if (kind === 'rendezvous') {
      await prove(
        signed(
          {
            kind: 'rendezvousProof',
            chainID: chainBytes,
            audience: SERVER,
            requesterDID: WITNESS,
            issuedAt: NOW,
          },
          rendezvous,
        ),
        WITNESS,
      )
      expect(await store.getProof({ chainID, did: WITNESS })).toMatchObject({
        epochProven: false,
        rendezvous: true,
      })
    }
    await expect(
      handlers['hub/v1/chain/info'](context({ chainID, nodes: [rootID, childID] }, WITNESS)),
    ).resolves.toMatchObject({
      nodes: [
        {
          nodeID: rootID,
          state: 'live',
          adoptedChild: null,
          head: kind === 'none' ? null : accepted.sequenceID,
        },
        {
          nodeID: childID,
          state: 'live',
          adoptedChild: null,
          head: kind === 'none' ? null : accepted.sequenceID,
        },
      ],
    })
  })

  describe('chain/info node reads', () => {
    const nodes = [rootID, childID, rootID, 'unknown-node']
    const status = (nodeID: string, fields: Record<string, unknown> = {}) => ({
      nodeID,
      state: null,
      adoptedChild: null,
      head: null,
      ...fields,
    })

    class CountingHeads extends Map<string, string> {
      reads = 0

      override get(key: string): string | undefined {
        this.reads++
        return super.get(key)
      }
    }

    async function infoSetup() {
      const base = createMemoryStore()
      const hooks: {
        afterInfo?: () => Promise<unknown>
        beforeView?: () => Promise<unknown>
        beforeProof?: () => Promise<unknown>
        afterProof?: () => Promise<unknown>
      } = {}
      const calls = { view: 0, nodes: 0 }
      const heads: Array<CountingHeads> = []
      const lost = new Set<string>()
      const run = async (name: keyof typeof hooks) => {
        const hook = hooks[name]
        delete hooks[name]
        await hook?.()
      }
      const store: HubStore = {
        ...base,
        async getChain(params) {
          if (params.nodes !== undefined && params.nodes.length > 0) calls.nodes++
          const info = await base.getChain(params)
          await run('afterInfo')
          return info
        },
        async getChainView(params) {
          calls.view++
          await run('beforeView')
          const view = await base.getChainView(params)
          if (view === null) return null
          const commitHeadByNode = new CountingHeads(view.commitHeadByNode)
          heads.push(commitHeadByNode)
          return { ...view, commitHeadByNode }
        },
        async getProof(params) {
          await run('beforeProof')
          const recorded = lost.has(params.did) ? null : await base.getProof(params)
          await run('afterProof')
          return recorded
        },
      }
      const f = await setup({ store })
      await f.prove()
      await f.prove(proof({ requesterDID: WITNESS }), WITNESS)
      const info = async (did = DID, requested = nodes) =>
        await f.handlers['hub/v1/chain/info'](context({ chainID, nodes: requested }, did))
      const adopt = async () =>
        await f.handlers['hub/v1/chain/control'](
          context({
            statement: toB64(
              signed(
                {
                  kind: 'controllerAdoption',
                  chainID: chainBytes,
                  parent: rootBytes,
                  child: fromB64U(childID),
                  seq: 1,
                },
                controller,
              ),
            ),
          }),
        )
      const next = handover()
      const rotate = async () =>
        await f.publish({
          rotation: toB64(rotation({ handover: digestSignedHubStatement(next) })),
          handover: toB64(encodeSignedHubStatement(next)),
        })
      return { ...f, calls, heads, hooks, lost, info, adopt, rotate }
    }

    test('loads the view once per chain version and follows each change', async () => {
      const { calls, info, rotate, adopt } = await infoSetup()
      const live = status(rootID, { state: 'live' })
      for (let index = 0; index < 3; index++) {
        expect((await info()).nodes).toEqual([live, status(childID), live, status('unknown-node')])
      }
      expect(calls).toEqual({ view: 1, nodes: 0 })
      const { sequenceID: head } = await rotate()
      const moved = status(rootID, { state: 'live', head })
      const child = status(childID, { state: 'live', head })
      for (let index = 0; index < 3; index++) {
        expect((await info()).nodes).toEqual([moved, child, moved, status('unknown-node')])
      }
      expect(calls).toEqual({ view: 2, nodes: 0 })
      await adopt()
      const superseded = status(rootID, { state: 'superseded', adoptedChild: childID, head })
      for (let index = 0; index < 3; index++) {
        const result = await info()
        expect(result.nodes).toEqual([superseded, child, superseded, status('unknown-node')])
        expect(result).toMatchObject({
          controllerSeq: 1,
          controllerIndex: 1,
          controllerKey: toB64(nextController.publicKey),
        })
      }
      expect(calls).toEqual({ view: 3, nodes: 0 })
    })

    test('reads no view for an empty node list, omitted nodes or an unknown chain', async () => {
      const { calls, handlers, info } = await infoSetup()
      expect((await info(DID, [])).nodes).toEqual([])
      const omitted = await handlers['hub/v1/chain/info'](context({ chainID }))
      expect(omitted).not.toHaveProperty('nodes')
      const unknownChain = context({ chainID: toB64U(key(12).publicKey), nodes })
      await expect(handlers['hub/v1/chain/info'](unknownChain)).rejects.toMatchObject({
        code: 'KM05',
        data: { reason: 'NODE_UNKNOWN' },
      })
      expect(calls).toEqual({ view: 0, nodes: 0 })
    })

    test('computes no heads for a caller without a proof and keeps them for others', async () => {
      const { heads, info, rotate } = await infoSetup()
      const { sequenceID: head } = await rotate()
      const hidden = [
        status(rootID, { state: 'live' }),
        status(childID, { state: 'live' }),
        status(rootID, { state: 'live' }),
        status('unknown-node'),
      ]
      expect((await info('did:key:unproved')).nodes).toEqual(hidden)
      expect(heads.map(({ reads }) => reads)).toEqual([0])
      expect((await info()).nodes?.map((node) => node.head)).toEqual([head, head, head, null])
      expect((await info('did:key:unproved')).nodes).toEqual(hidden)
      expect(heads.map(({ reads }) => reads)).toEqual([3])
    })

    test.each([
      ['afterInfo', false],
      ['afterInfo', true],
      ['beforeView', false],
      ['beforeProof', false],
      ['beforeProof', true],
    ] as const)(
      'answers from one version when a rotation lands %s (cached=%s)',
      async (hook, cached) => {
        const { hooks, info, rotate } = await infoSetup()
        if (cached) await info()
        let head: string | undefined
        hooks[hook] = async () => {
          head = (await rotate()).sequenceID
        }
        const result = await info()
        expect(head).toBeDefined()
        const before = [status(rootID, { state: 'live' }), status(childID)]
        const after = [
          status(rootID, { state: 'live', head }),
          status(childID, { state: 'live', head }),
        ]
        const moved = result.nodes?.[0]?.head === head
        expect(result.nodes?.slice(0, 2)).toEqual(moved ? after : before)
        expect((await info()).nodes?.slice(0, 2)).toEqual(after)
      },
    )

    test.each([
      ['afterInfo', false],
      ['afterInfo', true],
      ['beforeView', false],
      ['beforeProof', false],
      ['beforeProof', true],
    ] as const)(
      'chain fields, handovers and nodes agree when an adoption lands %s (cached=%s)',
      async (hook, cached) => {
        const { adopt, hooks, info, rotate } = await infoSetup()
        const { sequenceID: head } = await rotate()
        if (cached) await info()
        hooks[hook] = adopt
        const result = await info()
        expect(hooks[hook]).toBeUndefined()
        const adopted = result.controllerSeq === 1
        expect(result).toMatchObject({
          controllerKey: toB64((adopted ? nextController : controller).publicKey),
          controllerIndex: adopted ? 1 : 0,
          handovers: adopted ? [toB64(encodeSignedHubStatement(handover()))] : [],
        })
        expect(result.nodes?.[0]).toEqual(
          adopted
            ? status(rootID, { state: 'superseded', adoptedChild: childID, head })
            : status(rootID, { state: 'live', head }),
        )
        expect(await info()).toMatchObject({
          controllerSeq: 1,
          controllerIndex: 1,
          nodes: [{ state: 'superseded', adoptedChild: childID, head }, {}, {}, {}],
        })
      },
    )

    test.each([
      ['afterInfo', false],
      ['beforeView', false],
      ['beforeProof', false],
      ['afterInfo', true],
      ['beforeProof', true],
    ] as const)('hides heads when the proof is lost %s (cached=%s)', async (hook, cached) => {
      const { hooks, info, lost, rotate } = await infoSetup()
      await rotate()
      if (cached) await info()
      hooks[hook] = async () => lost.add(DID)
      expect((await info()).nodes?.map((node) => node.head)).toEqual([null, null, null, null])
      expect((await info(WITNESS)).nodes?.[0]?.head).not.toBeNull()
    })

    test('hides heads when a version change and a lost proof land together', async () => {
      const { adopt, hooks, info, lost, rotate } = await infoSetup()
      await rotate()
      hooks.afterInfo = async () => {
        await adopt()
        lost.add(DID)
      }
      expect((await info()).nodes?.map((node) => node.head)).toEqual([null, null, null, null])
    })

    test('hides heads when the proof is recorded after the proof read', async () => {
      const { hooks, info, prove, rotate } = await infoSetup()
      const { sequenceID: head } = await rotate()
      const did = 'did:key:late'
      hooks.afterProof = async () => await prove(proof({ requesterDID: did }), did)
      expect((await info(did)).nodes?.[0]?.head).toBeNull()
      expect((await info(did)).nodes?.[0]?.head).toBe(head)
    })
  })

  test('chain/info returns requested node states', async () => {
    const { handlers, publish, prove } = await setup()
    await prove()
    await publish()
    const unknownID = toB64U(key(12).publicKey)
    await expect(
      handlers['hub/v1/chain/info'](context({ chainID, nodes: [childID, rootID] })),
    ).resolves.toMatchObject({
      nodes: [
        { nodeID: childID, state: 'live', adoptedChild: null },
        { nodeID: rootID, state: 'live', adoptedChild: null },
      ],
    })
    await expect(
      handlers['hub/v1/chain/info'](context({ chainID, nodes: [unknownID] })),
    ).resolves.toMatchObject({ nodes: [{ nodeID: unknownID, state: null, adoptedChild: null }] })
    await expect(
      handlers['hub/v1/chain/info'](context({ chainID, nodes: [] })),
    ).resolves.toMatchObject({ nodes: [] })
    const withoutNodes = await handlers['hub/v1/chain/info'](context({ chainID }))
    expect(Object.hasOwn(withoutNodes, 'nodes')).toBe(false)
  })

  test.each(['rotation', 'handover', 'delegation'] as const)(
    'topic fetch returns base64 transition for a rotation frame and none for a member frame: %s',
    async (metadata) => {
      const { handlers, publish, prove } = await setup()
      await prove()
      await handlers['hub/v1/chain/bind'](context({ chainID, tags: [memberTag] }))
      for (const topicID of [commitTopic, memberTopic]) {
        await handlers['hub/v1/subscribe'](context({ topicID }))
      }
      await handlers['hub/v1/publish'](
        context({
          topicID: memberTopic,
          node: rootID,
          payload: toB64(root.publicKey),
          retain: 'log',
        }),
      )
      const h = metadata === 'handover' ? handover() : undefined
      const rotationBytes = rotation(
        { handover: h === undefined ? null : digestSignedHubStatement(h) },
        metadata === 'delegation' ? delegate : root,
      )
      const extra = {
        ...(h === undefined ? {} : { handover: toB64(encodeSignedHubStatement(h)) }),
        ...(metadata === 'delegation' ? { delegation: toB64(delegation()) } : {}),
      }
      await publish({ rotation: toB64(rotationBytes), ...extra })
      const commits = await handlers['hub/v1/topic/fetch'](context({ topicID: commitTopic }))
      expect(commits.messages).toHaveLength(1)
      expect(commits.messages[0]?.transition).toEqual({ rotation: toB64(rotationBytes), ...extra })
      const members = await handlers['hub/v1/topic/fetch'](context({ topicID: memberTopic }))
      expect(members.messages).toHaveLength(1)
      expect(members.messages[0]).not.toHaveProperty('transition')
    },
  )

  test.each(['short', 'long'] as const)(
    'a proof whose audience is an alias DID form of the hub is accepted: %s server',
    async (serverForm) => {
      const { shortForm, longForm } = encodePeer4({
        verificationMethod: [
          {
            id: '#hub',
            type: 'Multikey',
            publicKeyMultibase: 'z6MktwupdmLXVVqTzCw4i46r4uGyosGXRnR3XjN5rGKuVQMK',
          },
        ],
        authentication: ['#hub'],
      })
      const { prove } = await setup({ serverDID: serverForm === 'short' ? shortForm : longForm })
      await expect(
        prove(proof({ audience: serverForm === 'short' ? longForm : shortForm })),
      ).resolves.toEqual({ node: rootID, live: true, adoptedChild: null })
    },
  )

  test('a proof for another DID is refused', async () => {
    const { prove } = await setup()
    await expect(prove(proof({ audience: WITNESS }))).rejects.toSatisfy(invalid)
  })

  test('chain/info reports controllerIndex 0 at genesis', async () => {
    const { handlers } = await setup()
    await expect(handlers['hub/v1/chain/info'](context({ chainID }))).resolves.toMatchObject({
      controllerIndex: 0,
    })
  })

  test('an in-flight unbound fetch reauthorises after binding before its snapshot', async () => {
    const entered = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const f = await setup({
      authorize: async ({ action }) => {
        if (action === 'topic/fetch') {
          entered.resolve()
          await resume.promise
        }
        return { allow: true }
      },
    })
    await f.prove(proof({ requesterDID: WITNESS }), WITNESS)
    const pending = f.handlers['hub/v1/topic/fetch'](context({ topicID: memberTopic }))
    await entered.promise
    await f.store.bindTopics({ chainID, did: WITNESS, topicIDs: [memberTopic] })
    await f.store.publish({
      senderDID: WITNESS,
      topicID: memberTopic,
      payload: root.publicKey,
      retain: 'log',
      chain: { chainID, kind: 'member', nodeID: rootID },
    })
    await f.handlers['hub/v1/publish'](
      context(
        {
          topicID: commitTopic,
          payload: toB64(child.publicKey),
          rotation: toB64(rotation({ committerDID: WITNESS })),
          publishID: 'rotation-1',
          expectedHead: null,
        },
        WITNESS,
      ),
    )
    await f.prove(proof({ node: fromB64U(childID) }, child))
    await f.store.subscribe({
      subscriberDID: DID,
      topicID: memberTopic,
      chain: { chainID, kind: 'member' },
    })
    resume.resolve()
    const result = await pending
    expect(result.messages).toEqual([])
  })

  test('a stale read refreshes cumulative authority after proof through another chain layer', async () => {
    const base = createMemoryStore()
    const other = createChainLayer({
      store: base,
      serverDID: SERVER,
      now: () => NOW,
      onProved() {},
    })
    let moveProof = false
    const store: HubStore = {
      ...base,
      async fetchTopic(params) {
        if (moveProof) {
          moveProof = false
          await other.prove({ did: DID, proof: proof({ node: fromB64U(childID) }, child) })
        }
        return base.fetchTopic(params)
      },
    }
    const { handlers, prove, publish } = await setup({ store })
    await prove()
    await handlers['hub/v1/chain/bind'](context({ chainID, tags: [memberTag] }))
    await handlers['hub/v1/subscribe'](context({ topicID: memberTopic }))
    const early = await base.publish({
      senderDID: DID,
      topicID: memberTopic,
      payload: root.publicKey,
      retain: 'log',
      chain: { chainID, kind: 'member', nodeID: rootID },
    })
    await publish()
    await base.publish({
      senderDID: DID,
      topicID: memberTopic,
      payload: root.publicKey,
      retain: 'log',
      chain: { chainID, kind: 'member', nodeID: rootID },
    })
    moveProof = true
    const result = await handlers['hub/v1/topic/fetch'](
      context({ topicID: memberTopic, proof: toB64(proof()) }),
    )
    expect(result.messages.map((message) => message.sequenceID)).toEqual([
      early.sequenceID,
      '000000000003',
    ])
    expect((await base.getProof({ chainID, did: DID }))?.revision).toBe(2)
  })

  test.each([true, false])(
    'a later adoption preserves the authorised prefix (long prefix: %s)',
    async (visible) => {
      const base = createMemoryStore()
      const other = createChainLayer({
        store: base,
        serverDID: SERVER,
        now: () => NOW,
        onProved() {},
      })
      let reads = 0
      const store: HubStore = {
        ...base,
        async fetchTopic(params) {
          if (++reads === 2) {
            await base.adoptByController({
              chainID,
              parentID: rootID,
              childID,
              seq: 1,
              controllerKey: controller.publicKey,
            })
            await other.prove({ did: DID, proof: proof({ node: fromB64U(childID) }, child) })
          }
          return await base.fetchTopic(params)
        },
      }
      const { handlers, prove, publish } = await setup({ store })
      await prove()
      await handlers['hub/v1/chain/bind'](context({ chainID, tags: [memberTag] }))
      await handlers['hub/v1/subscribe'](context({ topicID: memberTopic }))
      for (let index = 0; index < (visible ? 20 : 1); index++) {
        await base.publish({
          senderDID: DID,
          topicID: memberTopic,
          payload: root.publicKey,
          retain: 'log',
          chain: { chainID, kind: 'member', nodeID: rootID },
        })
      }
      await publish()
      for (let index = 0; index < 20; index++) {
        await base.publish({
          senderDID: DID,
          topicID: memberTopic,
          payload: root.publicKey,
          retain: 'log',
          chain: { chainID, kind: 'member', nodeID: rootID },
        })
      }
      const previous = await base.fetchTopic({
        subscriberDID: DID,
        topicID: memberTopic,
        limit: 16,
        read: {
          chainID,
          expect: {
            version: (await base.getChainVersion({ chainID })) ?? 0,
            proof: {
              did: DID,
              revision: (await base.getProof({ chainID, did: DID }))?.revision ?? 0,
            },
          },
        },
      })
      const fetching = handlers['hub/v1/topic/fetch'](context({ topicID: memberTopic }))
      await expect(fetching).resolves.toMatchObject({
        head: previous.head,
        oldest: previous.oldest,
        gap: false,
      })
      expect((await fetching).messages.map((message) => message.sequenceID)).toEqual(
        previous.messages.map((message) => message.sequenceID),
      )
      expect(reads).toBe(2)
    },
  )

  test('an attempted rebind between batches is refused while the topic is in use', async () => {
    const base = createMemoryStore()
    let reads = 0
    const store: HubStore = {
      ...base,
      async fetchTopic(params) {
        if (++reads === 2) await base.bindTopics({ chainID, did: DID, topicIDs: [memberTopic] })
        return await base.fetchTopic(params)
      },
    }
    const { handlers, prove } = await setup({ authorize: () => true, store })
    await prove()
    await handlers['hub/v1/subscribe'](context({ topicID: memberTopic }))
    for (let index = 0; index < 20; index++) {
      await base.publish({
        senderDID: DID,
        topicID: memberTopic,
        payload: root.publicKey,
        retain: 'log',
      })
    }
    await expect(
      handlers['hub/v1/topic/fetch'](context({ topicID: memberTopic })),
    ).rejects.toMatchObject({ code: 'KM06', data: { reason: 'TOPIC_IN_USE' } })
  })

  test('live head uses one store fetch regardless of its non-null head', async () => {
    const base = createMemoryStore()
    let reads = 0
    const { handlers, prove, publish } = await setup({
      store: {
        ...base,
        async fetchTopic(params) {
          reads++
          return await base.fetchTopic(params)
        },
      },
    })
    await prove()
    const committed = await publish()
    await expect(
      handlers['hub/v1/topic/fetch'](context({ topicID: commitTopic, liveHead: true })),
    ).resolves.toMatchObject({ messages: [], head: committed.sequenceID })
    expect(reads).toBe(1)
  })

  test('two consecutive stale fetches fail closed with AuthorizationDeniedError', async () => {
    const base = createMemoryStore()
    let attempts = 0
    const store: HubStore = {
      ...base,
      async fetchTopic(params) {
        if (++attempts <= 2) throw new StaleViewError('Changed snapshot')
        return base.fetchTopic(params)
      },
    }
    const { handlers, prove } = await setup({ store })
    await prove()
    await handlers['hub/v1/subscribe'](context({ topicID: commitTopic }))
    await expect(
      handlers['hub/v1/topic/fetch'](context({ topicID: commitTopic })),
    ).rejects.toMatchObject({ code: 'KM04', data: { reason: 'AUTHORIZATION_DENIED' } })
  })

  test('bound subscribes, fetches and receive gates avoid chain views', async () => {
    const base = createMemoryStore()
    const registry = new HubClientRegistry()
    let viewReads = 0
    let versionReads = 0
    const store: HubStore = {
      ...base,
      async fetch(params) {
        for (let index = 0; index < 2; index++) {
          const published = await base.publish({
            senderDID: DID,
            topicID: memberTopic,
            payload: root.publicKey,
            chain: { chainID, kind: 'member', nodeID: rootID },
          })
          registry.getClient(WITNESS)?.sendMessage?.({
            chainID,
            sequenceID: published.sequenceID,
            senderDID: DID,
            topicID: memberTopic,
            payload: root.publicKey,
            nodeID: rootID,
          })
        }
        return base.fetch(params)
      },
      async getChainVersion(params) {
        versionReads++
        return base.getChainVersion(params)
      },
      async getChainView(params) {
        viewReads++
        return base.getChainView(params)
      },
    }
    const { handlers, prove } = await setup({ store, registry, receiveAuthCacheTTL: 0 })
    await prove()
    await prove(proof({ requesterDID: WITNESS }), WITNESS)
    await handlers['hub/v1/chain/bind'](context({ chainID, tags: [memberTag] }))
    for (let index = 0; index < 2; index++) {
      versionReads = 0
      await handlers['hub/v1/subscribe'](context({ topicID: memberTopic }, WITNESS))
      expect(versionReads).toBe(1)
      versionReads = 0
      await handlers['hub/v1/topic/fetch'](context({ topicID: memberTopic }, WITNESS))
      expect(versionReads).toBe(1)
    }
    const abort = new AbortController()
    const frames: Array<unknown> = []
    await handlers['hub/v1/receive']({
      message: { payload: { iss: WITNESS } },
      param: {},
      signal: abort.signal,
      readable: new ReadableStream({
        start(controller) {
          controller.close()
        },
      }),
      writable: new WritableStream({
        write(frame) {
          frames.push(frame)
          if (frames.length === 2) abort.abort()
        },
      }),
    } as never)
    expect(frames).toHaveLength(2)
    expect(viewReads).toBe(0)
  })

  test.each([
    ['unbound', undefined],
    ['rotation', 'log'],
  ] as const)('passes omitted %s retention to the store correctly', async (kind, retain) => {
    const base = createMemoryStore()
    const storedRetains: Array<string | undefined> = []
    const authorizedRetains: Array<string> = []
    const store: HubStore = {
      ...base,
      async publish(params) {
        storedRetains.push(params.retain)
        return base.publish(params)
      },
    }
    const { handlers, prove, publish } = await setup({
      store,
      authorize: (req) => {
        if (req.action === 'publish') authorizedRetains.push(req.retain)
        return true
      },
    })

    if (kind === 'rotation') {
      await prove()
      await publish()
    } else {
      await handlers['hub/v1/publish'](
        context({
          topicID: memberTopic,
          payload: toB64(root.publicKey),
        }),
      )
    }

    expect(storedRetains).toEqual([retain])
    expect(authorizedRetains).toEqual(kind === 'rotation' ? [] : ['mailbox'])
  })

  test('registers a genesis and binds its two topics', async () => {
    const { store, handlers, prove } = await setup()
    expect(await store.getTopicBinding({ topicID: commitTopic })).toEqual({
      chainID,
      kind: 'commit',
    })
    expect(await store.getTopicBinding({ topicID: rendezvousTopic })).toEqual({
      chainID,
      kind: 'rendezvous',
    })
    await prove()
    await expect(
      handlers['hub/v1/chain/bind'](context({ chainID, tags: [memberTag] })),
    ).resolves.toEqual({ topicIDs: [memberTopic] })
    await expect(handlers['hub/v1/chain/info'](context({ chainID }))).resolves.toEqual({
      genesis: toB64(genesis()),
      controllerKey: toB64(controller.publicKey),
      controllerSeq: 0,
      controllerIndex: 0,
      handovers: [],
    })
  })

  test.each(['publish', 'subscribe'] as const)(
    'unbound %s host denials preserve budgets and take priority over limits',
    async (procedure) => {
      let allow = false
      const { handlers } = await setup({
        rateLimits: { perDID: { rate: 0, burst: 1 }, perTopic: { rate: 0, burst: 1 } },
        monotonicNow: () => 0,
        authorize: () => ({ allow, reason: 'Host refused' }),
      })
      const request = () =>
        handlers[`hub/v1/${procedure}`](
          context({ topicID: 'unbound', payload: toB64(root.publicKey) }),
        )
      await expect(request()).rejects.toSatisfy(
        publicHubError({
          code: 'KM04',
          reason: procedure === 'publish' ? 'AUTHORIZATION_DENIED' : 'TOPIC_DENIED',
          message: 'Host refused',
        }),
      )
      allow = true
      await expect(request()).resolves.toBeDefined()
      await expect(request()).rejects.toSatisfy(
        publicHubError({
          code: 'KM07',
          reason: 'RATE_LIMITED',
          message: `${procedure === 'publish' ? 'Publish' : 'Subscribe'} rate limit exceeded for DID`,
        }),
      )
      allow = false
      await expect(request()).rejects.toSatisfy(
        publicHubError({
          code: 'KM04',
          reason: procedure === 'publish' ? 'AUTHORIZATION_DENIED' : 'TOPIC_DENIED',
          message: 'Host refused',
        }),
      )
    },
  )

  test('unbound publish ignores chain statement fields before the host decision', async () => {
    const { handlers } = await setup({
      authorize: () => ({ allow: false, reason: 'Host refused' }),
    })
    await expect(
      handlers['hub/v1/publish'](
        context({
          topicID: 'unbound',
          payload: toB64(root.publicKey),
          publishID: 'ordinary',
          rotation: '!',
        }),
      ),
    ).rejects.toSatisfy(
      publicHubError({ code: 'KM04', reason: 'AUTHORIZATION_DENIED', message: 'Host refused' }),
    )
  })

  test.each([1, 2])(
    'unbound fetch never consumes or checks rate limits with burst %s',
    async (burst) => {
      const { handlers, store } = await setup({
        authorize: () => true,
        rateLimits: { perDID: { rate: 0, burst }, perTopic: { rate: 0, burst: 0 } },
        monotonicNow: () => 0,
      })
      await store.subscribe({ subscriberDID: DID, topicID: 'unbound' })
      const fetch = () => handlers['hub/v1/topic/fetch'](context({ topicID: 'unbound' }))
      await expect(fetch()).resolves.toMatchObject({ messages: [] })
      await expect(fetch()).resolves.toMatchObject({ messages: [] })
      for (let index = 0; index < burst; index++) {
        await handlers['hub/v1/chain/info'](context({ chainID }))
      }
      await expect(fetch()).resolves.toMatchObject({ messages: [] })
    },
  )

  test('ordinary bound publishes resolve the binding once after avoiding replay chain reads', async () => {
    const base = createMemoryStore()
    let bindingReads = 0
    let chainReads = 0
    const store: HubStore = {
      ...base,
      getTopicBinding: async (params) => {
        bindingReads++
        return base.getTopicBinding(params)
      },
      getChain: async (params) => {
        chainReads++
        return base.getChain(params)
      },
    }
    const { handlers, prove } = await setup({ store })
    await prove()
    await handlers['hub/v1/chain/bind'](context({ chainID, tags: [memberTag] }))
    bindingReads = 0
    chainReads = 0
    await handlers['hub/v1/publish'](
      context({
        topicID: memberTopic,
        node: rootID,
        payload: toB64(root.publicKey),
        publishID: 'member',
      }),
    )
    expect(bindingReads).toBe(1)
    expect(chainReads).toBe(0)
  })

  test.each(['register', 'prove', 'bind', 'control', 'info'] as const)(
    'exhausted DID limiter refuses chain/%s before decoding',
    async (procedure) => {
      const { handlers } = await setup({
        rateLimits: { perDID: { rate: 0, burst: 1 } },
        monotonicNow: () => 0,
      })
      await handlers['hub/v1/chain/info'](context({ chainID }))
      await expect(handlers[`hub/v1/chain/${procedure}`](context({}))).rejects.toMatchObject({
        code: 'KM07',
        data: { reason: 'RATE_LIMITED' },
      })
    },
  )

  test.each(['publish', 'subscribe', 'topic/fetch'] as const)(
    'exhausted DID limiter refuses %s before inline proof processing',
    async (procedure) => {
      const { handlers } = await setup({
        rateLimits: { perDID: { rate: 0, burst: 1 } },
        monotonicNow: () => 0,
      })
      await handlers['hub/v1/chain/info'](context({ chainID }))
      await expect(
        handlers[`hub/v1/${procedure}`](
          context({ topicID: commitTopic, payload: toB64(root.publicKey), proof: '!' }),
        ),
      ).rejects.toMatchObject({
        code: 'KM07',
        data: { reason: 'RATE_LIMITED' },
        message: `${procedure === 'publish' ? 'Publish' : procedure === 'subscribe' ? 'Subscribe' : 'Fetch'} rate limit exceeded for DID`,
      })
    },
  )

  test.each([
    ['malformed', '!'],
    ['invalid signature', toB64(proof({}, child))],
    ['valid', toB64(proof())],
  ])(
    'bound fetch refuses %s proof before chain reads or proof writes over the limit',
    async (_kind, inlineProof) => {
      const base = createMemoryStore()
      let chainReads = 0
      const store: HubStore = {
        ...base,
        async getChain(params) {
          chainReads++
          return base.getChain(params)
        },
      }
      const { handlers } = await setup({
        store,
        rateLimits: { perDID: { rate: 0, burst: 1 } },
        monotonicNow: () => 0,
      })
      await handlers['hub/v1/chain/info'](context({ chainID }))
      chainReads = 0
      expect(await store.getProof({ chainID, did: DID })).toBeNull()
      await expect(
        handlers['hub/v1/topic/fetch'](context({ topicID: commitTopic, proof: inlineProof })),
      ).rejects.toMatchObject({ code: 'KM07', data: { reason: 'RATE_LIMITED' } })
      expect(await store.getProof({ chainID, did: DID })).toBeNull()
      expect(chainReads).toBe(0)
    },
  )

  test('exhausted topic limiter refuses rotation before inline proof processing', async () => {
    const { publish } = await setup({
      rateLimits: { perTopic: { rate: 0, burst: 0 } },
      monotonicNow: () => 0,
    })
    await expect(publish({ proof: '!' })).rejects.toMatchObject({
      code: 'KM07',
      data: { reason: 'RATE_LIMITED' },
    })
  })

  test('refuses a genesis whose key does not derive its chain ID', async () => {
    const { handlers } = await setup()
    await expect(
      handlers['hub/v1/chain/register'](
        context({
          genesisKey: toB64(genesisKey.publicKey),
          genesis: toB64(genesis({ chainID: deriveChainID(child.publicKey) })),
        }),
      ),
    ).rejects.toSatisfy(invalid)
  })

  test('bound topics bypass the host hook', async () => {
    const seen: Array<string> = []
    const { handlers, prove } = await setup({
      authorize: (req) => {
        seen.push(req.action)
        return false
      },
    })
    await prove()
    await handlers['hub/v1/chain/bind'](context({ chainID, tags: [memberTag] }))
    await handlers['hub/v1/subscribe'](context({ topicID: memberTopic }))
    await handlers['hub/v1/publish'](
      context({
        topicID: memberTopic,
        node: rootID,
        payload: toB64(child.publicKey),
        retain: 'log',
      }),
    )
    await handlers['hub/v1/topic/fetch'](context({ topicID: memberTopic }))
    expect(seen).toEqual([])
  })

  test('refuses a commit-topic publish without rotation', async () => {
    const { handlers, prove } = await setup()
    await prove()
    await expect(
      handlers['hub/v1/publish'](context({ topicID: commitTopic, payload: toB64(root.publicKey) })),
    ).rejects.toSatisfy(invalid)
  })

  test('refuses a rotation publish without publishID or expectedHead', async () => {
    const { publish, prove } = await setup()
    await prove()
    await expect(publish({ publishID: undefined })).rejects.toSatisfy(invalid)
    await expect(publish({ expectedHead: undefined })).rejects.toSatisfy(invalid)
  })

  test('refuses a rotation publish with mailbox retention', async () => {
    const { publish, prove } = await setup()
    await prove()
    await expect(publish({ retain: 'mailbox' })).rejects.toSatisfy(invalid)
  })

  test('refuses a rotation for another chain or commit topic', async () => {
    const { publish, prove } = await setup()
    await prove()
    for (const overrides of [
      { chainID: deriveChainID(child.publicKey) },
      { commitTopic: memberTopic },
    ]) {
      await expect(publish({ rotation: toB64(rotation(overrides)) })).rejects.toSatisfy(invalid)
    }
  })

  test('refuses a rotation whose epoch does not follow the parent', async () => {
    const { publish, prove } = await setup()
    await prove()
    await expect(publish({ rotation: toB64(rotation({ epoch: 9 })) })).rejects.toSatisfy(invalid)
  })

  test('refuses a rotation whose handover digest does not match', async () => {
    const { publish, prove } = await setup()
    await prove()
    const h = handover()
    await expect(
      publish({
        rotation: toB64(
          rotation({
            handover: digestSignedHubStatement(handover({ controllerKey: delegate.publicKey })),
          }),
        ),
        handover: toB64(encodeSignedHubStatement(h)),
      }),
    ).rejects.toSatisfy(invalid)
  })

  test.each([
    ['refuses a handover at the wrong index', { index: 0 }],
    ['refuses a handover signed for another parent epoch', { epoch: 8 }],
  ])('%s', async (_name, overrides) => {
    const { publish, prove } = await setup()
    await prove()
    const h = handover(overrides)
    await expect(
      publish({
        rotation: toB64(rotation({ handover: digestSignedHubStatement(h) })),
        handover: toB64(encodeSignedHubStatement(h)),
      }),
    ).rejects.toSatisfy(invalid)
  })

  test('accepts a delegated rotation once', async () => {
    const { publish, store } = await setup()
    const result = await publish({
      rotation: toB64(rotation({}, delegate)),
      delegation: toB64(delegation()),
    })
    expect(result.sequenceID).toEqual(expect.any(String))
    expect((await store.getNode({ chainID, nodeID: childID }))?.delegation).toEqual(delegation())
    await expect(
      publish({
        publishID: 'rotation-2',
        rotation: toB64(
          rotation(
            {
              publishID: 'rotation-2',
              childKey: key(12).publicKey,
              expectedHead: result.sequenceID,
            },
            delegate,
          ),
        ),
        expectedHead: result.sequenceID,
        delegation: toB64(delegation()),
      }),
    ).rejects.toSatisfy(invalid)
    expect(
      await store.getNode({
        chainID,
        nodeID: toB64U(deriveNodeID({ chainID: chainBytes, publicKey: key(12).publicKey })),
      }),
    ).toBeNull()
  })

  test.each([
    ['refuses a delegation for another requester', { requesterDID: WITNESS }],
    ['refuses a delegation for another parent', { parent: fromB64U(childID) }],
    ['refuses an expired delegation', { notAfter: NOW - 1 }],
    ['refuses a delegation beyond 900 seconds', { notAfter: NOW + 901 }],
  ])('%s', async (_name, overrides) => {
    const { publish } = await setup()
    await expect(
      publish({
        rotation: toB64(rotation({}, delegate)),
        delegation: toB64(delegation(overrides)),
      }),
    ).rejects.toSatisfy(invalid)
  })

  test('refuses a proof outside the skew window', async () => {
    const { prove } = await setup()
    for (const issuedAt of [NOW - 301, NOW + 301])
      await expect(prove(proof({ issuedAt }))).rejects.toSatisfy(invalid)
  })

  test('refuses a proof for another audience', async () => {
    const { prove } = await setup()
    await expect(prove(proof({ audience: WITNESS }))).rejects.toSatisfy(invalid)
  })

  test('reports epoch key mismatch for a wrong node key', async () => {
    const { prove } = await setup()
    await expect(prove(proof({}, child))).rejects.toMatchObject({
      code: 'KM02',
      data: { reason: 'EPOCH_KEY_MISMATCH' },
    })
  })

  test('replays an accepted rotation ahead of limits and liveness', async () => {
    let clock = NOW
    let limiterReads = 0
    let attributions = 0
    const seen: Array<string> = []
    const { store, publish, registry, handlers } = await setup({
      now: () => clock,
      monotonicNow: () => {
        limiterReads++
        return 0
      },
      rateLimits: { perDID: { rate: 0, burst: 1 }, perTopic: { rate: 0, burst: 1 } },
      authorize: (req) => {
        seen.push(req.action)
        return true
      },
      resolveAttribution: () => {
        attributions++
        return undefined
      },
    })
    await store.recordProof({ chainID, did: WITNESS, nodeID: rootID })
    await store.subscribe({
      subscriberDID: WITNESS,
      topicID: commitTopic,
      chain: { chainID, kind: 'commit' },
    })
    registry.register(WITNESS)
    const frames: Array<unknown> = []
    registry.bindReceiveWriter({
      did: WITNESS,
      writer: (frame) => frames.push(frame),
      endReceive: () => {},
    })
    const extra = { rotation: toB64(rotation({}, delegate)), delegation: toB64(delegation()) }
    const accepted = await publish(extra)
    expect(frames).toHaveLength(1)
    await store.recordProof({ chainID, did: WITNESS, nodeID: childID })
    expect((await store.getNode({ chainID, nodeID: rootID }))?.state).toBe('superseded')
    const before = {
      chain: await store.getChain({ chainID }),
      node: await store.getNode({ chainID, nodeID: childID }),
      proof: await store.getProof({ chainID, did: WITNESS }),
    }
    const reads = limiterReads
    clock += 1000
    await expect(publish({ ...extra, proof: toB64(proof()) })).resolves.toEqual(accepted)
    expect(limiterReads).toBe(reads)
    expect(attributions).toBe(1)
    expect(frames).toHaveLength(1)
    expect(seen).toEqual([])
    expect({
      chain: await store.getChain({ chainID }),
      node: await store.getNode({ chainID, nodeID: childID }),
      proof: await store.getProof({ chainID, did: WITNESS }),
    }).toEqual(before)
    await expect(
      handlers['hub/v1/publish'](context({ topicID: memberTopic, payload: toB64(root.publicKey) })),
    ).rejects.toMatchObject({ code: 'KM07', data: { reason: 'RATE_LIMITED' } })
  })

  test('the store replays a rotation accepted after the initial replay lookup', async () => {
    const base = createMemoryStore()
    const bytes = rotation()
    let competingSequence: string | null = null
    let race = false
    const store: HubStore = {
      ...base,
      async getNode(params) {
        if (race && params.nodeID === rootID) {
          race = false
          const result = await base.publish({
            senderDID: DID,
            topicID: commitTopic,
            payload: child.publicKey,
            publishID: 'rotation-1',
            expectedHead: null,
            retain: 'log',
            chain: {
              kind: 'rotation',
              chainID,
              parentID: rootID,
              delegationNonce: null,
              child: {
                chainID,
                nodeID: childID,
                parentID: rootID,
                epoch: 8,
                key: child.publicKey,
                committerDID: DID,
                publishID: 'rotation-1',
                acceptedSeq: null,
                rotation: bytes,
                delegation: null,
                handover: null,
                handoverKey: null,
                state: 'live',
                adoptedChild: null,
              },
            },
          })
          competingSequence = result.sequenceID
        }
        return base.getNode(params)
      },
    }
    const { publish, prove } = await setup({ store })
    await prove()
    race = true
    const result = await publish()
    expect(result.sequenceID).toBe(competingSequence)
  })

  test('controller adoption uses the current key, not a pending handover key', async () => {
    const { publish, prove, handlers, store } = await setup()
    await prove()
    const h = handover()
    await publish({
      rotation: toB64(rotation({ handover: digestSignedHubStatement(h) })),
      handover: toB64(encodeSignedHubStatement(h)),
    })
    const adoption: HubStatement = {
      kind: 'controllerAdoption',
      chainID: chainBytes,
      parent: rootBytes,
      child: fromB64U(childID),
      seq: 1,
    }
    await expect(
      handlers['hub/v1/chain/control'](
        context({ statement: toB64(signed(adoption, nextController)) }),
      ),
    ).rejects.toSatisfy(invalid)
    await expect(
      handlers['hub/v1/chain/control'](context({ statement: toB64(signed(adoption, controller)) })),
    ).resolves.toEqual({ adopted: true })
    expect((await store.getChain({ chainID }))?.controllerKey).toEqual(nextController.publicKey)
  })

  test('controller statements use the initial key after a no-handover sibling wins', async () => {
    const { publish, prove, handlers, store } = await setup()
    await prove()
    const h = handover()
    const first = await publish({
      rotation: toB64(rotation({ handover: digestSignedHubStatement(h) })),
      handover: toB64(encodeSignedHubStatement(h)),
    })
    const siblingKey = key(12)
    const siblingID = deriveNodeID({ chainID: chainBytes, publicKey: siblingKey.publicKey })
    const sibling = await publish({
      publishID: 'sibling',
      expectedHead: first.sequenceID,
      rotation: toB64(
        rotation({
          publishID: 'sibling',
          expectedHead: first.sequenceID,
          childKey: siblingKey.publicKey,
        }),
      ),
    })
    await prove(proof({ node: fromB64U(childID) }, child))
    const grandchildKey = key(13)
    const grandchildID = deriveNodeID({ chainID: chainBytes, publicKey: grandchildKey.publicKey })
    await publish({
      publishID: 'grandchild',
      expectedHead: first.sequenceID,
      rotation: toB64(
        rotation(
          {
            parent: fromB64U(childID),
            epoch: 9,
            publishID: 'grandchild',
            expectedHead: first.sequenceID,
            childKey: grandchildKey.publicKey,
          },
          child,
        ),
      ),
    })
    const control = (statement: HubStatement, signer: HubKeyPair) =>
      handlers['hub/v1/chain/control'](context({ statement: toB64(signed(statement, signer)) }))
    await control(
      {
        kind: 'controllerAdoption',
        chainID: chainBytes,
        parent: fromB64U(childID),
        child: grandchildID,
        seq: 1,
      },
      controller,
    )
    expect((await store.getChain({ chainID }))?.controllerKey).toEqual(nextController.publicKey)
    await control(
      {
        kind: 'controllerAdoption',
        chainID: chainBytes,
        parent: rootBytes,
        child: siblingID,
        seq: 2,
      },
      nextController,
    )
    await expect(handlers['hub/v1/chain/info'](context({ chainID }))).resolves.toMatchObject({
      controllerKey: toB64(controller.publicKey),
      handovers: [],
    })
    await prove(proof({ node: siblingID }, siblingKey))
    const nextKey = key(14)
    const nextID = deriveNodeID({ chainID: chainBytes, publicKey: nextKey.publicKey })
    await publish({
      publishID: 'next',
      expectedHead: sibling.sequenceID,
      rotation: toB64(
        rotation(
          {
            parent: siblingID,
            epoch: 9,
            publishID: 'next',
            expectedHead: sibling.sequenceID,
            childKey: nextKey.publicKey,
          },
          siblingKey,
        ),
      ),
    })
    const statement: HubStatement = {
      kind: 'controllerAdoption',
      chainID: chainBytes,
      parent: siblingID,
      child: nextID,
      seq: 3,
    }
    await expect(control(statement, nextController)).rejects.toSatisfy(invalid)
    await expect(control(statement, controller)).resolves.toEqual({ adopted: true })
  })

  test('a failing binding read fails closed without the host hook', async () => {
    const base = createMemoryStore()
    const store: HubStore = {
      ...base,
      getTopicBinding: async () => {
        throw new Error('binding read failed')
      },
    }
    const seen: Array<string> = []
    const { handlers } = await setup({
      store,
      authorize: (req) => {
        seen.push(req.action)
        return true
      },
    })
    for (const prc of ['hub/v1/publish', 'hub/v1/subscribe', 'hub/v1/topic/fetch'] as const) {
      await expect(
        handlers[prc](
          context({
            topicID: memberTopic,
            payload: toB64(root.publicKey),
            rotation: '!',
            proof: '!',
          }),
        ),
      ).rejects.toThrow('binding read failed')
    }
    expect(seen).toEqual([])
  })

  test.each(['version'] as const)('a binding with no chain %s fails closed', async (missing) => {
    const base = createMemoryStore()
    const store: HubStore = {
      ...base,
      ...(missing === 'version'
        ? { getChainVersion: async () => null }
        : { getChainView: async () => null }),
    }
    const seen: Array<string> = []
    const { handlers, prove } = await setup({
      store,
      authorize: (req) => {
        seen.push(req.action)
        return true
      },
    })
    await prove()
    const procedures =
      missing === 'version'
        ? (['hub/v1/publish', 'hub/v1/subscribe', 'hub/v1/topic/fetch'] as const)
        : (['hub/v1/subscribe', 'hub/v1/topic/fetch'] as const)
    for (const prc of procedures) {
      await expect(
        handlers[prc](context({ topicID: commitTopic, payload: toB64(root.publicKey) })),
      ).rejects.toThrow(`Missing chain row for bound topic ${commitTopic}`)
    }
    expect(seen).toEqual([])
  })

  test('rendezvous accepts a rendezvous proof', async () => {
    const { handlers } = await setup()
    const bytes = signed(
      {
        kind: 'rendezvousProof',
        chainID: chainBytes,
        audience: SERVER,
        requesterDID: DID,
        issuedAt: NOW,
      },
      rendezvous,
    )
    await expect(handlers['hub/v1/chain/prove'](context({ proof: toB64(bytes) }))).resolves.toEqual(
      { node: null, live: true, adoptedChild: null },
    )
    await handlers['hub/v1/subscribe'](context({ topicID: rendezvousTopic }))
    await handlers['hub/v1/publish'](
      context({ topicID: rendezvousTopic, payload: toB64(root.publicKey) }),
    )
    await expect(
      handlers['hub/v1/subscribe'](context({ topicID: commitTopic })),
    ).rejects.toMatchObject({ code: 'KM02', data: { reason: 'PROOF_REQUIRED' } })
  })

  test('removed members fetch only their path through the removing commit after adoption', async () => {
    const { handlers, prove, publish } = await setup()
    await prove()
    await handlers['hub/v1/chain/bind'](context({ chainID, tags: [memberTag] }))
    for (const topicID of [memberTopic, commitTopic]) {
      await handlers['hub/v1/subscribe'](
        context({ topicID, proof: toB64(proof({ requesterDID: WITNESS })) }, WITNESS),
      )
    }
    const before = await handlers['hub/v1/publish'](
      context({
        topicID: memberTopic,
        node: rootID,
        payload: toB64(root.publicKey),
        retain: 'log',
        proof: toB64(proof()),
      }),
    )
    const removing = await publish()
    await prove(proof({ node: fromB64U(childID) }, child))
    await handlers['hub/v1/chain/control'](
      context({
        statement: toB64(
          signed(
            {
              kind: 'controllerAdoption',
              chainID: chainBytes,
              parent: rootBytes,
              child: fromB64U(childID),
              seq: 1,
            },
            controller,
          ),
        ),
      }),
    )
    await handlers['hub/v1/publish'](
      context({
        topicID: memberTopic,
        node: childID,
        payload: toB64(child.publicKey),
        retain: 'log',
      }),
    )
    const memberPage = await handlers['hub/v1/topic/fetch'](
      context({ topicID: memberTopic }, WITNESS),
    )
    expect(memberPage.messages.map((message) => message.sequenceID)).toEqual([before.sequenceID])
    const commitPage = await handlers['hub/v1/topic/fetch'](
      context({ topicID: commitTopic }, WITNESS),
    )
    expect(commitPage.messages.map((message) => message.sequenceID)).toEqual([removing.sequenceID])
    expect(commitPage.head).toBe(removing.sequenceID)
  })

  test('fetch retains proved parent frames after child acceptance', async () => {
    const { handlers, prove, publish } = await setup()
    await prove()
    await handlers['hub/v1/chain/bind'](context({ chainID, tags: [memberTag] }))
    await prove(proof({ requesterDID: WITNESS }), WITNESS)
    await handlers['hub/v1/subscribe'](context({ topicID: memberTopic }, WITNESS))
    const before = await handlers['hub/v1/publish'](
      context({
        topicID: memberTopic,
        node: rootID,
        payload: toB64(root.publicKey),
        retain: 'log',
      }),
    )
    await publish()
    const later = await handlers['hub/v1/publish'](
      context({
        topicID: memberTopic,
        node: rootID,
        payload: toB64(root.publicKey),
        retain: 'log',
      }),
    )
    const page = await handlers['hub/v1/topic/fetch'](
      context(
        {
          topicID: memberTopic,
          proof: toB64(proof({ requesterDID: WITNESS, node: fromB64U(childID) }, child)),
        },
        WITNESS,
      ),
    )
    expect(page.messages.map((message) => message.sequenceID)).toEqual([
      before.sequenceID,
      later.sequenceID,
    ])
    expect(page.head).toBe(later.sequenceID)
  })

  test('a sibling-branch member cannot fetch frames from the adopted branch', async () => {
    const { handlers, prove, publish } = await setup()
    await prove()
    await handlers['hub/v1/chain/bind'](context({ chainID, tags: [memberTag] }))
    const first = await publish()
    const sibling = key(12)
    const siblingNode = deriveNodeID({ chainID: chainBytes, publicKey: sibling.publicKey })
    await publish({
      publishID: 'sibling',
      expectedHead: first.sequenceID,
      rotation: toB64(
        rotation({
          publishID: 'sibling',
          expectedHead: first.sequenceID,
          childKey: sibling.publicKey,
        }),
      ),
    })
    await prove(proof({ requesterDID: WITNESS, node: siblingNode }, sibling), WITNESS)
    await handlers['hub/v1/subscribe'](context({ topicID: memberTopic }, WITNESS))
    await prove(proof({ node: fromB64U(childID) }, child))
    await handlers['hub/v1/chain/control'](
      context({
        statement: toB64(
          signed(
            {
              kind: 'controllerAdoption',
              chainID: chainBytes,
              parent: rootBytes,
              child: fromB64U(childID),
              seq: 1,
            },
            controller,
          ),
        ),
      }),
    )
    await handlers['hub/v1/publish'](
      context({
        topicID: memberTopic,
        node: childID,
        payload: toB64(child.publicKey),
        retain: 'log',
      }),
    )
    const page = await handlers['hub/v1/topic/fetch'](context({ topicID: memberTopic }, WITNESS))
    expect(page.messages).toEqual([])
    expect(page.head).toBeNull()
  })

  test.each(['rendezvous', 'stale node'] as const)(
    'liveHead permits a %s proof without a subscription',
    async (kind) => {
      const { handlers, prove, publish } = await setup()
      await prove()
      await handlers['hub/v1/chain/bind'](context({ chainID, tags: [memberTag] }))
      const bytes =
        kind === 'rendezvous'
          ? signed(
              {
                kind: 'rendezvousProof',
                chainID: chainBytes,
                audience: SERVER,
                requesterDID: WITNESS,
                issuedAt: NOW,
              },
              rendezvous,
            )
          : proof({ requesterDID: WITNESS })
      const first = await publish()
      await prove(proof({ node: fromB64U(childID) }, child))
      await handlers['hub/v1/chain/control'](
        context({
          statement: toB64(
            signed(
              {
                kind: 'controllerAdoption',
                chainID: chainBytes,
                parent: rootBytes,
                child: fromB64U(childID),
                seq: 1,
              },
              controller,
            ),
          ),
        }),
      )
      const next = key(13)
      const second = await publish({
        publishID: 'next',
        expectedHead: first.sequenceID,
        rotation: toB64(
          rotation(
            {
              parent: fromB64U(childID),
              epoch: 9,
              childKey: next.publicKey,
              publishID: 'next',
              expectedHead: first.sequenceID,
            },
            child,
          ),
        ),
      })
      const page = await handlers['hub/v1/topic/fetch'](
        context(
          {
            topicID: commitTopic,
            liveHead: true,
            requireBound: chainID,
            proof: toB64(bytes),
          },
          WITNESS,
        ),
      )
      expect(page).toEqual({ messages: [], head: second.sequenceID, oldest: null, gap: false })
      if (kind === 'rendezvous') {
        for (const topicID of [commitTopic, memberTopic]) {
          await expect(
            handlers['hub/v1/subscribe'](context({ topicID, requireBound: chainID }, WITNESS)),
          ).rejects.toMatchObject({ code: 'KM02', data: { reason: 'PROOF_REQUIRED' } })
          await expect(
            handlers['hub/v1/topic/fetch'](context({ topicID, requireBound: chainID }, WITNESS)),
          ).rejects.toMatchObject({ code: 'KM02', data: { reason: 'PROOF_REQUIRED' } })
        }
        await expect(
          handlers['hub/v1/subscribe'](
            context({ topicID: rendezvousTopic, requireBound: chainID }, WITNESS),
          ),
        ).resolves.toMatchObject({ subscribed: true })
      }
    },
  )

  test.each([memberTopic, rendezvousTopic])(
    'liveHead refuses non-commit topic %s',
    async (topicID) => {
      const { handlers, prove } = await setup()
      await prove()
      await handlers['hub/v1/chain/bind'](context({ chainID, tags: [memberTag] }))
      await expect(
        handlers['hub/v1/topic/fetch'](context({ topicID, liveHead: true })),
      ).rejects.toMatchObject({ code: 'KM02', data: { reason: 'INVALID_PAYLOAD' } })
    },
  )

  test.each(['node', 'rendezvous'] as const)(
    'proof callbacks fire after every successful explicit and inline %s proof',
    async (kind) => {
      const { store, handlers } = await setup()
      const events: Array<{ did: string; chainID: string }> = []
      const chain = createChainLayer({
        store,
        serverDID: SERVER,
        now: () => NOW,
        onProved: (event) => events.push(event),
      })
      await store.recordProof({ chainID, did: DID, nodeID: rootID })
      await handlers['hub/v1/chain/bind'](context({ chainID, tags: [memberTag] }))
      const bytes =
        kind === 'node'
          ? proof()
          : signed(
              {
                kind: 'rendezvousProof',
                chainID: chainBytes,
                audience: SERVER,
                requesterDID: DID,
                issuedAt: NOW,
              },
              rendezvous,
            )
      await chain.prove({ did: DID, proof: bytes })
      await chain.authorizePublish({
        node: rootID,
        did: DID,
        topicID: memberTopic,
        binding: { chainID, kind: 'member' },
        proof: bytes,
      })
      await chain.authorizePublish({
        did: DID,
        topicID: commitTopic,
        binding: { chainID, kind: 'commit' },
        proof: bytes,
        publishID: 'rotation-1',
        expectedHead: null,
        rotation: rotation(),
      })
      for (const action of ['subscribe', 'topic/fetch'] as const) {
        await chain.authorizeRead({ did: DID, topicID: memberTopic, action, proof: bytes })
      }
      expect(events).toEqual(Array.from({ length: 5 }, () => ({ did: DID, chainID })))
      await expect(chain.prove({ did: DID, proof: proof({ audience: WITNESS }) })).rejects.toThrow()
      expect(events).toHaveLength(5)
    },
  )

  test('proofs reject another requester and accept the skew boundaries', async () => {
    const { prove } = await setup()
    await expect(prove(proof({ requesterDID: WITNESS }))).rejects.toSatisfy(invalid)
    for (const issuedAt of [NOW - 300, NOW + 300]) {
      await expect(prove(proof({ issuedAt }))).resolves.toEqual({
        node: rootID,
        live: true,
        adoptedChild: null,
      })
    }
  })

  test('delegations accept the expiry boundaries', async () => {
    for (const notAfter of [NOW, NOW + 900]) {
      const { publish } = await setup()
      await expect(
        publish({
          rotation: toB64(rotation({}, delegate)),
          delegation: toB64(delegation({ notAfter })),
        }),
      ).resolves.toMatchObject({ sequenceID: expect.any(String) })
    }
  })

  test('refuses a rotation signed with another epoch key or committer', async () => {
    const { publish, prove } = await setup()
    await prove()
    await expect(publish({ rotation: toB64(rotation({}, child)) })).rejects.toSatisfy(invalid)
    await expect(
      publish({ rotation: toB64(rotation({ committerDID: WITNESS })) }),
    ).rejects.toSatisfy(invalid)
  })

  test('accepted rotation replay rejects changed bytes and another issuer', async () => {
    const { publish, prove, handlers } = await setup()
    await prove()
    await publish()
    await expect(publish({ rotation: toB64(rotation({ epoch: 9 })) })).rejects.toSatisfy(invalid)
    await expect(
      handlers['hub/v1/publish'](
        context(
          {
            topicID: commitTopic,
            payload: toB64(root.publicKey),
            rotation: toB64(rotation()),
            publishID: 'rotation-1',
            expectedHead: null,
          },
          WITNESS,
        ),
      ),
    ).rejects.toSatisfy(invalid)
    await expect(
      publish({
        expectedHead: undefined,
        retain: 'mailbox',
        proof: '!',
        handover: '!',
        delegation: '!',
        payload: '!',
      }),
    ).resolves.toMatchObject({ sequenceID: expect.any(String) })
  })

  test('uncontrolled chains refuse controller adoption', async () => {
    const { handlers } = await setup()
    const secondGenesis = key(20)
    const secondChain = deriveChainID(secondGenesis.publicKey)
    await handlers['hub/v1/chain/register'](
      context({
        genesisKey: toB64(secondGenesis.publicKey),
        genesis: toB64(
          signed(
            {
              kind: 'genesis',
              chainID: secondChain,
              rootEpoch: 0,
              rootKey: root.publicKey,
              rendezvousKey: rendezvous.publicKey,
              initialControllerKey: null,
              commitTag,
              rendezvousTag,
            },
            secondGenesis,
          ),
        ),
      }),
    )
    const adoption: HubStatement = {
      kind: 'controllerAdoption',
      chainID: secondChain,
      parent: deriveNodeID({ chainID: secondChain, publicKey: root.publicKey }),
      child: deriveNodeID({ chainID: secondChain, publicKey: child.publicKey }),
      seq: 1,
    }
    await expect(
      handlers['hub/v1/chain/control'](context({ statement: toB64(signed(adoption, controller)) })),
    ).rejects.toSatisfy(invalid)
  })

  test.each([true, false])(
    'receive delivery enforces recorded chain proof: %s',
    async (hasProof) => {
      const base = createMemoryStore()
      const abort = new AbortController()
      const store: HubStore = {
        ...base,
        async fetch(params) {
          const result = await base.fetch({ ...params, limit: 1 })
          if (!hasProof) abort.abort()
          return result
        },
      }
      const seen: Array<string> = []
      const { handlers, prove } = await setup({
        store,
        authorize: (req) => {
          seen.push(req.action)
          return req.action === 'receive'
        },
      })
      await prove()
      if (hasProof) await prove(proof({ requesterDID: WITNESS }), WITNESS)
      await handlers['hub/v1/chain/bind'](context({ chainID, tags: [memberTag] }))
      await store.subscribe({
        subscriberDID: WITNESS,
        topicID: memberTopic,
        chain: { chainID, kind: 'member' },
      })
      for (const payload of [root.publicKey, child.publicKey]) {
        await handlers['hub/v1/publish'](
          context({ topicID: memberTopic, node: rootID, payload: toB64(payload) }),
        )
      }
      const frames: Array<unknown> = []
      await handlers['hub/v1/receive']({
        message: { payload: { iss: WITNESS } },
        param: {},
        signal: abort.signal,
        readable: new ReadableStream({
          start(controller) {
            controller.close()
          },
        }),
        writable: new WritableStream({
          write(frame) {
            frames.push(frame)
            abort.abort()
          },
        }),
      } as never)
      expect(frames).toHaveLength(hasProof ? 1 : 0)
      expect(seen).toEqual(['receive'])
    },
  )

  test('unbound topics keep the host hook', async () => {
    const seen: Array<string> = []
    const { handlers } = await setup({
      authorize: (req) => {
        seen.push(req.action)
        return false
      },
    })
    await expect(
      handlers['hub/v1/publish'](context({ topicID: memberTopic, payload: toB64(root.publicKey) })),
    ).rejects.toMatchObject({ code: 'KM04', data: { reason: 'AUTHORIZATION_DENIED' } })
    expect(seen).toEqual(['publish'])
  })
})

test('chain statements compare requester and committer aliases canonically', async () => {
  const identity = await deviceIdentity()
  if (identity.longForm == null) throw new Error('Missing long form')
  const { handlers } = await setup()
  await handlers['hub/v1/chain/prove'](
    context({ proof: toB64(proof({ requesterDID: identity.id })) }, identity.longForm),
  )
  await expect(
    handlers['hub/v1/publish'](
      context(
        {
          topicID: commitTopic,
          payload: toB64(child.publicKey),
          publishID: 'rotation-1',
          expectedHead: null,
          rotation: toB64(rotation({ committerDID: identity.id }, delegate)),
          delegation: toB64(delegation({ requesterDID: identity.id })),
        },
        identity.id,
      ),
    ),
  ).resolves.toMatchObject({ sequenceID: expect.any(String) })
})

test.each(['long-to-short', 'short-to-long'] as const)(
  'key-package lookup uses the canonical owner for %s DIDs',
  async (direction) => {
    const identity = await deviceIdentity()
    if (identity.longForm == null) throw new Error('Missing long form')
    const { handlers } = await setup()
    const owner = direction === 'long-to-short' ? identity.longForm : identity.id
    const target = direction === 'long-to-short' ? identity.id : identity.longForm
    await handlers['hub/v1/keypackage/upload'](context({ keyPackages: ['aGVsbG8='] }, owner))
    await expect(
      handlers['hub/v1/keypackage/fetch'](context({ did: target }, identity.id)),
    ).resolves.toMatchObject({ keyPackages: ['aGVsbG8='] })
  },
)
