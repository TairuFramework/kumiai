import { Client, RequestError } from '@enkaku/client'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { randomIdentity } from '@kokuin/token'
import {
  decodeHubStatement,
  decodeSignedHubStatement,
  deriveBoundTopicID,
  deriveChainID,
  deriveNodeID,
  digestSignedHubStatement,
  encodeSignedHubStatement,
  type HubKeyPair,
  type HubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
} from '@kumiai/hub-chain'
import type { HubStore, PublishParams } from '@kumiai/hub-protocol'
import {
  ChainExistsError,
  ControllerStaleError,
  EpochKeyMismatchError,
  HubErrors,
  type HubProtocol,
  InvalidStatementError,
  NodeUnknownError,
  ProofRequiredError,
  RateLimitedError,
  StaleEpochError,
  SupersededError,
  TopicInUseError,
} from '@kumiai/hub-protocol'
import { createHub, createMemoryStore } from '@kumiai/hub-server'
import { defer } from '@sozai/async'
import { fromB64, fromUTF, toB64, toB64U } from '@sozai/codec'
import { createRuntime } from '@sozai/runtime'
import { expect, test, vi } from 'vitest'

import { HubClient } from '../src/client.js'
import { createHubLike, type HubLikeEvent } from '../src/hub-like.js'
import { createRequestPacer, type RequestPacer } from '../src/request-pacer.js'

const chainErrors = [
  ['CHAIN_EXISTS', ChainExistsError],
  ['TOPIC_IN_USE', TopicInUseError],
  ['STALE_EPOCH', StaleEpochError],
  ['SUPERSEDED', SupersededError],
  ['NODE_UNKNOWN', NodeUnknownError],
  ['CONTROLLER_STALE', ControllerStaleError],
  ['EPOCH_KEY_MISMATCH', EpochKeyMismatchError],
  ['PROOF_REQUIRED', ProofRequiredError],
  ['INVALID_STATEMENT', InvalidStatementError],
] as const

test.each(chainErrors)('preserves %s on a remote refusal', (reason, ErrorClass) => {
  const error = new RequestError(new ErrorClass('chain request refused'))
  expect(error).toMatchObject({
    name: 'RequestError',
    code: HubErrors.params(reason).code,
    data: HubErrors.params(reason).data,
  })
  expect(error).toHaveProperty('message', 'chain request refused')
})

test.each(chainErrors)('%s leaves the hub-like adapter usable', async (reason, ErrorClass) => {
  const transports = new DirectTransports<
    AnyServerMessageOf<HubProtocol>,
    AnyClientMessageOf<HubProtocol>
  >()
  const serverIdentity = randomIdentity()
  const identity = randomIdentity()
  const base = createMemoryStore()
  const publish = base.publish
  let refused = true
  const store = {
    ...base,
    publish: async (params: PublishParams) => {
      if (refused) throw new ErrorClass('chain request refused')
      return await publish(params)
    },
  }
  const hub = createHub({
    authorize: () => true,
    identity: serverIdentity,
    store,
    transport: transports.server,
    purge: false,
  })
  const adapter = createHubLike({
    runtime: createRuntime(),
    localDID: identity.id,
    createClient: () =>
      new Client<HubProtocol>({
        identity,
        serverID: serverIdentity.id,
        transport: transports.client,
      }),
  })
  const topicID = toB64U(crypto.getRandomValues(new Uint8Array(32)))
  const params = { senderDID: identity.id, topicID, payload: fromUTF('member message') }
  try {
    await expect(adapter.publish(params)).rejects.toMatchObject({
      name: 'RequestError',
      code: HubErrors.params(reason).code,
      data: HubErrors.params(reason).data,
    })
    refused = false
    await expect(adapter.publish(params)).resolves.toEqual({ sequenceID: expect.any(String) })
    await adapter.subscribe({ subscriberDID: identity.id, topicID })
    expect((await adapter.fetchTopic?.({ subscriberDID: identity.id, topicID }))?.gap).toBe(false)
  } finally {
    await adapter.dispose()
    await hub.server.dispose()
    await transports.dispose()
  }
})

function signed(statement: HubStatement, signer: HubKeyPair) {
  return encodeSignedHubStatement(signHubStatement({ statement, secretKey: signer.secretKey }))
}

