import {
  deriveBoundTopicID,
  deriveChainID,
  deriveNodeID,
  deriveRendezvousKeyPair,
  encodeSignedHubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
} from '@kumiai/hub-chain'
import {
  testAckConformance,
  testLogHubConformance,
  testMailboxAckConformance,
} from '@kumiai/hub-conformance'
import { InvalidStatementError } from '@kumiai/hub-protocol'
import type { HubPublishParams, MailboxHub } from '@kumiai/hub-tunnel'
import { createMemoryPeerStores, FakeHub } from '@kumiai/rpc-testing'
import { fromB64U, toB64U } from '@sozai/codec'
import { afterEach, expect, onTestFinished, test, vi } from 'vitest'

import { encodeHandshakeFrame, HANDSHAKE_KIND } from '../src/handshake.js'
import { readHubIdentity } from '../src/hub-activation.js'
import { createHubMux, type HubMux } from '../src/hub-mux.js'
import { createAdoptionStore } from './fixtures/adoption-store.js'
import { ScriptedRecoveryHub } from './fixtures/anchored-hub.js'
import { publishCommit } from './fixtures/commits.js'
import { delegatedPeers } from './fixtures/delegated-recovery.js'
import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import { createFakeCrypto, fakeEpochSecret } from './fixtures/fake-crypto.js'
import { createMemoryGroupMLS } from './fixtures/memory-group-mls.js'
import { makeMLSPeer } from './fixtures/peer.js'

const MAX_RETENTION = 30 * 24 * 60 * 60
const MAX_DEPTH = 6

testLogHubConformance({
  supportsInfo: true,
  label: 'FakeHub',
  unsupportedChain: true,
  createHub: (options) => new FakeHub(options),
  maxRetention: MAX_RETENTION,
  maxDepth: MAX_DEPTH,
})

testLogHubConformance({
  supportsInfo: true,
  label: 'DurableFakeHub',
  unsupportedChain: true,
  createHub: (options) => new DurableFakeHub(options),
  maxRetention: MAX_RETENTION,
  maxDepth: MAX_DEPTH,
})

testAckConformance({
  label: 'DurableFakeHub',
  createHub: (options) => new DurableFakeHub(options),
  maxRetention: MAX_RETENTION,
  maxDepth: MAX_DEPTH,
  redeliver: ({ hub, subscriberDID }) => hub.redeliver(subscriberDID),
})

const MUX_LOCAL_DID = 'did:key:mux-mailbox-subject'

type MuxMailboxTestHub = MailboxHub & { redeliver: () => void }

const muxInstances: Array<HubMux> = []

function createMuxMailboxHub(options: {
  maxRetention: number
  maxDepth: number
}): MuxMailboxTestHub {
  const inner = new DurableFakeHub(options)
  const mux = createHubMux({
    hub: inner,
    localDID: MUX_LOCAL_DID,
    onSubscribeFailed: () => {},
  })
  mux.start()
  muxInstances.push(mux)
  return Object.assign(mux.mailbox, {
    redeliver: () => inner.redeliver(MUX_LOCAL_DID),
  })
}

afterEach(async () => {
  await Promise.all(muxInstances.splice(0).map((mux) => mux.dispose()))
})

testMailboxAckConformance({
  label: 'hub-mux mailbox (createHubMux(...).mailbox)',
  createHub: (options) => createMuxMailboxHub(options),
  maxRetention: MAX_RETENTION,
  maxDepth: MAX_DEPTH,
  redeliver: ({ hub }) => hub.redeliver(),
})

testLogHubConformance({
  supportsInfo: true,
  label: 'ScriptedRecoveryHub before registration',
  unsupportedChain: true,
  createHub: (options) =>
    new ScriptedRecoveryHub(hubKeyPairFromSeed(new Uint8Array(32).fill(9)).publicKey, options),
  maxRetention: MAX_RETENTION,
  maxDepth: MAX_DEPTH,
})