async function chainFixture(
  options: { pacer?: RequestPacer; store?: HubStore; metadata?: boolean; now?: () => number } = {},
) {
  const transports = new DirectTransports<
    AnyServerMessageOf<HubProtocol>,
    AnyClientMessageOf<HubProtocol>
  >()
  const serverIdentity = randomIdentity()
  const identity = randomIdentity()
  const store = options.store ?? createMemoryStore()
  const hub = createHub({
    identity: serverIdentity,
    store,
    transport: transports.server,
    purge: false,
    now: options.now,
  })
  const client = new Client<HubProtocol>({
    identity,
    serverID: serverIdentity.id,
    transport: transports.client,
  })
  const requests = vi.spyOn(client, 'request')
  const api = new HubClient({ client })
  const genesisKey = hubKeyPairFromSeed(new Uint8Array(32).fill(1))
  const root = hubKeyPairFromSeed(new Uint8Array(32).fill(2))
  const child = hubKeyPairFromSeed(new Uint8Array(32).fill(3))
  const rendezvous = hubKeyPairFromSeed(new Uint8Array(32).fill(4))
  const chainID = deriveChainID(genesisKey.publicKey)
  const node = deriveNodeID({ chainID, publicKey: root.publicKey })
  const commitTag = toB64U(new Uint8Array(32).fill(5))
  const topicID = deriveBoundTopicID({ chainID, tag: commitTag })
  await api.registerChain({
    genesisKey: toB64(genesisKey.publicKey),
    genesis: toB64(
      signed(
        {
          kind: 'genesis',
          chainID,
          rootEpoch: 0,
          rootKey: root.publicKey,
          rendezvousKey: rendezvous.publicKey,
          initialControllerKey: options.metadata ? root.publicKey : null,
          commitTag,
          rendezvousTag: toB64U(new Uint8Array(32).fill(6)),
        },
        genesisKey,
      ),
    ),
  })
  const proof = (requesterDID = identity.id) => {
    return toB64(
      signed(
        {
          kind: 'proof',
          chainID,
          node,
          audience: serverIdentity.id,
          requesterDID,
          issuedAt: options.now?.() ?? Math.floor(Date.now() / 1000),
        },
        root,
      ),
    )
  }
  const handoverStatement = signHubStatement({
    statement: {
      kind: 'controllerHandover',
      chainID,
      epoch: 0,
      controllerKey: child.publicKey,
      index: 1,
    },
    secretKey: root.secretKey,
  })
  const handover = options.metadata ? encodeSignedHubStatement(handoverStatement) : null
  const delegation = options.metadata
    ? signed(
        {
          kind: 'delegation',
          chainID,
          parent: node,
          delegateKey: root.publicKey,
          requesterDID: identity.id,
          notAfter: Math.floor(Date.now() / 1000) + 60,
          nonce: new Uint8Array(32).fill(7),
        },
        root,
      )
    : null
  const rotation = signed(
    {
      kind: 'rotation',
      chainID,
      parent: node,
      epoch: 1,
      childKey: child.publicKey,
      committerDID: identity.id,
      commitTopic: topicID,
      expectedHead: null,
      publishID: 'rotation-1',
      handover: options.metadata ? digestSignedHubStatement(handoverStatement) : null,
    },
    root,
  )
  const adapter = createHubLike({
    runtime: createRuntime(),
    localDID: identity.id,
    createClient: () => client,
    pacer: options.pacer,
  })
  const params = {
    senderDID: identity.id,
    topicID,
    payload: fromUTF('rotation'),
    retain: 'log' as const,
    expectedHead: null,
    publishID: 'rotation-1',
    transition: { rotation, handover, delegation },
    proof: async () => proof(),
  }
  const receiverIdentity = randomIdentity()
  const receiverTransports = new DirectTransports<
    AnyServerMessageOf<HubProtocol>,
    AnyClientMessageOf<HubProtocol>
  >()
  hub.server.handle(receiverTransports.server)
  const receiverClient = new Client<HubProtocol>({
    identity: receiverIdentity,
    serverID: serverIdentity.id,
    transport: receiverTransports.client,
  })
  const receiverAPI = new HubClient({ client: receiverClient })
  const receiverClients: Array<Client<HubProtocol>> = []
  const receiverConnections = [receiverTransports]
  const receiver = createHubLike({
    runtime: createRuntime(),
    localDID: receiverIdentity.id,
    backoffBaseMs: 5,
    backoffMaxMs: 20,
    backoffJitter: 0,
    createClient: () => {
      if (receiverClients.length === 0) {
        receiverClients.push(receiverClient)
        return receiverClient
      }
      const next = new DirectTransports<
        AnyServerMessageOf<HubProtocol>,
        AnyClientMessageOf<HubProtocol>
      >()
      receiverConnections.push(next)
      hub.server.handle(next.server)
      const nextClient = new Client<HubProtocol>({
        identity: receiverIdentity,
        serverID: serverIdentity.id,
        transport: next.client,
      })
      receiverClients.push(nextClient)
      return nextClient
    },
  })
  return {
    adapter,
    api,
    requests,
    proof,
    params,
    identity,
    store,
    topicID,
    receiver,
    receiverIdentity,
    receiverAPI,
    otherReceiverDevice: () => {
      const connection = new DirectTransports<
        AnyServerMessageOf<HubProtocol>,
        AnyClientMessageOf<HubProtocol>
      >()
      receiverConnections.push(connection)
      hub.server.handle(connection.server)
      const device = new Client<HubProtocol>({
        identity: receiverIdentity,
        serverID: serverIdentity.id,
        transport: connection.client,
      })
      return { api: new HubClient({ client: device }), dispose: () => device.dispose() }
    },
    reconnectReceiver: async () => {
      await receiverClients.at(-1)?.dispose()
    },
    chainID,
    nodeID: toB64U(node),
    rendezvousProof: () => {
      return toB64(
        signed(
          {
            kind: 'rendezvousProof',
            chainID,
            audience: serverIdentity.id,
            requesterDID: identity.id,
            issuedAt: options.now?.() ?? Math.floor(Date.now() / 1000),
          },
          rendezvous,
        ),
      )
    },
    dispose: async () => {
      await receiver.dispose()
      await adapter.dispose()
      await hub.dispose()
      await Promise.all(receiverConnections.map((connection) => connection.dispose()))
      await transports.dispose()
    },
  }
}

test.each([false, true])(
  'publish carries a signed rotation and fetch returns it as transition (metadata: %s)',
  async (metadata) => {
    const f = await chainFixture({ metadata })
    try {
      await f.api.proveChain({ proof: f.proof() })
      await f.adapter.subscribe({ subscriberDID: f.identity.id, topicID: f.topicID })
      const published = await f.adapter.publish(f.params)
      const publication = f.requests.mock.calls.find(
        ([procedure]) => procedure === 'hub/v1/publish',
      )
      expect(publication?.[1]?.param).not.toHaveProperty('node')
      const page = await f.adapter.fetchTopic({
        subscriberDID: f.identity.id,
        topicID: f.topicID,
        bound: true,
        proof: async () => f.proof(),
      })
      expect(page.messages).toEqual([
        expect.objectContaining({
          sequenceID: published.sequenceID,
          payload: f.params.payload,
          transition: f.params.transition,
          nodeID: f.nodeID,
        }),
      ])
    } finally {
      await f.dispose()
    }
  },
)

test.each([false, true])(
  'receive delivers transition on a rotation frame (metadata: %s)',
  async (metadata) => {
    const f = await chainFixture({ metadata })
    const subscription = f.receiver.receive({
      subscriberDID: f.receiverIdentity.id,
      topicID: f.topicID,
    })
    try {
      await f.receiverAPI.proveChain({ proof: f.proof(f.receiverIdentity.id) })
      await f.receiver.subscribe({
        subscriberDID: f.receiverIdentity.id,
        topicID: f.topicID,
        proof: async () => f.proof(f.receiverIdentity.id),
      })
      const next = subscription[Symbol.asyncIterator]().next()
      await f.adapter.publish(f.params)
      expect((await next).value).toMatchObject({
        transition: f.params.transition,
        nodeID: f.nodeID,
      })
    } finally {
      subscription.return?.()
      await f.dispose()
    }
  },
)