test('the activated scripted hub keeps child reads exact and refuses a missing commit transition', async () => {
  const s = await delegatedPeers()
  await publishCommit({
    hub: s.hub,
    hubAnchor: s.hubAnchor,
    senderDID: 'bob',
    recoverySecret: new Uint8Array(32).fill(0x93),
    epoch: 1,
  })
  await s.alice.peer.resync()
  const key = await s.alice.crypto.hubEpochKey()
  const saved = (await s.alice.anchorStore.load())?.proved
  if (saved == null) throw new Error('Missing installed proof')
  expect(saved.nodeID).toBe(
    toB64U(deriveNodeID({ chainID: fromB64U(saved.chainID), publicKey: key.publicKey })),
  )

  const before = s.hub.published.length
  await expect(
    s.hub.publish({
      senderDID: 'alice',
      topicID: s.topic,
      payload: encodeHandshakeFrame({
        kind: HANDSHAKE_KIND.ledgerRequest,
        payload: new Uint8Array([1]),
      }),
      retain: 'log',
    }),
  ).rejects.toBeInstanceOf(Error)
  expect(s.hub.published).toHaveLength(before)
  await expect(
    s.hub.fetchTopic({
      subscriberDID: 'alice',
      topicID: s.topic,
      node: saved.nodeID,
      requireBound: saved.chainID,
      bound: true,
    }),
  ).resolves.toMatchObject({ messages: [], head: null, oldest: null })
})

async function registeredHub(options: { maxDepth?: number } = {}) {
  const genesis = hubKeyPairFromSeed(new Uint8Array(32).fill(9))
  const hubAnchor = { genesisKey: genesis.publicKey, initialControllerKey: null }
  const hub = new ScriptedRecoveryHub(genesis.publicKey, options)
  const recoverySecret = new Uint8Array(32).fill(19)
  const crypto = createFakeCrypto({ hubAnchor, epoch: 1, localDID: 'alice' })
  const mls = createMemoryGroupMLS({ hubAnchor, epoch: 1, recoverySecret })
  const chainID = deriveChainID(genesis.publicKey)
  const identity = await readHubIdentity({ mls })
  if (identity == null) throw new Error('Missing identity')
  const topicID = deriveBoundTopicID({ chainID, tag: identity.commitTag })
  const stores = createMemoryPeerStores()
  await stores.registrationStore.put(
    encodeSignedHubStatement(
      signHubStatement({
        secretKey: genesis.secretKey,
        statement: {
          kind: 'genesis',
          chainID,
          rootEpoch: 1,
          rootKey: (await crypto.hubEpochKey()).publicKey,
          rendezvousKey: deriveRendezvousKeyPair(recoverySecret).publicKey,
          initialControllerKey: null,
          commitTag: identity.commitTag,
          rendezvousTag: identity.rendezvousTag,
        },
      }),
    ),
  )
  const peer = makeMLSPeer({
    hub: hub.connection('alice'),
    localDID: 'alice',
    recoverySecret,
    options: {
      crypto,
      mls,
      registrationStore: stores.registrationStore,
      adoptionObligations: createAdoptionStore().port,
    },
  })
  onTestFinished(() => peer.peer.dispose())
  await peer.peer.resync()
  const parentKey = hubKeyPairFromSeed(
    fakeEpochSecret({ epoch: 1, label: 'kumiai/hub-epoch-key/v1' }),
  )
  const parent = deriveNodeID({ chainID, publicKey: parentKey.publicKey })
  const childKey = (await createFakeCrypto({ hubAnchor, epoch: 2 }).hubEpochKey()).publicKey
  const child = deriveNodeID({ chainID, publicKey: childKey })
  const delegate = hubKeyPairFromSeed(new Uint8Array(32).fill(47))
  const publication = (
    changes: {
      notAfter?: number
      delegationChainID?: Uint8Array
      epoch?: number
      publishID?: string
    } = {},
  ): HubPublishParams => {
    const delegation = encodeSignedHubStatement(
      signHubStatement({
        secretKey: parentKey.secretKey,
        statement: {
          kind: 'delegation',
          chainID: changes.delegationChainID ?? chainID,
          parent,
          requesterDID: 'alice',
          delegateKey: delegate.publicKey,
          notAfter: changes.notAfter ?? Math.floor(Date.now() / 1000) + 60,
          nonce: new Uint8Array(32).fill(5),
        },
      }),
    )
    const publishID = changes.publishID ?? 'delegated-rotation'
    const rotation = encodeSignedHubStatement(
      signHubStatement({
        secretKey: delegate.secretKey,
        statement: {
          kind: 'rotation',
          chainID,
          parent,
          childKey,
          epoch: changes.epoch ?? 2,
          committerDID: 'alice',
          commitTopic: topicID,
          expectedHead: null,
          publishID,
          handover: null,
        },
      }),
    )
    return {
      senderDID: 'alice',
      topicID,
      payload: new Uint8Array([1]),
      retain: 'log',
      expectedHead: null,
      publishID,
      transition: { rotation, delegation, handover: null },
    }
  }
  return {
    hub,
    hubAnchor,
    chainID: toB64U(chainID),
    topicID,
    parent: toB64U(parent),
    child: toB64U(child),
    publication,
  }
}