test('the proof factory is called once per attempt, including a rate-limit retry', async () => {
  const base = createMemoryStore()
  let attempts = 0
  const f = await chainFixture({
    store: {
      ...base,
      publish: async (params: PublishParams) => {
        attempts++
        if (attempts === 1) throw new RateLimitedError('retry')
        return await base.publish(params)
      },
    },
  })
  let calls = 0
  try {
    await f.adapter.publish({
      ...f.params,
      proof: async () => {
        calls++
        return calls === 1 ? f.proof() : f.rendezvousProof()
      },
    })
    expect(
      await f.store.getProof({ chainID: toB64U(f.chainID), did: f.identity.id }),
    ).toMatchObject({ rendezvous: true })
    expect(calls).toBe(2)
    expect(attempts).toBe(2)
  } finally {
    await f.dispose()
  }
})

test.each([
  { name: 'bound without proof', bound: true as const, liveHead: undefined, cost: 1 },
  { name: 'bound liveHead', bound: true as const, liveHead: true as const, cost: 1 },
  { name: 'unbound regression guard', bound: undefined, liveHead: undefined, cost: 0 },
])('$name fetch consumes $cost pacer tokens', async ({ bound, liveHead, cost }) => {
  let at = 0
  const sleeps: Array<number> = []
  const pacer = createRequestPacer({
    rate: 1,
    burst: 1,
    monotonicNow: () => at,
    sleep: async (ms) => {
      sleeps.push(ms)
      at += ms
    },
  })
  const f = await chainFixture({ pacer })
  try {
    await f.api.proveChain({ proof: f.proof() })
    await f.adapter.subscribe({ subscriberDID: f.identity.id, topicID: f.topicID })
    sleeps.length = 0
    await f.adapter.fetchTopic({
      subscriberDID: f.identity.id,
      topicID: f.topicID,
      bound,
      liveHead,
    })
    expect(sleeps).toEqual(cost === 1 ? [1000] : [])
  } finally {
    await f.dispose()
  }
})

test.each(['publish', 'fetch'] as const)(
  'the %s proof factory runs after pacer admission',
  async (operation) => {
    let at = 0
    const waiting = defer<void>()
    const grant = defer<void>()
    const pacer = createRequestPacer({
      rate: 1,
      burst: 1,
      monotonicNow: () => at,
      sleep: async (ms) => {
        waiting.resolve()
        await grant.promise
        at += ms
      },
    })
    const f = await chainFixture({ pacer })
    let calls = 0
    try {
      await pacer.acquire()
      const proof = async () => {
        calls++
        return f.proof()
      }
      const published =
        operation === 'publish'
          ? f.adapter.publish({ ...f.params, proof })
          : f.adapter.fetchTopic({
              subscriberDID: f.identity.id,
              topicID: f.topicID,
              bound: true,
              liveHead: true,
              proof,
            })
      await expect(
        Promise.race([waiting.promise.then(() => 'waiting'), published.then(() => 'completed')]),
      ).resolves.toBe('waiting')
      expect(calls).toBe(0)
      grant.resolve()
      await published
      expect(calls).toBe(1)
    } finally {
      grant.resolve()
      await f.dispose()
    }
  },
)

test('liveHead fetch sends a proof without requiring a subscription', async () => {
  const f = await chainFixture()
  let calls = 0
  try {
    await expect(
      f.adapter.fetchTopic({
        subscriberDID: f.identity.id,
        topicID: f.topicID,
        bound: true,
        liveHead: true,
        proof: async () => {
          calls++
          return f.proof()
        },
      }),
    ).resolves.toEqual({
      messages: [],
      head: null,
      oldest: null,
      gap: false,
    })
    expect(calls).toBe(1)
  } finally {
    await f.dispose()
  }
})

test.each(['publish', 'fetch'] as const)(
  '%s propagates proof factory errors unchanged',
  async (operation) => {
    const f = await chainFixture()
    const error = new RequestError(
      HubErrors.params('INVALID_STATEMENT', { message: 'proof signing failed' }),
    )
    const proof = async () => {
      throw error
    }
    try {
      const request =
        operation === 'publish'
          ? f.adapter.publish({ ...f.params, proof })
          : f.adapter.fetchTopic({
              subscriberDID: f.identity.id,
              topicID: f.topicID,
              bound: true,
              proof,
            })
      await expect(request).rejects.toBe(error)
    } finally {
      await f.dispose()
    }
  },
)