test.each([
  { name: 'expired delegation', changes: () => ({ notAfter: Math.floor(Date.now() / 1000) - 1 }) },
  {
    name: 'delegation too far in the future',
    changes: () => ({ notAfter: Math.floor(Date.now() / 1000) + 901 }),
  },
  {
    name: 'delegation for another chain',
    changes: () => ({ delegationChainID: new Uint8Array(32) }),
  },
  { name: 'rotation skipping parent epochs', changes: () => ({ epoch: 99 }) },
])('registered scripted hub rejects $name before publication', async ({ changes }) => {
  const f = await registeredHub()
  const before = f.hub.published.length
  await expect(f.hub.publish(f.publication(changes()))).rejects.toBeInstanceOf(
    InvalidStatementError,
  )
  expect(f.hub.published).toHaveLength(before)
  const info = await f.hub.chain.info({ chainID: f.chainID, nodes: [f.child] })
  expect(info.nodes?.[0]?.state).toBeNull()
})

test.each(['publish', 'authorizePublication'] as const)(
  'registered scripted hub rejects commit-node attribution on accepted replay through %s',
  async (operation) => {
    const f = await registeredHub()
    const request = f.publication()
    const accepted = await f.hub.publish(request)
    const before = f.hub.published.length
    await expect(f.hub[operation]({ ...request, node: f.child })).rejects.toBeInstanceOf(
      InvalidStatementError,
    )
    expect(f.hub.published).toHaveLength(before)
    await expect(f.hub.publish(request)).resolves.toEqual(accepted)
  },
)

test('registered scripted hub replays only the exact accepted rotation after delegation expiry and adoption', async () => {
  const f = await registeredHub()
  vi.useFakeTimers({ toFake: ['Date'] })
  onTestFinished(() => {
    vi.useRealTimers()
  })
  const parentCrypto = createFakeCrypto({ hubAnchor: f.hubAnchor, epoch: 1 })
  await f.hub.connection('bob').chain?.prove({
    proof: encodeSignedHubStatement(
      (
        await parentCrypto.signHubProof({
          audience: f.hub.chain.audience,
          requesterDID: 'bob',
          chainID: fromB64U(f.chainID),
          issuedAt: Math.floor(Date.now() / 1000),
        })
      ).signed,
    ),
  })
  const request = f.publication({ notAfter: Math.floor(Date.now() / 1000) })
  const accepted = await f.hub.publish(request)
  const bob = createFakeCrypto({ hubAnchor: f.hubAnchor, epoch: 2 })
  await f.hub.connection('bob').chain?.prove({
    proof: encodeSignedHubStatement(
      (
        await bob.signHubProof({
          audience: f.hub.chain.audience,
          requesterDID: 'bob',
          chainID: fromB64U(f.chainID),
          issuedAt: Math.floor(Date.now() / 1000),
        })
      ).signed,
    ),
  })
  vi.setSystemTime(Date.now() + 2000)
  const info = await f.hub.chain.info({ chainID: f.chainID, nodes: [f.parent] })
  expect(info.nodes?.[0]?.state).toBe('superseded')
  const before = f.hub.published.length
  await expect(f.hub.publish(request)).resolves.toEqual(accepted)
  expect(f.hub.published).toHaveLength(before)
  await expect(f.hub.publish({ ...request, senderDID: 'bob' })).rejects.toBeInstanceOf(
    InvalidStatementError,
  )
  const different = f.publication({ publishID: request.publishID, epoch: 3 })
  await expect(f.hub.publish(different)).rejects.toBeInstanceOf(InvalidStatementError)
})

async function registeredMemberView(options: { maxDepth?: number } = {}) {
  const f = await registeredHub(options)
  await f.hub.publish(f.publication())
  const tag = toB64U(new Uint8Array(32).fill(81))
  const member = deriveBoundTopicID({ chainID: fromB64U(f.chainID), tag })
  await f.hub.connection('alice').chain?.bind({ chainID: f.chainID, tags: [tag] })
  for (const [did, epoch] of [
    ['alice', 2],
    ['bob', 1],
  ] as const) {
    const crypto = createFakeCrypto({ hubAnchor: f.hubAnchor, epoch })
    await f.hub.connection(did).chain?.prove({
      proof: encodeSignedHubStatement(
        (
          await crypto.signHubProof({
            audience: f.hub.chain.audience,
            requesterDID: did,
            chainID: fromB64U(f.chainID),
            issuedAt: Math.floor(Date.now() / 1000),
          })
        ).signed,
      ),
    })
    await f.hub.subscribe({ subscriberDID: did, topicID: member, requireBound: f.chainID })
  }
  const publish = (node: string) =>
    f.hub.publish({
      senderDID: 'alice',
      topicID: member,
      node,
      payload: new Uint8Array([7]),
      retain: 'log',
    })
  return { ...f, member, publish }
}

test('registered scripted hub selects the exact node before limiting an interleaved page', async () => {
  const f = await registeredMemberView()
  const first = await f.publish(f.parent)
  await f.publish(f.child)
  const last = await f.publish(f.parent)
  const result = await f.hub.fetchTopic({
    subscriberDID: 'alice',
    topicID: f.member,
    node: f.parent,
    after: first.sequenceID,
    limit: 1,
    requireBound: f.chainID,
    bound: true,
  })
  expect(result.messages.map((message) => message.sequenceID)).toEqual([last.sequenceID])
  expect(result).toMatchObject({ head: last.sequenceID, oldest: first.sequenceID, gap: false })
})

test('registered scripted hub excludes unproved node metadata and removals from union reads', async () => {
  const f = await registeredMemberView({ maxDepth: 2 })
  await f.publish(f.child)
  const parent = await f.publish(f.parent)
  await f.publish(f.child)
  const result = await f.hub.fetchTopic({
    subscriberDID: 'bob',
    topicID: f.member,
    requireBound: f.chainID,
    bound: true,
  })
  expect(result.messages.map((message) => message.sequenceID)).toEqual([parent.sequenceID])
  expect(result).toMatchObject({ head: parent.sequenceID, oldest: parent.sequenceID, gap: false })
})

test('registered scripted hub never exposes the metadata of an entirely unproved retained view', async () => {
  const f = await registeredMemberView({ maxDepth: 1 })
  await f.publish(f.child)
  await f.publish(f.child)
  await expect(
    f.hub.fetchTopic({
      subscriberDID: 'bob',
      topicID: f.member,
      requireBound: f.chainID,
      bound: true,
    }),
  ).resolves.toMatchObject({ messages: [], head: null, oldest: null, gap: false })
})

test.each(['handover', 'node', 'mailbox', 'missing-head'] as const)(
  'registered scripted hub rejects unsupported fresh rotation input %s',
  async (input) => {
    const f = await registeredHub()
    const request = f.publication()
    if (input === 'handover' && request.transition != null)
      request.transition.handover = new Uint8Array([3])
    if (input === 'node') request.node = f.parent
    if (input === 'mailbox') request.retain = 'mailbox'
    if (input === 'missing-head') delete request.expectedHead
    const before = f.hub.published.length
    await expect(f.hub.publish(request)).rejects.toBeInstanceOf(InvalidStatementError)
    expect(f.hub.published).toHaveLength(before)
  },
)

test('registered scripted hub rejects a fresh rotation reusing an accepted delegation nonce', async () => {
  const f = await registeredHub()
  await f.hub.publish(f.publication())
  const before = f.hub.published.length
  await expect(
    f.hub.publish(f.publication({ publishID: 'another-rotation' })),
  ).rejects.toBeInstanceOf(InvalidStatementError)
  expect(f.hub.published).toHaveLength(before)
})

test('registered scripted hub reports removal gaps only for proved positions after the cursor', async () => {
  const f = await registeredMemberView({ maxDepth: 1 })
  const removed = await f.publish(f.parent)
  await f.publish(f.child)
  await expect(
    f.hub.fetchTopic({
      subscriberDID: 'bob',
      topicID: f.member,
      requireBound: f.chainID,
      bound: true,
    }),
  ).resolves.toMatchObject({ messages: [], head: removed.sequenceID, oldest: null, gap: true })
  await expect(
    f.hub.fetchTopic({
      subscriberDID: 'bob',
      topicID: f.member,
      node: f.parent,
      after: removed.sequenceID,
      requireBound: f.chainID,
      bound: true,
    }),
  ).resolves.toMatchObject({ messages: [], head: removed.sequenceID, oldest: null, gap: false })
})

test('registered scripted hub excludes mailbox positions from retained log metadata', async () => {
  const f = await registeredMemberView()
  const retained = await f.publish(f.parent)
  await f.hub.publish({
    senderDID: 'alice',
    topicID: f.member,
    node: f.parent,
    payload: new Uint8Array([8]),
    retain: 'mailbox',
  })
  await expect(
    f.hub.fetchTopic({
      subscriberDID: 'bob',
      topicID: f.member,
      node: f.parent,
      requireBound: f.chainID,
      bound: true,
    }),
  ).resolves.toMatchObject({ head: retained.sequenceID, oldest: retained.sequenceID, gap: false })
})