test.each([false, true])(
  'a bound subscription replays after 300 s (stale proof: %s)',
  async (stale) => {
    let now = Math.floor(Date.now() / 1000)
    const f = await chainFixture({ now: () => now })
    const events: Array<HubLikeEvent> = []
    const proofs: Array<string> = []
    const first = f.proof(f.receiverIdentity.id)
    f.receiver.events?.on('status', (event) => {
      events.push(event)
    })
    const subscription = f.receiver.receive({
      subscriberDID: f.receiverIdentity.id,
      topicID: f.topicID,
    })
    try {
      await f.receiver.subscribe({
        subscriberDID: f.receiverIdentity.id,
        topicID: f.topicID,
        proof: async () => {
          const proof = stale ? first : f.proof(f.receiverIdentity.id)
          proofs.push(proof)
          return proof
        },
      })
      now += 301
      await f.reconnectReceiver()
      if (stale) {
        await vi.waitFor(() => {
          expect(events.find((event) => event.type === 'subscriptionFailed')).toMatchObject({
            type: 'subscriptionFailed',
            topicID: f.topicID,
            error: expect.objectContaining({
              name: 'RequestError',
              code: 'KM02',
              data: { reason: 'INVALID_STATEMENT' },
            }),
          })
        })
      } else {
        await vi.waitFor(() => {
          expect(events.filter((event) => event.type === 'connected')).toHaveLength(2)
        })
        const replay = proofs[1]
        if (replay == null) throw new Error('missing replay proof')
        expect(
          decodeHubStatement(decodeSignedHubStatement(fromB64(replay)).statement),
        ).toMatchObject({ kind: 'proof', issuedAt: now })
        const next = subscription[Symbol.asyncIterator]().next()
        const published = await f.adapter.publish(f.params)
        expect((await next).value).toMatchObject({
          sequenceID: published.sequenceID,
          nodeID: f.nodeID,
        })
      }
    } finally {
      subscription.return?.()
      await f.dispose()
    }
  },
  5000,
)

test('node-bearing requests enforce publication rules and exact read possession', async () => {
  const f = await chainFixture()
  try {
    await f.api.proveChain({ proof: f.proof() })
    await f.adapter.subscribe({ subscriberDID: f.identity.id, topicID: f.topicID })
    const published = await f.adapter.publish(f.params)
    const before = await f.api.fetchTopic({ topicID: f.topicID })
    const info = await f.api.chainInfo({ chainID: toB64U(f.chainID) })
    for (const options of [
      {},
      { proof: '!' },
      { rotation: '!' },
      { rotation: toB64(f.params.transition.rotation), publishID: f.params.publishID },
    ]) {
      await expect(
        f.api.publish({
          topicID: f.topicID,
          payload: new Uint8Array([2]),
          node: 'P'.repeat(43),
          ...options,
        }),
      ).rejects.toMatchObject({
        code: 'KM02',
        data: { reason: 'INVALID_STATEMENT' },
      })
    }
    await expect(
      f.api.fetchTopic({ topicID: f.topicID, node: 'P'.repeat(43) }),
    ).rejects.toMatchObject({
      code: 'KM02',
      data: { reason: 'PROOF_REQUIRED' },
    })
    await expect(
      f.api.fetchTopic({ topicID: f.topicID, node: 'P'.repeat(43), proof: '!' }),
    ).rejects.toMatchObject({
      code: 'KM02',
      data: { reason: 'INVALID_STATEMENT' },
    })
    await expect(
      f.api.fetchTopic({ topicID: f.topicID, node: f.nodeID, liveHead: true }),
    ).rejects.toMatchObject({
      code: 'KM02',
      data: { reason: 'INVALID_PAYLOAD' },
    })
    expect(await f.api.fetchTopic({ topicID: f.topicID, node: f.nodeID })).toEqual(before)
    expect(await f.api.fetchTopic({ topicID: f.topicID })).toEqual(before)
    expect(before.messages[0]).toMatchObject({ sequenceID: published.sequenceID, node: f.nodeID })
    expect(await f.api.chainInfo({ chainID: toB64U(f.chainID) })).toEqual(info)
  } finally {
    await f.dispose()
  }
})

test('existing member frames carry their stored node and rendezvous frames omit it', async () => {
  const f = await chainFixture()
  const memberTag = toB64U(new Uint8Array(32).fill(8))
  const memberTopic = deriveBoundTopicID({ chainID: f.chainID, tag: memberTag })
  const rendezvousTopic = deriveBoundTopicID({
    chainID: f.chainID,
    tag: toB64U(new Uint8Array(32).fill(6)),
  })
  const subscription = f.receiver.receive({ subscriberDID: f.receiverIdentity.id })
  const iterator = subscription[Symbol.asyncIterator]()
  try {
    await f.api.proveChain({ proof: f.proof() })
    await f.api.bindChain({ chainID: toB64U(f.chainID), tags: [memberTag] })
    await f.receiverAPI.proveChain({ proof: f.proof(f.receiverIdentity.id) })
    for (const topicID of [memberTopic, rendezvousTopic]) {
      await f.api.subscribe({ topicID })
      await f.receiver.subscribe({ subscriberDID: f.receiverIdentity.id, topicID })
      const next = iterator.next()
      await f.adapter.publish({
        senderDID: f.identity.id,
        topicID,
        ...(topicID === memberTopic ? { node: f.nodeID } : {}),
        payload: new Uint8Array([1]),
        retain: 'log',
      })
      const publication = f.requests.mock.calls
        .filter(([procedure]) => procedure === 'hub/v1/publish')
        .at(-1)
      if (topicID === rendezvousTopic) expect(publication?.[1]?.param).not.toHaveProperty('node')
      const frame = (await next).value
      const page = await f.api.fetchTopic({ topicID })
      if (topicID === memberTopic) {
        expect(frame?.nodeID).toBe(f.nodeID)
        expect(page.messages[0]).toHaveProperty('node', f.nodeID)
      } else {
        expect(frame?.nodeID).toBeUndefined()
        expect(page.messages[0]).not.toHaveProperty('node')
      }
    }
  } finally {
    subscription.return?.()
    await f.dispose()
  }
})

test('same-channel proofs do not drain member mailboxes and same-DID acknowledgement is final', async () => {
  const f = await chainFixture()
  const tag = toB64U(new Uint8Array(32).fill(19))
  const topicID = deriveBoundTopicID({ chainID: f.chainID, tag })
  const subscription = f.receiver.receive({ subscriberDID: f.receiverIdentity.id })
  const iterator = subscription[Symbol.asyncIterator]()
  const seen: Array<unknown> = []
  let running = true
  const collecting = (async () => {
    while (running) {
      const item = await iterator.next()
      if (item.done) break
      seen.push(item.value)
    }
  })()
  try {
    await f.api.proveChain({ proof: f.proof() })
    await f.api.bindChain({ chainID: toB64U(f.chainID), tags: [tag] })
    await f.receiver.subscribe({
      subscriberDID: f.receiverIdentity.id,
      topicID,
      proof: async () => f.proof(f.receiverIdentity.id),
    })
    const published = await f.api.publish({
      topicID,
      payload: new Uint8Array([9]),
      node: f.nodeID,
      retain: 'mailbox',
    })
    await vi.waitFor(() => expect(seen).toHaveLength(1))
    await f.receiverAPI.proveChain({ proof: f.proof(f.receiverIdentity.id) })
    await f.receiverAPI.proveChain({ proof: f.proof(f.receiverIdentity.id) })
    expect(seen).toHaveLength(1)
    await f.reconnectReceiver()
    await vi.waitFor(() => expect(seen).toHaveLength(2))
    expect(seen[1]).toEqual(seen[0])
    expect(seen[1]).toMatchObject({ nodeID: f.nodeID, sequenceID: published.sequenceID })
    const ack = vi.spyOn(f.store, 'ack')
    const device = f.otherReceiverDevice()
    const otherDevice = device.api.receive()
    void otherDevice.catch(() => {})
    try {
      await otherDevice.send({ ack: [published.sequenceID] })
      await vi.waitFor(() =>
        expect(ack).toHaveBeenCalledWith({
          recipientDID: f.receiverIdentity.id,
          sequenceIDs: [published.sequenceID],
        }),
      )
      await vi.waitFor(async () =>
        expect(await f.store.listPendingChains({ recipientDID: f.receiverIdentity.id })).toEqual(
          [],
        ),
      )
    } finally {
      await otherDevice.dispose()
      await device.dispose()
    }
    await f.reconnectReceiver()
    await f.receiver.info?.()
    expect(seen).toHaveLength(2)
  } finally {
    running = false
    subscription.return?.()
    await f.dispose()
    await collecting
  }
})
