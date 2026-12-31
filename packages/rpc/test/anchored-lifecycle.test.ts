import {
  decodeSignedHubStatement,
  deriveChainID,
  deriveNodeID,
  deriveRendezvousKeyPair,
  encodeSignedHubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
  verifyHubStatement,
} from '@kumiai/hub-chain'
import {
  AuthorizationDeniedError,
  type ChainNodeStatus,
  NodeUnknownError,
  StaleEpochError,
  type StoredMessage,
} from '@kumiai/hub-protocol'
import type { HubChainCapability, HubChainInfo, LogHub, MailboxHubEvent } from '@kumiai/hub-tunnel'
import { createMemoryPeerStores, FakeHub } from '@kumiai/rpc-testing'
import { ed25519 } from '@noble/curves/ed25519.js'
import { fromB64U, fromUTF, toB64U } from '@sozai/codec'
import { defineErrors } from '@sozai/error'
import { EventEmitter } from '@sozai/event'
import { createRuntime, getScheduler } from '@sozai/runtime'
import { afterEach, expect, onTestFinished, test, vi } from 'vitest'

import { createAdoptionCoordinator } from '../src/adoption.js'
import type {
  AdoptionCoordinator,
  ControllerSigner,
  SecurityNotice,
} from '../src/adoption-types.js'
import type { AnchorSlot } from '../src/anchor.js'
import { createAnchorSlotQueue } from '../src/anchor-slot.js'
import { createAnchoredCommitLane } from '../src/anchored-commit.js'
import { type AnchoredLifecycle, createAnchoredLifecycle } from '../src/anchored-lifecycle.js'
import { createAnchoredCommitWalker } from '../src/anchored-walk.js'
import { encodeAppAAD } from '../src/app-aad.js'
import { createAppLane } from '../src/app-lane.js'
import { createAppOutboxAcceptance } from '../src/app-outbox.js'
import type { GroupMLS } from '../src/crypto.js'
import { adaptBusHandlers } from '../src/handlers.js'
import { createHostBoundary, wrapPeerHost } from '../src/host-boundary.js'
import { createRegistrationCoordinator, readHubIdentity } from '../src/hub-activation.js'
import { createHubMux } from '../src/hub-mux.js'
import { createHubProofManager } from '../src/hub-proof.js'
import { createLogDelivery } from '../src/log-delivery.js'
import { createInstalledNodeWatcher } from '../src/node-status.js'
import { createEpochRuntime } from '../src/peer-epoch.js'
import { protocolTopic } from '../src/topic.js'
import { createTopicBindings } from '../src/topic-bindings.js'
import { createTopicResolver } from '../src/topic-resolver.js'
import { createAdoptionStore } from './fixtures/adoption-store.js'
import { createFakeCrypto } from './fixtures/fake-crypto.js'
import { createMemoryCommitJournal } from './fixtures/journal.js'
import { createMemoryGroupMLS, encodeMemoryCommit } from './fixtures/memory-group-mls.js'
import { createMemoryAppOutbox } from './fixtures/outbox.js'
import { chat } from './fixtures/peer.js'

const installedGeneration = {}
const StorageErrors = defineErrors('ST', {
  STORE_DOWN: 'unavailable',
  STORE_UNSURE: 'outcomeUnknown',
  STORE_CORRUPT: 'internal',
})

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

async function fixture(
  controlled = false,
  options: {
    signer?: ControllerSigner
    events?: EventEmitter<{ status: MailboxHubEvent }>
    defaultReporter?: boolean
    epoch?: number
    history?: boolean
    ready?: () => Promise<void>
    beforeObligationsList?: () => Promise<void>
    settleStart?: () => Promise<void>
  } = {},
) {
  const order: Array<string> = []
  const genesis = hubKeyPairFromSeed(new Uint8Array(32).fill(9))
  const anchor = {
    genesisKey: genesis.publicKey,
    initialControllerKey: controlled
      ? hubKeyPairFromSeed(new Uint8Array(32).fill(10)).publicKey
      : null,
  }
  const secret = new Uint8Array(32).fill(11)
  const epoch = options.epoch ?? 1
  const crypto = createFakeCrypto({ hubAnchor: anchor, epoch })
  const mls = createMemoryGroupMLS({
    hubAnchor: anchor,
    epoch: 1,
    recoverySecret: secret,
    localDID: options.history ? 'did:peer:4zAlice' : undefined,
    onAdvance: (epoch) => crypto.setEpoch(epoch),
  })
  const initialControllerKey = anchor.initialControllerKey
  if (initialControllerKey != null)
    mls.hubController = async () => ({
      key: initialControllerKey,
      index: 0,
      history: [initialControllerKey],
    })
  mls.exportRecoverySecret = () => secret.slice()
  let durable: AnchorSlot = { anchor: { secret: new Uint8Array([1]), epoch: 1 }, proved: null }
  const registrationStore = createMemoryPeerStores().registrationStore
  const boundary = createHostBoundary()
  const store = {
    load: vi
      .fn(async () => structuredClone(durable))
      .mockImplementationOnce(async () => {
        order.push('localLoad')
        return structuredClone(durable)
      }),
    save: vi.fn(async (slot: AnchorSlot) => {
      order.push('slot.save')
      durable = structuredClone(slot)
    }),
  }
  const slots = createAnchorSlotQueue({ store: boundary.wrap(store) })
  await slots.load()
  const hubAnchor = mls.hubAnchor
  vi.spyOn(mls, 'hubAnchor').mockImplementationOnce(async () => {
    order.push('identity')
    return hubAnchor()
  })
  const identity = await readHubIdentity({ mls })
  if (identity == null) throw new Error('Missing identity')
  const chainBytes = deriveChainID(genesis.publicKey)
  const node = async (epoch: number) =>
    toB64U(
      deriveNodeID({
        chainID: chainBytes,
        publicKey: (await createFakeCrypto({ hubAnchor: anchor, epoch }).hubEpochKey()).publicKey,
      }),
    )
  const root = await node(0)
  const installed = await node(1)
  const child = await node(2)
  const nodes = new Map<string, ChainNodeStatus>(
    [root, installed, child].map((nodeID) => [
      nodeID,
      { nodeID, state: 'live', adoptedChild: null, head: null },
    ]),
  )
  const bytes = encodeSignedHubStatement(
    signHubStatement({
      secretKey: genesis.secretKey,
      statement: {
        kind: 'genesis',
        chainID: chainBytes,
        rootEpoch: 0,
        rootKey: (await createFakeCrypto({ hubAnchor: anchor, epoch: 0 }).hubEpochKey()).publicKey,
        rendezvousKey: deriveRendezvousKeyPair(secret).publicKey,
        initialControllerKey: anchor.initialControllerKey,
        commitTag: identity.commitTag,
        rendezvousTag: identity.rendezvousTag,
      },
    }),
  )
  const adoptionStore = createAdoptionStore().port
  const obligations = {
    ...adoptionStore,
    list: async () => {
      await options.beforeObligationsList?.()
      return adoptionStore.list()
    },
  }
  const journal = createMemoryCommitJournal()
  const notices: Array<SecurityNotice> = []
  const errors: Array<unknown> = []
  const noticeCallback = vi.fn(async (notice: SecurityNotice) => {
    notices.push(notice)
  })
  const host = wrapPeerHost(boundary, {
    crypto,
    mls,
    anchorStore: store,
    adoptionObligations: obligations,
    journal,
    registrationStore,
    controllerSigner: options.signer,
    onSecurityNotice: noticeCallback,
    onError: ({ error }: { error: unknown }) => {
      errors.push(error)
    },
  })
  const abort = new AbortController()
  const hub: LogHub = new FakeHub()
  hub.chain = {
    audience: 'did:key:hub',
    register: vi.fn<HubChainCapability['register']>(async (query) => {
      const value = verifyHubStatement({
        signed: decodeSignedHubStatement(query.genesis),
        publicKey: query.genesisKey,
        kind: 'genesis',
      })
      if (
        toB64U(query.genesisKey) !== toB64U(anchor.genesisKey) ||
        toB64U(query.genesis) !== toB64U(bytes) ||
        toB64U(value.chainID) !== identity.chainID
      )
        throw new Error('Invalid registration')
      return { chainID: identity.chainID }
    }),
    async bind() {
      throw new Error('Unexpected bind')
    },
    async control() {
      throw new Error('Unexpected control')
    },
    info: vi.fn<HubChainCapability['info']>(
      async ({ chainID, nodes: requested }): Promise<HubChainInfo> => {
        if (chainID !== identity.chainID) throw new NodeUnknownError()
        return {
          genesis: bytes,
          controllerKey: anchor.initialControllerKey,
          controllerIndex: 0,
          controllerSeq: 0,
          handovers: [],
          nodes: (requested ?? []).map(
            (nodeID) =>
              nodes.get(nodeID) ?? { nodeID, state: null, adoptedChild: null, head: null },
          ),
        }
      },
    ),
    prove: vi.fn<HubChainCapability['prove']>(async ({ proof }) => {
      order.push('prove')
      const key = await crypto.hubEpochKey()
      const statement = verifyHubStatement({
        signed: decodeSignedHubStatement(proof),
        publicKey: key.publicKey,
        kind: 'proof',
      })
      const nodeID = toB64U(statement.node)
      if (
        toB64U(statement.chainID) !== identity.chainID ||
        statement.audience !== 'did:key:hub' ||
        statement.requesterDID !== 'did:peer:4zAlice' ||
        statement.issuedAt !== 100 ||
        nodeID !== (await node(crypto.epoch())) ||
        nodes.get(nodeID)?.state == null
      )
        throw new NodeUnknownError()
      return { node: nodeID, live: nodes.get(nodeID)?.state === 'live', adoptedChild: null }
    }),
  }
  const gate = {
    expectedStoreID: 'store',
    ready: vi.fn(async () => {
      order.push('connectionGate')
      await options.ready?.()
    }),
    drained: vi.fn(async () => {}),
  }
  const checkedHub: LogHub = {
    ...hub,
    events: options.events,
    connectionGate: gate,
    chain: hub.chain,
    publish: (params) => hub.publish(params),
    subscribe: (params) => hub.subscribe(params),
    fetchTopic: (params) => hub.fetchTopic(params),
    receive: (params) => hub.receive(params),
  }
  const proofs = createHubProofManager({
    identity,
    crypto: host.crypto,
    hub: checkedHub,
    slots,
    localDID: 'did:peer:4zAlice',
    now: () => 100_000,
    signal: abort.signal,
    exportRecoverySecret: async () => secret.slice(),
    onRefused: (error) => lifecycle.proofRefused(error),
  })
  const registration = createRegistrationCoordinator({
    identity,
    crypto: host.crypto,
    mls: host.mls,
    chain: () => checkedHub.chain,
    store: host.registrationStore,
    signal: abort.signal,
  })
  const verify = registration.verify
  registration.verify = async () => {
    order.push('genesis')
    return verify()
  }
  const saved = proofs.checkSaved
  proofs.checkSaved = async () => {
    order.push('savedProofCheck')
    return saved()
  }
  const prove = proofs.proveInstalled
  proofs.proveInstalled = async () => {
    order.push('installedOrRProof')
    return prove()
  }
  let tail = Promise.resolve()
  let inLane = false
  const runInLane = <TResult>(work: () => Promise<TResult>) => {
    const pending = tail.then(async () => {
      inLane = true
      try {
        return await work()
      } finally {
        inLane = false
      }
    })
    tail = pending.then(
      () => {},
      () => {},
    )
    return pending
  }
  const replay = vi.fn(async () => {
    expect(inLane).toBe(true)
    order.push('replay')
  })
  const catchUp = vi.fn(async (): Promise<'complete' | 'stranded'> => {
    expect(inLane).toBe(true)
    order.push('catchUp')
    return 'complete'
  })
  const coordinators: Array<AdoptionCoordinator> = []
  const coordinator = vi.fn(() => {
    order.push('coordinator')
    const value = createAdoptionCoordinator({
      groupID: identity.commitTopicID,
      genesisKey: { alg: 'Ed25519', bytes: anchor.genesisKey },
      obligations: host.adoptionObligations,
      journal: host.journal,
      mls: host.mls,
      chain: () => checkedHub.chain,
      runInLane,
      replayJournal: replay,
      catchUp,
      readProved: async () => (await slots.load())?.proved ?? null,
      onSecurityNotice: host.onSecurityNotice,
      onError: host.onError,
      signer: host.controllerSigner,
    })
    coordinators.push(value)
    return value
  })
  const statuses = vi.fn((_status: ChainNodeStatus) => {})
  const scheduler = getScheduler(createRuntime())
  const watcher = vi.fn(() =>
    createInstalledNodeWatcher({
      scheduler,
      identity,
      chain: () => checkedHub.chain,
      signal: abort.signal,
      onStatus: (status) => {
        order.push('classification')
        statuses(status)
      },
    }),
  )
  const prepare = vi.fn(async () => {
    order.push('prepare')
  })
  const activate = vi.fn(async () => {
    order.push('controlLanes', 'runtime')
  })
  const publishingAtActivation: Array<boolean> = []
  const onProved = vi.fn((_event: { epoch: number }) => {})
  const onActivated = vi.fn(() => {
    publishingAtActivation.push(lifecycle.isPublishing())
  })
  const lifecycle: AnchoredLifecycle = createAnchoredLifecycle({
    scheduler,
    identity,
    hub: checkedHub,
    registration,
    proofs,
    slots,
    coordinator,
    watcher,
    runInLane,
    settleStart: options.settleStart ?? (async () => {}),
    replayJournal: replay,
    prepare,
    activate,
    onActivated,
    onProved,
    onError: options.defaultReporter ? undefined : host.onError,
    onSecurityNotice: host.onSecurityNotice,
    signal: abort.signal,
  })
  cleanups.push(async () => {
    lifecycle.dispose()
    abort.abort()
    boundary.close()
    await lifecycle.drained()
    await boundary.drained(tail)
  })
  return {
    scheduler,
    lifecycle,
    order,
    nodes,
    installed,
    child,
    root,
    crypto,
    mls,
    identity,
    hub: checkedHub,
    gate,
    proofs,
    slots,
    store,
    durable: () => durable,
    notices,
    errors,
    coordinator,
    coordinators,
    watcher,
    statuses,
    prepare,
    activate,
    onActivated,
    onProved,
    publishingAtActivation,
    replay,
    catchUp,
    boundary,
    host,
    runInLane,
    journal,
    obligations,
    noticeCallback,
    registrationStore,
    bytes,
    initialControllerKey,
    chain: hub.chain,
    abort,
  }
}

type Fixture = Awaited<ReturnType<typeof fixture>>

async function composeStartupHistory(f: Fixture) {
  const trace: Array<string> = []
  const localDID = 'did:peer:4zAlice'
  const senderDID = 'did:peer:4zBob'
  const source = 'hub:store'
  const resolver = createTopicResolver({ chainID: fromB64U(f.identity.chainID) })
  const anchor = { secret: new Uint8Array(32).fill(7), epoch: 1 }
  const appTag = protocolTopic({ ...anchor, protocol: 'chat' })
  const topicID = resolver.resolve(appTag)
  const node = async (epoch: number) => {
    const key = await createFakeCrypto({ hubAnchor: f.identity.anchor, epoch }).hubEpochKey()
    return toB64U(deriveNodeID({ chainID: fromB64U(f.identity.chainID), publicKey: key.publicKey }))
  }
  const third = await node(3)
  f.nodes.set(third, { nodeID: third, state: 'live', adoptedChild: null, head: null })
  const inactive = () => {
    expect(f.activate).not.toHaveBeenCalled()
    expect(() => f.lifecycle.assertPublishing()).toThrow()
  }
  const status = async () => {
    const position = await f.proofs.position()
    const result = await f.chain.info({ chainID: f.identity.chainID, nodes: [position.nodeID] })
    const installed = result.nodes?.[0]
    if (installed == null) throw new Error('Missing installed status')
    return installed
  }
  const bindings = createTopicBindings({
    source,
    identity: f.identity,
    hub: f.hub,
    proofs: f.proofs,
    localDID,
    installedStatus: status,
    loadTrustedCursor: async () => null,
    signal: f.abort.signal,
  })
  const rollbacks: Array<unknown> = []
  bindings.events.on('rollbackSuspected', (position) => {
    rollbacks.push(position)
  })
  onTestFinished(() => expect(rollbacks).toEqual([]))
  const prepare = bindings.prepare
  vi.spyOn(bindings, 'prepare').mockImplementation(async (query) => {
    const result = await prepare(query)
    if (query.tag === appTag) {
      inactive()
      expect(query.historical).toBe(true)
      trace.push(`prepare:${f.crypto.epoch()}`)
    }
    return result
  })
  f.hub.subscribe = vi.fn(async ({ topicID: requested, requireBound }) => {
    if (
      ![topicID, f.identity.commitTopicID].includes(requested) ||
      requireBound !== f.identity.chainID
    )
      throw new Error('Unexpected historical subscription')
  })
  const messages = new Map<string, StoredMessage>()
  for (const epoch of [1, 2]) {
    const sender = createFakeCrypto({ epoch, localDID: senderDID })
    const installed = await node(epoch)
    messages.set(installed, {
      topicID,
      sequenceID: `app-${epoch}`,
      senderDID,
      nodeID: installed,
      binding: { chainID: f.identity.chainID, kind: 'member' },
      payload: await sender.wrap({
        bytes: fromUTF(
          JSON.stringify({ payload: { typ: 'event', prc: 'chat/posted', data: { epoch } } }),
        ),
        aad: encodeAppAAD({ topicID, intent: 'log' }),
      }),
    })
  }
  const rotation = createFakeCrypto({ hubAnchor: f.identity.anchor, epoch: 2 }).signRotation({
    childEpoch: 3,
    transcript: {
      chainID: fromB64U(f.identity.chainID),
      committerDID: senderDID,
      commitTopic: f.identity.commitTopicID,
      expectedHead: null,
      publishID: 'incoming',
    },
  })
  const incoming: StoredMessage = {
    topicID: f.identity.commitTopicID,
    sequenceID: 'commit-2',
    senderDID,
    nodeID: f.child,
    binding: { chainID: f.identity.chainID, kind: 'commit' },
    payload: encodeMemoryCommit({ epoch: 2, committerDID: senderDID }),
    transition: {
      rotation: encodeSignedHubStatement(rotation.signed),
      handover: null,
      delegation: null,
    },
  }
  f.hub.fetchTopic = vi.fn(async (query) => {
    inactive()
    if (query.requireBound !== f.identity.chainID || query.bound !== true || query.node == null)
      throw new Error('Unguarded history fetch')
    const message =
      query.topicID === topicID
        ? messages.get(query.node)
        : query.topicID === f.identity.commitTopicID && query.node === f.child
          ? incoming
          : undefined
    if (query.topicID === topicID) trace.push(`fetch:${f.crypto.epoch()}`)
    const page =
      message != null && (query.after == null || message.sequenceID > query.after) ? [message] : []
    return {
      messages: page,
      head: message?.sequenceID ?? null,
      oldest: message?.sequenceID ?? null,
      gap: false,
    }
  })
  const mux = createHubMux({
    hub: f.hub,
    localDID,
    assertPublishing: () => f.lifecycle.assertPublishing(),
  })
  mux.start()
  const listener = vi.spyOn(mux, 'onInbound')
  const appLane = createAppLane({
    logSource: source,
    mux,
    crypto: f.crypto,
    localDID,
    protocols: { chat },
    eventHandlers: new Map([
      [
        'chat',
        adaptBusHandlers({
          protocol: chat,
          handlers: {
            'chat/posted': () => {
              trace.push(`deliver:${f.crypto.epoch()}`)
            },
          },
        }).events,
      ],
    ]),
    retentionSeconds: 60,
    anchor: () => anchor,
    groupID: () => f.identity.commitTopicID,
    prepare: () => bindings.prepare({ tag: appTag, historical: true }),
    cursorKey: async () => {
      const position = await f.proofs.position()
      return {
        source,
        topicID,
        authority: {
          audience: position.audience,
          chainID: position.chainID,
          nodeID: position.nodeID,
        },
      }
    },
  })
  const commitLane = createAnchoredCommitLane({
    identity: f.identity,
    localDID,
    hub: f.hub,
    mls: f.host.mls,
    journal: f.journal,
    obligations: f.obligations,
    proofs: f.proofs,
    checkInLane: async () => {
      throw new Error('Unexpected recursive coordinator')
    },
    installedStatus: status,
    prepareAfterAdvance: async () => {
      await bindings.prepare({ tag: f.identity.commitTag, historical: true })
    },
    signal: f.abort.signal,
  })
  const historyWatcher = createInstalledNodeWatcher({
    scheduler: getScheduler(createRuntime()),
    identity: f.identity,
    chain: () => f.hub.chain,
    onStatus: () => {},
    signal: f.abort.signal,
  })
  const failedChecks: Array<unknown> = []
  historyWatcher.events.on('checkFailed', ({ error }) => {
    failedChecks.push(error)
  })
  onTestFinished(() => expect(failedChecks).toEqual([]))
  const outbox = createMemoryAppOutbox()
  const walker = createAnchoredCommitWalker({
    source,
    localDID: 'did:peer:4zAlice',
    identity: f.identity,
    mux,
    mls: f.host.mls,
    outbox,
    proofs: f.proofs,
    bindings,
    watcher: historyWatcher,
    drain: async () => {
      await appLane.deliver()
    },
    findUndecodable: () => undefined,
    onWalked: () => {},
    onStranded: () => {},
    apply: (message) =>
      f.host.mls.processCommit({
        commit: message.payload,
        context: { senderDID: message.senderDID },
        transition:
          message.transition == null
            ? undefined
            : { ...message.transition, topicID: message.topicID },
      }),
    afterAdvance: async () => {
      inactive()
      appLane.reset()
    },
    onError: (error) => {
      throw error
    },
    signal: f.abort.signal,
  })
  const commit = f.mls.buildCommit()
  await f.journal.put({
    publishID: 'accepted',
    expectedHead: null,
    acceptedAs: 'commit-1',
    epoch: 1,
    commit,
    journal: commit,
    bodies: [],
    tokens: [],
    kind: 'ledger',
  })
  f.replay.mockImplementationOnce(async () => {
    f.order.push('replay')
    const entry = await f.host.journal.get()
    if (entry?.acceptedAs == null) throw new Error('Missing accepted replay')
    await appLane.deliver()
    inactive()
    expect(listener).not.toHaveBeenCalled()
    f.mls.adopt(entry.journal)
    trace.push('replay.advance')
    await commitLane.adopted()
    await f.host.journal.clear({ publishID: entry.publishID, outcome: 'installed' })
    appLane.reset()
  })
  f.catchUp.mockImplementationOnce(async () => {
    f.order.push('catchUp')
    expect(await walker.walk()).toBe(true)
    trace.push('catchUp.advance')
    expect(listener).not.toHaveBeenCalled()
    inactive()
    return 'complete'
  })
  cleanups.unshift(async () => {
    appLane.dispose()
    historyWatcher.dispose()
    await walker.drained()
    await bindings.drained()
    await historyWatcher.drained()
    await mux.dispose()
  })
  return { trace, outbox, third }
}

test('startup remains closed until the full in-lane lifecycle succeeds', async () => {
  const f = await fixture(false, { history: true })
  const history = await composeStartupHistory(f)
  expect(() => f.lifecycle.assertPublishing()).toThrow()
  await f.lifecycle.check({ trigger: 'startup' })
  const meaningful = f.order.filter((item) => !['prove', 'slot.save'].includes(item))
  expect(
    meaningful.filter(
      (item, index) =>
        !['connectionGate', 'installedOrRProof', 'savedProofCheck'].includes(item) ||
        index === meaningful.indexOf(item),
    ),
  ).toEqual([
    'localLoad',
    'identity',
    'connectionGate',
    'genesis',
    'savedProofCheck',
    'installedOrRProof',
    'coordinator',
    'replay',
    'catchUp',
    'classification',
    'prepare',
    'controlLanes',
    'runtime',
  ])
  expect(history.trace).toEqual([
    'prepare:1',
    'fetch:1',
    'deliver:1',
    'replay.advance',
    'prepare:2',
    'fetch:2',
    'deliver:2',
    'catchUp.advance',
  ])
  expect(f.crypto.epoch()).toBe(3)
  expect(f.durable().proved?.nodeID).toBe(history.third)
  expect(await f.journal.get()).toBeNull()
  expect((await history.outbox.getCommitCursor())?.epoch).toBe(3)
  expect(() => f.lifecycle.assertPublishing()).not.toThrow()
})

test('reconnect verifies durable evidence before proof and reopening', async () => {
  const f = await fixture()
  await f.lifecycle.check({ trigger: 'startup' })
  f.lifecycle.disconnect()
  expect(() => f.lifecycle.assertPublishing()).toThrow()
  f.order.length = 0
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  f.gate.ready.mockImplementationOnce(async () => {
    entered.resolve()
    await release.promise
  })
  const reconnect = f.lifecycle.check({ trigger: 'reconnect' })
  await entered.promise
  const openedBeforeCheck = (() => {
    try {
      f.lifecycle.assertPublishing()
      return true
    } catch {
      return false
    }
  })()
  expect(openedBeforeCheck).toBe(false)
  expect(f.order).toEqual([])
  release.resolve()
  await reconnect
  expect(
    f.order.filter((item) => ['savedProofCheck', 'prove', 'slot.save'].includes(item)).slice(0, 3),
  ).toEqual(['savedProofCheck', 'prove', 'slot.save'])
  expect(() => f.lifecycle.assertPublishing()).not.toThrow()
  f.lifecycle.disconnect()
  f.prepare.mockRejectedValueOnce(new Error('subscription refused'))
  await expect(f.lifecycle.check({ trigger: 'reconnect' })).rejects.toThrow('subscription refused')
  expect(() => f.lifecycle.assertPublishing()).toThrow()
  await f.lifecycle.check({ trigger: 'reconnect' })
  expect(() => f.lifecycle.assertPublishing()).not.toThrow()
  expect(f.prepare).toHaveBeenCalledTimes(4)
})

test('the watcher check and the activation retry wait in the given scheduler until disposal', async () => {
  const f = await fixture()
  const names = () => f.scheduler.pending().map(({ name }) => name)
  await f.lifecycle.check({ trigger: 'startup' })
  expect(names()).toEqual(['installed-node-check'])
  f.prepare.mockRejectedValueOnce(new Error('prepare unavailable'))
  await expect(f.lifecycle.check({ trigger: 'reconnect' })).rejects.toThrow('prepare unavailable')
  expect(names()).toEqual(['anchored-activation-retry'])
  f.lifecycle.dispose()
  expect(names()).toEqual([])
})

test('disconnect drains a permanently disposed watcher before reconnect resumes watching', async () => {
  vi.useFakeTimers()
  const f = await fixture()
  await f.lifecycle.check({ trigger: 'startup' })
  const chain = f.hub.chain
  if (chain == null) throw new Error('Missing chain')
  const info = chain.info
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  chain.info = async (query) => {
    entered.resolve()
    await release.promise
    return info(query)
  }
  const current = f.watcher.mock.results[0]?.value
  if (current == null) throw new Error('Missing watcher')
  const lookup = current.check().catch(() => {})
  await entered.promise
  f.lifecycle.disconnect()
  const callbacks = f.statuses.mock.calls.length
  let successorArmed = false
  const reconnect = f.lifecycle.check({ trigger: 'reconnect' }).then(() => {
    successorArmed = true
  })
  await Promise.resolve()
  expect(f.watcher).toHaveBeenCalledTimes(1)
  expect(successorArmed).toBe(false)
  release.resolve()
  await lookup
  expect(f.statuses).toHaveBeenCalledTimes(callbacks)
  expect(vi.getTimerCount()).toBe(0)
  chain.info = info
  await reconnect
  expect(f.watcher).toHaveBeenCalledTimes(2)
  expect(f.statuses).toHaveBeenLastCalledWith(expect.objectContaining({ state: 'live' }))
  expect(vi.getTimerCount()).toBe(1)
  const count = f.statuses.mock.calls.length
  await vi.advanceTimersByTimeAsync(2000)
  expect(f.statuses).toHaveBeenCalledTimes(count + 1)
  const proved = f.durable().proved
  if (proved == null) throw new Error('Missing saved proof')
  current.replace({ ...proved, root: false })
  current.trigger()
  expect(f.statuses).toHaveBeenCalledTimes(count + 1)
  expect(vi.getTimerCount()).toBe(1)
})

test('live superseded dead and unknown authority have distinct gates', async () => {
  const publishingStates: Record<string, boolean> = {}
  for (const state of ['live', 'superseded', 'dead', null] as const) {
    const f = await fixture()
    f.nodes.set(f.installed, {
      nodeID: f.installed,
      state,
      adoptedChild: state === 'superseded' ? f.child : null,
      head: null,
    })
    await f.lifecycle.check({ trigger: 'startup' }).catch(() => {})
    try {
      f.lifecycle.assertPublishing()
      publishingStates[state ?? 'unknown'] = true
    } catch {
      publishingStates[state ?? 'unknown'] = false
    }
    if (state === 'superseded') {
      const supersededCatchUpAttackNotices = f.notices.filter((notice) =>
        ['forkDetected', 'superseded'].includes(notice.kind),
      )
      expect(supersededCatchUpAttackNotices).toEqual([])
      f.catchUp.mockImplementationOnce(async () => {
        f.mls.adopt(f.mls.buildCommit())
        await f.proofs.proveInstalled()
        return 'complete'
      })
      await f.lifecycle.check({ trigger: 'reconnect' })
      expect(() => f.lifecycle.assertPublishing()).not.toThrow()
    }
    if (state === 'dead') {
      expect(f.notices).toEqual([
        expect.objectContaining({
          kind: 'superseded',
          nodeID: f.installed,
          groupID: f.identity.commitTopicID,
        }),
      ])
      await f.lifecycle.check({ trigger: 'reconnect' })
      expect(f.notices).toHaveLength(1)
      await expect(f.proofs.rendezvousProof()).resolves.toEqual(expect.any(String))
      expect(
        (await f.hub.chain?.info({ chainID: f.identity.chainID, nodes: [f.root] }))?.nodes?.[0]
          ?.state,
      ).toBe('live')
    }
  }
  expect(publishingStates).toEqual({ live: true, superseded: false, dead: false, unknown: false })
})

test('propagation and stale epoch retries preserve queued work', async () => {
  vi.useFakeTimers()
  const f = await fixture()
  const chain = f.hub.chain
  if (chain == null) throw new Error('Missing chain')
  const info = chain.info
  chain.info = async () => {
    throw new NodeUnknownError()
  }
  const outbox = createMemoryAppOutbox()
  const queued = {
    seq: 0,
    protocol: 'chat',
    prc: 'posted',
    data: new Uint8Array([1, 2, 3]),
    lastAttempt: null,
  }
  await outbox.put(queued)
  const originalQueuedWork = await outbox.list()
  const mux = createHubMux({
    hub: f.hub,
    localDID: 'did:peer:4zAlice',
    assertPublishing: () => f.lifecycle.assertPublishing(),
  })
  mux.start()
  const attemptQueuedWork = async (attempts: number) => {
    const queue = createAppOutboxAcceptance({
      scheduler: getScheduler(createRuntime()),
      outbox,
      limit: 4,
      admission: () => ({ epoch: 1, admissible: true }),
    })
    await queue.ready()
    const publish = vi.fn((frame: { topicID: string; payload: Uint8Array }) =>
      mux.publish({ ...frame, retain: 'log' }),
    )
    const remove = vi.spyOn(outbox, 'remove')
    const delivery = createLogDelivery({
      queue,
      ready: async () => {},
      floor: () => ({ epoch: 1, position: null, covered: true }),
      held: () => false,
      probe: async () => ({ messages: [], head: null, oldest: null, gap: false }),
      pull: async () => {
        throw new Error('Unexpected pull')
      },
      heal: async () => {
        throw new Error('Unexpected heal')
      },
      seal: async (entry) => ({
        topicID: f.identity.commitTopicID,
        payload: entry.data,
        floor: { epoch: 1, position: null, covered: true },
      }),
      put: (entry) => outbox.put(entry),
      publish,
      remove: (seq) => outbox.remove(seq),
      clear: () => outbox.clear(),
      cleared: () => {
        throw new Error('Unexpected removal')
      },
      deliveredWindowMs: 60_000,
      deliveredLimit: 4,
    })
    try {
      delivery.trigger()
      await vi.advanceTimersByTimeAsync(0)
      expect(publish).toHaveBeenCalledExactlyOnceWith({
        topicID: f.identity.commitTopicID,
        payload: queued.data,
        floor: { epoch: 1, position: null, covered: true },
      })
      await expect(publish.mock.results[0]?.value).rejects.toThrow('publication is blocked')
      const queuedAppWork = await outbox.list()
      expect(queuedAppWork.map((entry) => ({ ...entry, lastAttempt: null }))).toEqual(
        originalQueuedWork,
      )
      expect(queuedAppWork[0]?.lastAttempt).toEqual({ epoch: 1, floor: null, attempts })
      expect(queue.entries()).toEqual(queuedAppWork)
      expect(remove).not.toHaveBeenCalled()
    } finally {
      delivery.close()
      queue.close()
    }
  }
  await expect(f.lifecycle.check({ trigger: 'startup' })).rejects.toThrow()
  await attemptQueuedWork(1)
  const unknownDelays: Array<number> = []
  for (const delay of [
    2000, 4000, 8000, 16000, 60000, 120000, 240000, 480000, 960000, 1920000, 3600000,
  ]) {
    const before = vi.getMockedSystemTime()?.getTime() ?? Date.now()
    await vi.advanceTimersToNextTimerAsync()
    unknownDelays.push((vi.getMockedSystemTime()?.getTime() ?? Date.now()) - before)
    expect(unknownDelays.at(-1)).toBe(delay)
    expect(vi.getTimerCount()).toBe(1)
  }
  expect(unknownDelays).toEqual([
    2000, 4000, 8000, 16000, 60000, 120000, 240000, 480000, 960000, 1920000, 3600000,
  ])
  chain.info = info
  await f.lifecycle.check({ trigger: 'reconnect' })
  f.lifecycle.disconnect()
  f.chain.prove = async () => {
    throw new StaleEpochError()
  }
  f.catchUp.mockClear()
  await expect(f.lifecycle.check({ trigger: 'reconnect' })).rejects.toBeInstanceOf(StaleEpochError)
  const staleEpochRounds = f.catchUp.mock.calls.length
  expect(staleEpochRounds).toBe(3)
  await attemptQueuedWork(2)
  await mux.dispose()
  const g = await fixture()
  await g.lifecycle.check({ trigger: 'startup' })
  g.lifecycle.disconnect()
  g.nodes.delete(g.installed)
  await expect(g.lifecycle.check({ trigger: 'reconnect' })).rejects.toMatchObject({
    name: 'RollbackSuspectedError',
  })
  expect(g.notices).toContainEqual(
    expect.objectContaining({ kind: 'rollbackSuspected', nodeID: g.installed }),
  )
  f.lifecycle.dispose()
  expect(vi.getTimerCount()).toBe(0)
})

test('host reconciliation coalesces without lifting security blocks', async () => {
  const f = await fixture()
  await f.lifecycle.check({ trigger: 'startup' })
  const coordinator = f.coordinators[0]
  if (coordinator == null) throw new Error('Missing coordinator')
  const original = f.mls.hubController
  f.mls.hubController = async () => ({ key: new Uint8Array(32), index: 2, history: [] })
  const requests = [f.lifecycle.reconcileAdoptions(), f.lifecycle.reconcileAdoptions()]
  expect(requests[0]).toBe(requests[1])
  await expect(requests[0]).rejects.toThrow()
  f.mls.hubController = original
  const hostResult = f.lifecycle.reconcileAdoptions()
  expect(await hostResult).toMatchObject({ state: 'blocked' })
  const publicationOpened = (() => {
    try {
      f.lifecycle.assertPublishing()
      return true
    } catch {
      return false
    }
  })()
  expect(publicationOpened).toBe(false)
  expect((await coordinator.reconcile({ trigger: 'timer' })).state).toBe('blocked')
  await f.lifecycle.check({ trigger: 'reconnect' })
  expect(() => f.lifecycle.assertPublishing()).not.toThrow()
  expect(f.errors).toEqual([])
})

test('drained includes every started host hub queue and callback', async () => {
  for (const phase of [
    'connectionGate',
    'registration',
    'proof',
    'slot',
    'replay',
    'catchUp',
    'chain',
    'prepare',
    'activate',
    'notice',
  ] as const) {
    const f = await fixture()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const hold = async () => {
      entered.resolve()
      await release.promise
    }
    if (phase === 'connectionGate') f.gate.ready.mockImplementationOnce(hold)
    if (phase === 'registration') {
      const original = f.chain.info
      f.chain.info = async (query) => {
        await hold()
        return original(query)
      }
    }
    if (phase === 'proof') {
      const original = f.crypto.signHubProof
      f.crypto.signHubProof = async (query) => {
        await hold()
        return original(query)
      }
    }
    if (phase === 'slot') {
      const original = f.store.save.getMockImplementation()
      if (original == null) throw new Error('Missing durable save')
      f.store.save.mockImplementationOnce(async (slot) => {
        await original(slot)
        await hold()
        throw new Error('saved before lost response')
      })
    }
    if (phase === 'replay') f.replay.mockImplementationOnce(hold)
    if (phase === 'catchUp')
      f.catchUp.mockImplementationOnce(async () => {
        await hold()
        return 'complete'
      })
    if (phase === 'chain') {
      const original = f.watcher.getMockImplementation()
      if (original == null) throw new Error('Missing watcher factory')
      f.watcher.mockImplementationOnce(() => {
        const watcher = original()
        const info = f.chain.info
        f.chain.info = async (query) => {
          await hold()
          return info(query)
        }
        return watcher
      })
    }
    if (phase === 'prepare') f.prepare.mockImplementationOnce(hold)
    if (phase === 'activate') f.activate.mockImplementationOnce(hold)
    if (phase === 'notice') {
      f.nodes.delete(f.installed)
      await f.slots.mutate({
        kind: 'proved',
        proved: {
          audience: 'did:key:hub',
          chainID: f.identity.chainID,
          nodeID: f.installed,
          epoch: 1,
        },
      })
      f.noticeCallback.mockImplementationOnce(hold)
    }
    const starting = f.lifecycle.check({ trigger: 'startup' }).catch(() => {})
    await entered.promise
    f.lifecycle.dispose()
    f.boundary.close()
    let drainedSettledWhileHeld = false
    const draining = Promise.all([
      f.lifecycle.drained(),
      f.boundary.drained(Promise.resolve()),
    ]).then(() => {
      drainedSettledWhileHeld = true
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(drainedSettledWhileHeld).toBe(false)
    const latePublications: Array<unknown> = []
    const send = vi.spyOn(f.hub, 'publish').mockImplementation(async (query) => {
      latePublications.push(query)
      return { sequenceID: '1' }
    })
    const noticeCount = f.notices.length
    release.resolve()
    await starting
    await draining
    expect(latePublications).toEqual([])
    expect(f.notices).toHaveLength(noticeCount)
    expect(send).not.toHaveBeenCalled()
  }
})

test.each(['proof', 'save', 'prepare', 'activate'] as const)(
  'repairs a %s failure after its effect lands',
  async (phase) => {
    const f = await fixture()
    const effects: Array<string> = []
    if (phase === 'proof') {
      const original = f.chain.prove
      let fail = true
      f.chain.prove = async (query) => {
        const result = await original(query)
        effects.push('proved')
        if (fail) {
          fail = false
          throw new Error('proof response lost')
        }
        return result
      }
    } else if (phase === 'save') {
      const save = f.store.save.getMockImplementation()
      if (save == null) throw new Error('Missing durable save')
      f.store.save.mockImplementationOnce(async (slot) => {
        await save(slot)
        effects.push('saved')
        throw new Error('save response lost')
      })
    } else {
      f[phase].mockImplementationOnce(async () => {
        effects.push(phase)
        throw new Error('response lost')
      })
    }
    await expect(f.lifecycle.check({ trigger: 'startup' })).rejects.toThrow('response lost')
    expect(effects).toHaveLength(1)
    expect(() => f.lifecycle.assertPublishing()).toThrow()
    if (phase === 'save') expect(f.durable().proved?.nodeID).toBe(f.installed)
    await f.lifecycle.check({ trigger: 'reconnect' })
    expect(() => f.lifecycle.assertPublishing()).not.toThrow()
    expect(f.durable().proved?.nodeID).toBe(f.installed)
  },
)

test('in-lane checks prepare historical work without recursively entering the lane or activating runtime', async () => {
  const f = await fixture()
  f.replay.mockImplementationOnce(async () => {
    await f.lifecycle.checkInLane({ trigger: 'adoptedRotation' })
    expect(f.activate).not.toHaveBeenCalled()
  })
  await f.runInLane(() => f.lifecycle.checkInLane({ trigger: 'startup' }))
  expect(f.prepare).toHaveBeenCalledOnce()
  expect(f.activate).not.toHaveBeenCalled()
  await f.lifecycle.check({ trigger: 'reconnect' })
  expect(f.activate).toHaveBeenCalledOnce()
})

test('activation is announced only after a pass that ran it opens publishing', async () => {
  const f = await fixture()
  f.activate.mockRejectedValueOnce(new Error('runtime unavailable'))
  await expect(f.lifecycle.check({ trigger: 'startup' })).rejects.toThrow('runtime unavailable')
  expect(f.onActivated).not.toHaveBeenCalled()
  expect(f.onProved).not.toHaveBeenCalled()
  await f.runInLane(() => f.lifecycle.checkInLane({ trigger: 'startup' }))
  expect(f.onProved.mock.calls).toEqual([[{ epoch: await f.crypto.epoch() }]])
  expect(() => f.lifecycle.assertPublishing()).not.toThrow()
  expect(f.onActivated).not.toHaveBeenCalled()
  f.catchUp.mockResolvedValueOnce('stranded')
  await f.lifecycle.check({ trigger: 'startup' })
  expect(f.onActivated).not.toHaveBeenCalled()
  expect(f.onProved).toHaveBeenCalledOnce()
  await f.lifecycle.check({ trigger: 'reconnect' })
  expect(f.onProved).toHaveBeenCalledTimes(2)
  expect(f.publishingAtActivation).toEqual([true])
})

test.each(['configuration', 'genesis', 'offline'] as const)(
  'startup %s failure precedes topic use and remains repairable',
  async (phase) => {
    const f = await fixture()
    const chain = f.hub.chain
    if (chain == null) throw new Error('Missing chain')
    if (phase === 'configuration') f.hub.chain = undefined
    if (phase === 'genesis') {
      const info = chain.info
      chain.info = async (query) => ({ ...(await info(query)), genesis: new Uint8Array([1]) })
    }
    if (phase === 'offline') f.gate.ready.mockRejectedValueOnce(new Error('offline'))
    const subscribe = vi.spyOn(f.hub, 'subscribe')
    await expect(f.lifecycle.check({ trigger: 'startup' })).rejects.toThrow()
    expect(subscribe).not.toHaveBeenCalled()
    expect(f.prepare).not.toHaveBeenCalled()
    expect(f.activate).not.toHaveBeenCalled()
    expect(() => f.lifecycle.assertPublishing()).toThrow()
    if (phase !== 'genesis') {
      f.hub.chain = chain
      await f.lifecycle.check({ trigger: 'reconnect' })
      expect(() => f.lifecycle.assertPublishing()).not.toThrow()
    }
  },
)

test('missing signers return actionable pending notices without waiting for a signature', async () => {
  const f = await fixture(true)
  if (f.initialControllerKey == null) throw new Error('Missing controller key')
  await f.obligations.put({
    publishID: 'owed',
    audience: 'did:key:hub',
    parentNodeID: f.installed,
    childNodeID: f.child,
    parentEpoch: 1,
    signerKey: { alg: 'Ed25519', bytes: f.initialControllerKey },
    signerIndex: 0,
    handover: null,
  })
  await f.lifecycle.check({ trigger: 'startup' })
  const result = await f.lifecycle.reconcileAdoptions()
  expect(result).toEqual({ state: 'ready', pending: 1 })
  await f.runInLane(async () => {})
  await vi.waitFor(() =>
    expect(f.notices).toContainEqual(
      expect.objectContaining({
        kind: 'controllerAdoptionPending',
        publishID: 'owed',
        reason: 'noSigner',
        groupID: f.identity.commitTopicID,
      }),
    ),
  )
  expect(await f.obligations.list()).toHaveLength(1)
})

test('malformed adoption records preserve the publish ID and block publication', async () => {
  const f = await fixture()
  await f.obligations.put({
    publishID: 'broken-duty',
    audience: 'did:key:hub',
    parentNodeID: f.installed,
    childNodeID: f.child,
    parentEpoch: -1,
    signerKey: null,
    signerIndex: 0,
    handover: null,
  })
  await expect(f.lifecycle.check({ trigger: 'startup' })).rejects.toThrow('broken-duty')
  expect((await f.obligations.list())[0]?.publishID).toBe('broken-duty')
  expect(() => f.lifecycle.assertPublishing()).toThrow()
  await expect(f.lifecycle.reconcileAdoptions()).rejects.toThrow()
})

type FailEpochReadsParams = {
  mls: Pick<GroupMLS, 'readEpoch'>
  errors: Array<unknown>
}
function failEpochReads({ mls, errors }: FailEpochReadsParams) {
  const read = vi.spyOn(mls, 'readEpoch')
  for (const error of errors) read.mockRejectedValueOnce(error)
  return read
}

test.each(
  (['STORE_DOWN', 'STORE_UNSURE'] as const).flatMap((reason) =>
    [1, 2].map((count) => ({ reason, count })),
  ),
)(
  'activates by itself after $count failed local epoch reads during genesis verification ($reason)',
  async ({ reason, count }) => {
    vi.useFakeTimers()
    const f = await fixture()
    const errors = Array.from({ length: count }, () => StorageErrors.create(reason))
    failEpochReads({ mls: f.mls, errors })
    const expectBlocked = () => {
      expect(f.lifecycle.isPublishing()).toBe(false)
      expect(() => f.lifecycle.assertPublishing()).toThrow()
      expect(f.prepare).not.toHaveBeenCalled()
      expect(f.activate).not.toHaveBeenCalled()
      expect(f.onActivated).not.toHaveBeenCalled()
      expect(f.chain.prove).not.toHaveBeenCalled()
      expect(f.catchUp).not.toHaveBeenCalled()
    }
    await expect(f.lifecycle.check({ trigger: 'startup' })).rejects.toMatchObject({
      phase: 'genesis',
    })
    expectBlocked()
    await vi.advanceTimersByTimeAsync(1999)
    expectBlocked()
    if (count === 2) {
      await vi.advanceTimersByTimeAsync(1)
      expectBlocked()
      await vi.advanceTimersByTimeAsync(3999)
      expectBlocked()
    }
    await vi.advanceTimersByTimeAsync(1)
    expect(f.lifecycle.isPublishing()).toBe(true)
    expect(f.activate).toHaveBeenCalledTimes(1)
    expect(f.onActivated).toHaveBeenCalledTimes(1)
  },
)

test('a genesis mismatch after a failed local epoch read stops for good', async () => {
  vi.useFakeTimers()
  const f = await fixture()
  const read = vi
    .spyOn(f.mls, 'readEpoch')
    .mockRejectedValueOnce(StorageErrors.create('STORE_DOWN'))
    .mockResolvedValue(0)
  await f.lifecycle.check({ trigger: 'startup' }).catch(() => {})
  expect(vi.getTimerCount()).toBe(1)
  await vi.advanceTimersByTimeAsync(2000)
  expect(read).toHaveBeenCalledTimes(2)
  expect(f.errors.at(-1)).toMatchObject({
    phase: 'genesis',
    cause: { message: 'Genesis root differs from initial MLS epoch' },
  })
  expect(vi.getTimerCount()).toBe(0)
  await vi.advanceTimersByTimeAsync(3_600_000)
  expect(read).toHaveBeenCalledTimes(2)
  expect(f.lifecycle.isPublishing()).toBe(false)
  expect(f.activate).not.toHaveBeenCalled()
})

test.each([
  ['a plain error', () => new Error('broken')],
  ['another category', () => StorageErrors.create('STORE_CORRUPT')],
  [
    'a plain error with a temporary cause',
    () => new Error('broken', { cause: StorageErrors.create('STORE_DOWN') }),
  ],
])('a failed local epoch read with %s stops genesis verification for good', async (_name, make) => {
  vi.useFakeTimers()
  const f = await fixture()
  const read = failEpochReads({ mls: f.mls, errors: [make()] })
  await expect(f.lifecycle.check({ trigger: 'startup' })).rejects.toMatchObject({
    phase: 'genesis',
  })
  expect(vi.getTimerCount()).toBe(0)
  await vi.advanceTimersByTimeAsync(3_600_000)
  expect(read).toHaveBeenCalledTimes(1)
  expect(f.lifecycle.isPublishing()).toBe(false)
})

test.each([
  [
    'the epoch key',
    (f: Fixture) => {
      vi.spyOn(f.mls, 'readEpoch').mockResolvedValueOnce(0)
      return vi.spyOn(f.crypto, 'hubEpochKey')
    },
  ],
  ['the recovery secret', (f: Fixture) => vi.spyOn(f.mls, 'exportRecoverySecret')],
] as const)(
  'a temporary error from %s stops genesis verification as before',
  async (_name, spy) => {
    vi.useFakeTimers()
    const f = await fixture()
    spy(f).mockImplementationOnce(() => {
      throw StorageErrors.create('STORE_DOWN')
    })
    await expect(f.lifecycle.check({ trigger: 'startup' })).rejects.toMatchObject({
      phase: 'genesis',
    })
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(f.lifecycle.isPublishing()).toBe(false)
  },
)

test('repeated unknown checks do not advance backoff and successful repair resets it', async () => {
  vi.useFakeTimers()
  const f = await fixture()
  const info = f.chain.info
  f.chain.info = async () => {
    throw new NodeUnknownError()
  }
  await f.lifecycle.check({ trigger: 'startup' }).catch(() => {})
  await vi.advanceTimersByTimeAsync(1000)
  await f.lifecycle.check({ trigger: 'reconnect' }).catch(() => {})
  const count = f.errors.length
  await vi.advanceTimersByTimeAsync(999)
  expect(f.errors).toHaveLength(count)
  await vi.advanceTimersByTimeAsync(1)
  expect(f.errors).toHaveLength(count + 1)
  f.chain.info = info
  await f.lifecycle.check({ trigger: 'reconnect' })
  f.lifecycle.disconnect()
  f.chain.info = async () => {
    throw new NodeUnknownError()
  }
  await f.lifecycle.check({ trigger: 'reconnect' }).catch(() => {})
  expect(vi.getTimerCount()).toBe(0)
})

test.each(['register', 'clear'] as const)(
  'reconciles registration %s that landed before rejecting',
  async (phase) => {
    const f = await fixture()
    await f.registrationStore.put(f.bytes)
    const register = vi.spyOn(f.chain, 'register')
    const original = register.getMockImplementation()
    if (original == null) throw new Error('Missing registration')
    if (phase === 'register')
      register.mockImplementationOnce(async (query) => {
        await original(query)
        throw new Error('registration reply lost')
      })
    else {
      const clear = f.registrationStore.clear
      let first = true
      f.registrationStore.clear = async () => {
        await clear()
        if (first) {
          first = false
          throw new Error('clear reply lost')
        }
      }
    }
    await expect(f.lifecycle.check({ trigger: 'startup' })).rejects.toThrow('reply lost')
    expect(() => f.lifecycle.assertPublishing()).toThrow()
    expect(await f.registrationStore.get()).toEqual(phase === 'register' ? f.bytes : null)
    await f.lifecycle.check({ trigger: 'reconnect' })
    expect(() => f.lifecycle.assertPublishing()).not.toThrow()
    expect(register).toHaveBeenCalledTimes(phase === 'register' ? 2 : 1)
    for (const [query] of register.mock.calls) expect(query.genesis).toEqual(f.bytes)
  },
)

test('local loading preserves anchor and pending evidence without capturing or retaining topics', async () => {
  const f = await fixture()
  const anchor = f.durable().anchor
  const pending = {
    epochBefore: 1,
    epochAfter: 2,
    rosterBefore: ['alice'],
    forced: false,
    advance: 'kept',
  }
  await f.slots.mutate({ kind: 'anchor', update: () => ({ anchor, pending }) })
  const subscribe = vi.spyOn(f.hub, 'subscribe')
  const publish = vi.spyOn(f.hub, 'publish')
  await f.slots.load()
  expect(subscribe).not.toHaveBeenCalled()
  expect(publish).not.toHaveBeenCalled()
  await f.lifecycle.check({ trigger: 'startup' })
  expect(f.durable().anchor).toEqual(anchor)
  expect(f.durable().pending).toEqual(pending)
})

test.each(['proof', 'prepare', 'activate'] as const)(
  'a held %s cannot reopen after disconnect with unchanged chain authority',
  async (phase) => {
    const f = await fixture()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    if (phase === 'proof') {
      const sign = f.crypto.signHubProof
      f.crypto.signHubProof = async (query) => {
        entered.resolve()
        await release.promise
        return sign(query)
      }
    } else
      f[phase].mockImplementationOnce(async () => {
        entered.resolve()
        await release.promise
      })
    const work = f.lifecycle.check({ trigger: 'startup' })
    const observed = work.catch(() => {})
    await entered.promise
    f.lifecycle.disconnect()
    release.resolve()
    await expect(work).rejects.toThrow()
    await observed
    expect(() => f.lifecycle.assertPublishing()).toThrow()
    expect(f.notices).toEqual([])
    await f.lifecycle.check({ trigger: 'reconnect' })
    expect(() => f.lifecycle.assertPublishing()).not.toThrow()
  },
)

test('a check queued before disconnect never arms a successor generation', async () => {
  const f = await fixture()
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const lane = f.runInLane(async () => {
    entered.resolve()
    await release.promise
  })
  await entered.promise
  const checking = f.lifecycle.check({ trigger: 'startup' })
  const observed = checking.catch(() => {})
  f.lifecycle.disconnect()
  release.resolve()
  await lane
  await expect(checking).rejects.toThrow('connection changed')
  await observed
  expect(f.watcher).not.toHaveBeenCalled()
  expect(f.activate).not.toHaveBeenCalled()
})

test('connected events and synchronous reauthorization coalesce and report a background error once', async () => {
  const events = new EventEmitter<{ status: MailboxHubEvent }>()
  const f = await fixture(false, { events })
  await f.lifecycle.check({ trigger: 'startup' })
  await events.emit('status', { type: 'disconnected' })
  expect(() => f.lifecycle.assertPublishing()).toThrow()
  f.prepare.mockRejectedValueOnce(new Error('subscription failed'))
  events.fire('status', { type: 'connected' })
  events.fire('status', { type: 'connected' })
  await expect(f.lifecycle.check({ trigger: 'reconnect' })).rejects.toThrow('subscription failed')
  expect(f.errors).toHaveLength(1)
  expect(f.activate).toHaveBeenCalledOnce()
  expect(() => f.lifecycle.assertPublishing()).toThrow()
  await f.lifecycle.check({ trigger: 'reconnect' })
  expect(() => f.lifecycle.assertPublishing()).not.toThrow()
  f.lifecycle.dispose()
  expect(events.listenerCount('status')).toBe(0)
  events.fire('status', { type: 'connected' })
  await f.lifecycle.drained()
  expect(f.activate).toHaveBeenCalledTimes(2)
})

test('a background check superseded by a disconnect reports nothing', async () => {
  const f = await fixture()
  await f.lifecycle.check({ trigger: 'startup' })
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  f.gate.ready.mockImplementationOnce(async () => {
    entered.resolve()
    await release.promise
    throw new Error('late')
  })
  const checking = f.lifecycle.checkInBackground({ trigger: 'reconnect' })
  await entered.promise
  f.lifecycle.disconnect()
  release.resolve()
  await checking
  expect(f.errors).toEqual([])
  const reconnecting = new Error('offline')
  f.gate.ready.mockRejectedValueOnce(reconnecting)
  await f.lifecycle.checkInBackground({ trigger: 'reconnect' })
  expect(f.errors).toEqual([reconnecting])
})

test('a swallowed failure is reported once and only while it is current', async () => {
  const f = await fixture()
  const current = new Error('offline')
  f.gate.ready.mockRejectedValueOnce(current)
  await expect(f.lifecycle.check({ trigger: 'startup' })).rejects.toBe(current)
  f.lifecycle.reportFailure(new Error('unrelated'))
  expect(f.errors).toEqual([])
  f.lifecycle.reportFailure(current)
  f.lifecycle.reportFailure(current)
  expect(f.errors).toEqual([current])
  for (const reconnect of [false, true]) {
    const stale = new Error('stale')
    f.gate.ready.mockRejectedValueOnce(stale)
    await expect(f.lifecycle.check({ trigger: 'reconnect' })).rejects.toBe(stale)
    f.lifecycle.disconnect()
    if (reconnect) {
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      f.gate.ready.mockImplementationOnce(async () => {
        entered.resolve()
        await release.promise
      })
      const checking = f.lifecycle.check({ trigger: 'reconnect' })
      await entered.promise
      f.lifecycle.reportFailure(stale)
      release.resolve()
      await checking
    } else f.lifecycle.reportFailure(stale)
    expect(f.errors).toEqual([current])
  }
})

test('background failures use the Sozai default reporter when no host sink is supplied', async () => {
  const events = new EventEmitter<{ status: MailboxHubEvent }>()
  const output = vi.spyOn(console, 'error').mockImplementation(() => {})
  const f = await fixture(false, { events, defaultReporter: true })
  f.gate.ready.mockRejectedValueOnce(new Error('offline'))
  events.fire('status', { type: 'connected' })
  await f.lifecycle.check({ trigger: 'reconnect' }).catch(() => {})
  expect(output).toHaveBeenCalledOnce()
  expect(f.errors).toEqual([])
})

test('a hub adapter without connection events is reported once', async () => {
  const output = vi.spyOn(console, 'error').mockImplementation(() => {})
  const f = await fixture()
  await f.lifecycle.check({ trigger: 'startup' })
  expect(output).toHaveBeenCalledOnce()
  expect(output.mock.calls.flat().join(' ')).toContain('has no `events`')
  await fixture(false, { events: new EventEmitter<{ status: MailboxHubEvent }>() })
  expect(output).toHaveBeenCalledOnce()
})

test('draining waits for an abort-ignoring signer and forbids its late submission', async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const signer: ControllerSigner = {
    async controllerKey() {
      throw new Error('Unexpected controller creation')
    },
    async signController(request) {
      entered.resolve()
      await release.promise
      return {
        alg: 'Ed25519',
        bytes: ed25519.sign(
          request.statement,
          hubKeyPairFromSeed(new Uint8Array(32).fill(10)).secretKey,
        ),
      }
    },
  }
  const f = await fixture(true, { signer })
  if (f.initialControllerKey == null) throw new Error('Missing controller key')
  await f.obligations.put({
    publishID: 'held-signature',
    audience: 'did:key:hub',
    parentNodeID: f.installed,
    childNodeID: f.child,
    parentEpoch: 1,
    signerKey: { alg: 'Ed25519', bytes: f.initialControllerKey },
    signerIndex: 0,
    handover: null,
  })
  await f.lifecycle.check({ trigger: 'startup' })
  await entered.promise
  expect(await f.lifecycle.reconcileAdoptions()).toEqual({ state: 'ready', pending: 1 })
  f.lifecycle.dispose()
  let settled = false
  const draining = f.lifecycle.drained().then(() => {
    settled = true
  })
  await Promise.resolve()
  expect(settled).toBe(false)
  const control = vi.spyOn(f.chain, 'control')
  release.resolve()
  await draining
  expect(control).not.toHaveBeenCalled()
  expect(await f.obligations.list()).toHaveLength(1)
})

test('a security failure retires a held watcher and timers cannot repair the block', async () => {
  vi.useFakeTimers()
  const f = await fixture()
  await f.lifecycle.check({ trigger: 'startup' })
  const info = f.chain.info
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let first = true
  f.chain.info = async (query) => {
    if (first) {
      first = false
      entered.resolve()
      await release.promise
    }
    return info(query)
  }
  const watcher = f.watcher.mock.results[0]?.value
  if (watcher == null) throw new Error('Missing watcher')
  const lookup = watcher.check().catch(() => {})
  await entered.promise
  const controller = f.mls.hubController
  f.mls.hubController = async () => ({ key: new Uint8Array(32), index: 1, history: [] })
  await expect(f.lifecycle.reconcileAdoptions()).rejects.toThrow()
  const callbacks = f.statuses.mock.calls.length
  release.resolve()
  await lookup
  expect(f.statuses).toHaveBeenCalledTimes(callbacks)
  expect(vi.getTimerCount()).toBe(0)
  f.mls.hubController = controller
  await f.lifecycle.check({ trigger: 'timer' })
  expect(() => f.lifecycle.assertPublishing()).toThrow()
  await f.lifecycle.check({ trigger: 'reconnect' })
  expect(() => f.lifecycle.assertPublishing()).not.toThrow()
})

test('catch-up that applies before rejecting resumes from installed authority', async () => {
  const f = await fixture()
  f.catchUp.mockImplementationOnce(async () => {
    f.mls.adopt(f.mls.buildCommit())
    throw new Error('applied adoption response lost')
  })
  await expect(f.lifecycle.check({ trigger: 'startup' })).rejects.toThrow(
    'applied adoption response lost',
  )
  expect(f.crypto.epoch()).toBe(2)
  expect(f.durable().proved?.nodeID).toBe(f.installed)
  expect(() => f.lifecycle.assertPublishing()).toThrow()
  await f.lifecycle.check({ trigger: 'reconnect' })
  expect(f.durable().proved?.nodeID).toBe(f.child)
  expect(f.statuses).toHaveBeenLastCalledWith(
    expect.objectContaining({ nodeID: f.child, state: 'live' }),
  )
  expect(() => f.lifecycle.assertPublishing()).not.toThrow()
})

test('activation cannot reopen on a different installed handle than its saved proof', async () => {
  const f = await fixture()
  f.activate.mockImplementationOnce(async () => {
    f.mls.adopt(f.mls.buildCommit())
  })
  await expect(f.lifecycle.check({ trigger: 'startup' })).rejects.toThrow(
    'Installed position changed',
  )
  expect(() => f.lifecycle.assertPublishing()).toThrow()
  await f.lifecycle.check({ trigger: 'reconnect' })
  expect(f.durable().proved?.nodeID).toBe(f.child)
  expect(() => f.lifecycle.assertPublishing()).not.toThrow()
})

test('hub proof response bytes cannot substitute for installed-node classification', async () => {
  const f = await fixture()
  const original = f.chain.prove
  f.chain.prove = async (query) => ({ ...(await original(query)), live: true })
  f.nodes.set(f.installed, { nodeID: f.installed, state: 'dead', adoptedChild: null, head: null })
  await f.lifecycle.check({ trigger: 'startup' })
  expect(() => f.lifecycle.assertPublishing()).toThrow()
  expect(f.notices).toEqual([expect.objectContaining({ kind: 'superseded', nodeID: f.installed })])
  expect(f.notices.some((notice) => notice.kind === 'forkDetected')).toBe(false)
})

test('a root watcher classifies once without scheduling periodic work', async () => {
  vi.useFakeTimers()
  const f = await fixture(false, { epoch: 0 })
  await f.lifecycle.check({ trigger: 'startup' })
  expect(f.durable().proved?.nodeID).toBe(f.root)
  expect(f.statuses).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(0)
  expect(() => f.lifecycle.assertPublishing()).not.toThrow()
})

test('periodic status callbacks schedule full lifecycle repair without opening from a healthy result alone', async () => {
  vi.useFakeTimers()
  const f = await fixture()
  await f.lifecycle.check({ trigger: 'startup' })
  let repair: Promise<void> | undefined
  f.statuses.mockImplementation((status) => {
    if (status.state !== 'live' && repair == null)
      repair = f.lifecycle.check({ trigger: 'adoptedRotation' })
  })
  f.nodes.set(f.installed, { nodeID: f.installed, state: 'dead', adoptedChild: null, head: null })
  await vi.advanceTimersByTimeAsync(2000)
  await repair
  expect(() => f.lifecycle.assertPublishing()).toThrow()
  expect(f.notices).toContainEqual(
    expect.objectContaining({ kind: 'superseded', nodeID: f.installed }),
  )
  const count = f.activate.mock.calls.length
  f.statuses({ nodeID: f.installed, state: 'live', adoptedChild: null, head: null })
  expect(f.activate).toHaveBeenCalledTimes(count)
  expect(() => f.lifecycle.assertPublishing()).toThrow()
  expect(vi.getTimerCount()).toBe(0)
})

test('binding evidence never substitutes for a successful subscription on repair', async () => {
  const f = await fixture()
  let accepted = false
  let failAfterAccept = false
  const subscribe = vi.fn<LogHub['subscribe']>(async (query) => {
    if (
      query.subscriberDID !== 'did:peer:4zAlice' ||
      query.requireBound !== f.identity.chainID ||
      query.topicID !== f.identity.commitTopicID
    )
      throw new Error('Unexpected binding authority')
    await f.proofs.epochProof()
    accepted = true
    if (failAfterAccept) {
      failAfterAccept = false
      throw new Error('subscription reply lost')
    }
  })
  f.hub.subscribe = subscribe
  const bindings = createTopicBindings({
    source: 'hub:store',
    identity: f.identity,
    hub: f.hub,
    proofs: f.proofs,
    localDID: 'did:peer:4zAlice',
    installedStatus: async () => {
      const current = f.watcher.mock.results.at(-1)?.value
      if (current == null) throw new Error('Missing watcher')
      return current.check()
    },
    loadTrustedCursor: async () => null,
    signal: f.abort.signal,
  })
  const rollbacks: Array<unknown> = []
  bindings.events.on('rollbackSuspected', (position) => {
    rollbacks.push(position)
  })
  onTestFinished(() => expect(rollbacks).toEqual([]))
  f.prepare.mockImplementation(async () => {
    await bindings.prepare({ tag: f.identity.commitTag, historical: true })
  })
  await f.lifecycle.check({ trigger: 'startup' })
  expect(accepted).toBe(true)
  f.lifecycle.disconnect()
  accepted = false
  failAfterAccept = true
  await expect(f.lifecycle.check({ trigger: 'reconnect' })).rejects.toThrow(
    'subscription reply lost',
  )
  expect(accepted).toBe(true)
  expect(() => f.lifecycle.assertPublishing()).toThrow()
  await f.lifecycle.check({ trigger: 'reconnect' })
  expect(() => f.lifecycle.assertPublishing()).not.toThrow()
  expect(subscribe).toHaveBeenCalledTimes(3)
  await bindings.drained()
})

test('a disconnected host request cannot coalesce into the retired connection request', async () => {
  const f = await fixture()
  await f.lifecycle.check({ trigger: 'startup' })
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const list = f.obligations.list
  vi.spyOn(f.obligations, 'list').mockImplementationOnce(async () => {
    entered.resolve()
    await release.promise
    return list()
  })
  const current = f.lifecycle.reconcileAdoptions()
  await entered.promise
  try {
    f.lifecycle.disconnect()
    const afterDisconnect = f.lifecycle.reconcileAdoptions()
    expect(afterDisconnect).not.toBe(current)
    expect(await afterDisconnect).toMatchObject({ state: 'blocked' })
  } finally {
    release.resolve()
    await current
  }
})

test('a lifecycle repair requested behind a timer retains its authority to lift a security block', async () => {
  const f = await fixture()
  await f.lifecycle.check({ trigger: 'startup' })
  const controller = f.mls.hubController
  f.mls.hubController = async () => ({ key: new Uint8Array(32), index: 1, history: [] })
  await f.lifecycle.reconcileAdoptions().catch(() => {})
  f.mls.hubController = controller
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const blocking = f.runInLane(async () => {
    entered.resolve()
    await release.promise
  })
  await entered.promise
  const timer = f.lifecycle.check({ trigger: 'timer' })
  const repair = f.lifecycle.check({ trigger: 'reconnect' })
  release.resolve()
  await Promise.all([blocking, timer, repair])
  expect(() => f.lifecycle.assertPublishing()).not.toThrow()
})

test('dead classification cancels a pending propagation retry', async () => {
  vi.useFakeTimers()
  const f = await fixture()
  vi.mocked(f.chain.info).mockRejectedValueOnce(new NodeUnknownError())
  await f.lifecycle.check({ trigger: 'startup' }).catch(() => {})
  expect(vi.getTimerCount()).toBe(1)
  f.nodes.set(f.installed, { nodeID: f.installed, state: 'dead', adoptedChild: null, head: null })
  await f.lifecycle.check({ trigger: 'reconnect' })
  expect(vi.getTimerCount()).toBe(0)
})

test.each(['invalidProof', 'stranded'] as const)(
  'terminal %s does not arm repair timers',
  async (condition) => {
    vi.useFakeTimers()
    const f = await fixture()
    if (condition === 'invalidProof') {
      const prove = f.chain.prove
      f.chain.prove = async (query) => ({ ...(await prove(query)), node: f.child })
    } else f.catchUp.mockResolvedValueOnce('stranded')
    await f.lifecycle.check({ trigger: 'startup' }).catch(() => {})
    expect(() => f.lifecycle.assertPublishing()).toThrow()
    expect(vi.getTimerCount()).toBe(0)
  },
)

test('an unknown installed node restores exact journals without walking member history', async () => {
  vi.useFakeTimers()
  const f = await fixture()
  f.nodes.delete(f.installed)
  const rendezvous = vi.spyOn(f.proofs, 'rendezvousProof')
  await expect(f.lifecycle.check({ trigger: 'startup' })).rejects.toBeInstanceOf(NodeUnknownError)
  expect(rendezvous).toHaveBeenCalledOnce()
  expect(f.replay).toHaveBeenCalledOnce()
  expect(f.catchUp).not.toHaveBeenCalled()
  expect(f.activate).not.toHaveBeenCalled()
  expect(() => f.lifecycle.assertPublishing()).toThrow()
  await vi.advanceTimersByTimeAsync(1999)
  expect(f.replay).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(1)
  expect(f.replay).toHaveBeenCalledTimes(2)
  expect(f.catchUp).not.toHaveBeenCalled()
})

test.each(['prepare', 'activate'] as const)(
  'a dead watcher result during %s closes the current pass and retains repair',
  async (phase) => {
    const f = await fixture()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    f[phase].mockImplementationOnce(async () => {
      entered.resolve()
      await release.promise
    })
    const startup = f.lifecycle.check({ trigger: 'startup' })
    await entered.promise
    let repair: Promise<void> | undefined
    f.statuses.mockImplementation((status) => {
      if (status.state !== 'live' && repair == null)
        repair = f.lifecycle.check({ trigger: 'adoptedRotation' })
    })
    const watcher = f.watcher.mock.results[0]?.value
    if (watcher == null) throw new Error('Missing watcher')
    f.nodes.set(f.installed, { nodeID: f.installed, state: 'dead', adoptedChild: null, head: null })
    try {
      await watcher.check()
      expect(() => f.lifecycle.assertPublishing()).toThrow()
    } finally {
      release.resolve()
    }
    await startup
    expect(() => f.lifecycle.assertPublishing()).toThrow()
    await repair
    expect(() => f.lifecycle.assertPublishing()).toThrow()
    expect(f.notices).toEqual([
      expect.objectContaining({ kind: 'superseded', nodeID: f.installed }),
    ])
  },
)

test('transient host store failure preserves the valid publication gate and watcher', async () => {
  vi.useFakeTimers()
  const f = await fixture()
  await f.lifecycle.check({ trigger: 'startup' })
  await f.runInLane(async () => {})
  const watcher = f.watcher.mock.results[0]?.value
  if (watcher == null) throw new Error('Missing watcher')
  const dispose = vi.spyOn(watcher, 'dispose')
  const disarm = vi.spyOn(f.proofs, 'disarm')
  vi.spyOn(f.obligations, 'list').mockRejectedValueOnce(new Error('store temporarily offline'))
  await expect(f.lifecycle.reconcileAdoptions()).rejects.toThrow('store temporarily offline')
  await f.runInLane(async () => {})
  expect(() => f.lifecycle.assertPublishing()).not.toThrow()
  expect(dispose).not.toHaveBeenCalled()
  expect(disarm).not.toHaveBeenCalled()
  expect(await f.lifecycle.reconcileAdoptions()).toEqual({ state: 'ready', pending: 0 })
  await f.runInLane(async () => {})
  expect(() => f.lifecycle.assertPublishing()).not.toThrow()
  const count = f.statuses.mock.calls.length
  await vi.advanceTimersByTimeAsync(2000)
  expect(f.statuses).toHaveBeenCalledTimes(count + 1)
  expect(f.watcher).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(1)
  expect(f.errors).toEqual([])
})

test('host reconciliation closes stranded authority and retires its watcher', async () => {
  const f = await fixture()
  await f.lifecycle.check({ trigger: 'startup' })
  await f.runInLane(async () => {})
  const watcher = f.watcher.mock.results[0]?.value
  if (watcher == null) throw new Error('Missing watcher')
  const dispose = vi.spyOn(watcher, 'dispose')
  f.catchUp.mockResolvedValueOnce('stranded')
  expect(await f.lifecycle.reconcileAdoptions()).toMatchObject({ state: 'stranded' })
  expect(() => f.lifecycle.assertPublishing()).toThrow()
  expect(dispose).toHaveBeenCalledOnce()
})

test('a transient host failure after an advance closes authority and schedules lifecycle repair', async () => {
  vi.useFakeTimers()
  const f = await fixture()
  await f.lifecycle.check({ trigger: 'startup' })
  await f.runInLane(async () => {})
  const watcher = f.watcher.mock.results[0]?.value
  if (watcher == null) throw new Error('Missing watcher')
  const dispose = vi.spyOn(watcher, 'dispose')
  f.catchUp.mockImplementationOnce(async () => {
    f.mls.adopt(f.mls.buildCommit())
    throw new Error('advance reply lost')
  })
  await expect(f.lifecycle.reconcileAdoptions()).rejects.toThrow('advance reply lost')
  expect(() => f.lifecycle.assertPublishing()).toThrow()
  expect(dispose).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(2000)
  expect(f.durable().proved?.nodeID).toBe(f.child)
  expect(f.watcher).toHaveBeenCalledTimes(2)
  expect(() => f.lifecycle.assertPublishing()).not.toThrow()
})

test('superseded statuses share one catch-up pass without recursive checks or queued work', async () => {
  vi.useFakeTimers()
  const f = await fixture()
  await f.lifecycle.check({ trigger: 'startup' })
  await f.runInLane(async () => {})
  f.catchUp.mockClear()
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const status: ChainNodeStatus = {
    nodeID: f.installed,
    state: 'superseded',
    adoptedChild: f.child,
    head: null,
  }
  const watcher = f.watcher.mock.results[0]?.value
  if (watcher == null) throw new Error('Missing watcher')
  const check = vi.spyOn(watcher, 'check')
  f.statuses.mockImplementation((value) => {
    if (value.state === 'superseded') f.lifecycle.catchUp(value)
  })
  f.catchUp.mockImplementationOnce(async () => {
    entered.resolve()
    f.statuses(status)
    await release.promise
    return 'complete'
  })
  f.lifecycle.catchUp(status)
  await expect.poll(() => f.catchUp.mock.calls.length).toBe(1)
  await entered.promise
  f.lifecycle.catchUp(status)
  release.resolve()
  await f.runInLane(async () => {})
  await f.runInLane(async () => {})
  expect(f.catchUp).toHaveBeenCalledOnce()
  expect(check).not.toHaveBeenCalled()
  expect(f.notices).toEqual([])
  expect(f.watcher).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(1)
})

test('a failed superseded pass keeps its watcher and retries activation on the next status', async () => {
  vi.useFakeTimers()
  const f = await fixture()
  await f.lifecycle.check({ trigger: 'startup' })
  await f.runInLane(async () => {})
  const status: ChainNodeStatus = {
    nodeID: f.installed,
    state: 'superseded',
    adoptedChild: f.child,
    head: null,
  }
  f.nodes.set(f.installed, status)
  f.catchUp.mockImplementationOnce(async () => {
    f.mls.adopt(f.mls.buildCommit())
    await f.proofs.proveInstalled()
    return 'complete'
  })
  f.activate.mockRejectedValueOnce(new Error('runtime unavailable'))
  f.lifecycle.catchUp(status)
  await f.runInLane(async () => {})
  expect(() => f.lifecycle.assertPublishing()).toThrow()
  expect(f.errors.map(String)).toEqual(['Error: runtime unavailable'])
  expect(f.notices).toEqual([])
  expect(f.watcher).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(1)
  f.lifecycle.catchUp(status)
  await f.runInLane(async () => {})
  expect(() => f.lifecycle.assertPublishing()).not.toThrow()
  expect(f.publishingAtActivation).toEqual([true, true])
  expect(f.durable().proved?.nodeID).toBe(f.child)
  expect(f.watcher).toHaveBeenCalledOnce()
  expect(vi.getTimerCount()).toBe(1)
})

test('a catch-up queued behind a pass that moved past the superseded node does not activate again', async () => {
  const f = await fixture()
  await f.lifecycle.check({ trigger: 'startup' })
  await f.runInLane(async () => {})
  f.activate.mockClear()
  const superseded: ChainNodeStatus = {
    nodeID: f.installed,
    state: 'superseded',
    adoptedChild: f.child,
    head: null,
  }
  await f.runInLane(async () => {
    f.nodes.set(f.installed, superseded)
    f.lifecycle.catchUp(superseded)
    f.mls.adopt(f.mls.buildCommit())
    await f.lifecycle.checkInLane({ trigger: 'adoptedRotation' })
  })
  await f.runInLane(async () => {})
  expect(f.durable().proved?.nodeID).toBe(f.child)
  expect(f.activate).not.toHaveBeenCalled()
  expect(() => f.lifecycle.assertPublishing()).not.toThrow()
  expect(f.errors).toEqual([])
})

test('disposal cancels a held superseded pass and draining waits for its work', async () => {
  const f = await fixture()
  await f.lifecycle.check({ trigger: 'startup' })
  await f.runInLane(async () => {})
  f.activate.mockClear()
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  f.catchUp.mockImplementationOnce(async () => {
    entered.resolve()
    await release.promise
    return 'complete'
  })
  f.lifecycle.catchUp({
    nodeID: f.installed,
    state: 'superseded',
    adoptedChild: f.child,
    head: null,
  })
  await entered.promise
  f.lifecycle.dispose()
  let drained = false
  const draining = f.lifecycle.drained().then(() => {
    drained = true
  })
  await Promise.resolve()
  expect(drained).toBe(false)
  release.resolve()
  await draining
  expect(f.activate).not.toHaveBeenCalled()
  expect(f.errors).toEqual([])
  expect(f.notices).toEqual([])
})

test.each([
  'healthy',
  'healthyInLane',
  'healthyCoordinator',
  'blockedAtEntry',
  'reconcilingAtEntry',
  'dead',
  'disposed',
  'aborted',
  'disconnected',
] as const)('sealing waits for an overlapping lifecycle check that ends %s', async (ending) => {
  const checkEntered = Promise.withResolvers<void>()
  const checkRelease = Promise.withResolvers<void>()
  let holdCheck = false
  const f = await fixture(false, {
    beforeObligationsList: async () => {
      if (holdCheck && (ending === 'healthyCoordinator' || ending === 'reconcilingAtEntry')) {
        checkEntered.resolve()
        await checkRelease.promise
      }
    },
    ready: async () => {
      if (holdCheck) {
        checkEntered.resolve()
        await checkRelease.promise
      }
    },
  })
  await f.lifecycle.check({ trigger: 'startup' })
  const waitEntered = Promise.withResolvers<void>()
  const prepEntered = Promise.withResolvers<void>()
  const prepRelease = Promise.withResolvers<void>()
  const mux = createHubMux({ hub: f.hub, localDID: 'did:peer:4zAlice' })
  const handle = {}
  const anchor = { secret: new Uint8Array(32).fill(7), epoch: 1 }
  const runtime = createEpochRuntime({
    boundary: f.boundary,
    mux,
    crypto: f.crypto,
    localDID: 'did:peer:4zAlice',
    protocols: { chat },
    handlers: {
      chat: { 'chat/changed': () => {}, 'chat/posted': () => {}, 'chat/echo': () => ({}) },
    },
    suppress: undefined,
    runtime: undefined,
    appLogRetentionSeconds: 60,
    installed: () => ({ anchor: anchor, epoch: 0, generation: installedGeneration }),
    sealBarrier: () => undefined,
    sealError: () => undefined,
    isDisposed: () => f.abort.signal.aborted,
    note: () => {},
    requestAppPull: async () => {},
    member: {
      resolve: (tag) => tag,
      prepare: async () => {
        prepEntered.resolve()
        await prepRelease.promise
      },
      checkRefusal: async ({ error }) => {
        throw error
      },
      sealingState: async () => ({ ...(await f.proofs.position()), handle }),
      assertPublishing: () => f.lifecycle.assertPublishing(),
      waitForPublishing: () => {
        if (holdCheck) waitEntered.resolve()
        return f.lifecycle.waitForPublishing()
      },
    },
  })
  if (ending === 'reconcilingAtEntry') {
    holdCheck = true
    const checking = f.coordinators[0]?.reconcile({ trigger: 'timer' })
    if (checking == null) throw new Error('Missing coordinator check')
    await checkEntered.promise
    try {
      await expect(
        runtime.sealForSegment({ name: 'chat', bytes: new Uint8Array([1]) }),
      ).rejects.toMatchObject({
        name: 'HubActivationError',
        cause: 'Anchored publication is blocked',
      })
    } finally {
      prepRelease.resolve()
      checkRelease.resolve()
      await checking
      await mux.dispose()
    }
    return
  }
  if (ending === 'blockedAtEntry') {
    holdCheck = true
    const checking = f.lifecycle.check({ trigger: 'reconnect' })
    await checkEntered.promise
    let rejected = false
    const sending = runtime
      .sealForSegment({ name: 'chat', bytes: new Uint8Array([1]) })
      .catch((error) => {
        rejected = true
        expect(error).toMatchObject({
          name: 'HubActivationError',
          cause: 'Anchored publication is blocked',
        })
      })
    try {
      await Promise.resolve()
      expect(rejected).toBe(true)
    } finally {
      prepRelease.resolve()
      checkRelease.resolve()
      await checking
      await sending
      await mux.dispose()
    }
    return
  }
  const sending = runtime.sealForSegment({ name: 'chat', bytes: new Uint8Array([1]) })
  const outcome = sending.then(
    (value) => ({ value, error: undefined }),
    (error) => ({ value: undefined, error }),
  )
  try {
    await prepEntered.promise
    holdCheck = true
    const checking =
      ending === 'healthyCoordinator'
        ? f.coordinators[0]?.reconcile({ trigger: 'timer' }).then(() => {})
        : ending === 'healthyInLane'
          ? f.runInLane(() => f.lifecycle.checkInLane({ trigger: 'reconnect' }))
          : f.lifecycle.check({ trigger: 'reconnect' })
    if (checking == null) throw new Error('Missing coordinator check')
    void checking.catch(() => {})
    await checkEntered.promise
    prepRelease.resolve()
    await waitEntered.promise
    if (ending === 'disposed' || ending === 'aborted' || ending === 'disconnected') {
      if (ending === 'disposed') f.lifecycle.dispose()
      else if (ending === 'aborted') f.abort.abort()
      else f.lifecycle.disconnect()
      expect((await outcome).error).toBeInstanceOf(Error)
    } else {
      if (ending === 'dead')
        f.nodes.set(f.installed, {
          nodeID: f.installed,
          state: 'dead',
          adoptedChild: null,
          head: null,
        })
      checkRelease.resolve()
      await checking
      const result = await outcome
      if (ending === 'healthy' || ending === 'healthyInLane' || ending === 'healthyCoordinator') {
        expect(result.error).toBeUndefined()
        expect(result.value?.node).toBe(f.installed)
      } else {
        expect(result.error).toMatchObject({
          name: 'HubActivationError',
          phase: 'proof',
          cause: 'Anchored publication is blocked',
        })
      }
    }
    checkRelease.resolve()
    await checking.catch(() => {})
  } finally {
    prepRelease.resolve()
    checkRelease.resolve()
    await mux.dispose()
  }
})

async function refusedActivation(
  f: Awaited<ReturnType<typeof fixture>>,
  refusal: Error = new AuthorizationDeniedError(),
) {
  const chain = f.hub.chain
  if (chain == null) throw new Error('Missing chain capability')
  f.activate.mockImplementationOnce(async () => {
    vi.mocked(chain.info).mockRejectedValueOnce(refusal)
    await expect(f.proofs.checkSaved()).rejects.toThrow()
  })
  return refusal
}

test('a lookup refused while activation is running keeps the publication gate closed', async () => {
  const f = await fixture()
  const refusal = await refusedActivation(f)
  await expect(f.lifecycle.check({ trigger: 'startup' })).rejects.toBe(refusal)
  expect(f.lifecycle.isPublishing()).toBe(false)
  expect(f.onActivated).not.toHaveBeenCalled()
  await f.lifecycle.check({ trigger: 'timer' })
  expect(f.lifecycle.isPublishing()).toBe(true)
  await f.proofs.epochProof()
})

async function supersededFixture() {
  vi.useFakeTimers()
  const f = await fixture()
  await f.lifecycle.check({ trigger: 'startup' })
  await f.runInLane(async () => {})
  const status: ChainNodeStatus = {
    nodeID: f.installed,
    state: 'superseded',
    adoptedChild: f.child,
    head: null,
  }
  f.nodes.set(f.installed, status)
  f.catchUp.mockImplementationOnce(async () => {
    f.mls.adopt(f.mls.buildCommit())
    await f.proofs.proveInstalled()
    return 'complete'
  })
  return { f, status }
}

test('a lookup refused during a superseded pass keeps the publication gate closed', async () => {
  const { f, status } = await supersededFixture()
  const refusal = await refusedActivation(f)
  f.lifecycle.catchUp(status)
  await f.runInLane(async () => {})
  expect(f.lifecycle.isPublishing()).toBe(false)
  expect(f.errors).toEqual([refusal])
  f.lifecycle.catchUp(status)
  await f.runInLane(async () => {})
  expect(f.lifecycle.isPublishing()).toBe(true)
  await f.proofs.epochProof()
})

test('a rollback found during a superseded pass raises its notice and blocks the peer', async () => {
  const { f, status } = await supersededFixture()
  await refusedActivation(f, new NodeUnknownError())
  f.lifecycle.catchUp(status)
  await f.runInLane(async () => {})
  expect(f.notices).toEqual([
    expect.objectContaining({ kind: 'rollbackSuspected', nodeID: f.child }),
  ])
  expect(f.errors).toEqual([expect.objectContaining({ name: 'RollbackSuspectedError' })])
  await vi.advanceTimersByTimeAsync(3_600_000)
  expect(f.lifecycle.isPublishing()).toBe(false)
  expect(vi.getTimerCount()).toBe(0)
  await f.lifecycle.check({ trigger: 'reconnect' })
  expect(f.lifecycle.isPublishing()).toBe(true)
})

test('a lookup refused as the publication gate opens closes it again', async () => {
  vi.useFakeTimers()
  const f = await fixture()
  const refusal = new AuthorizationDeniedError()
  f.onActivated.mockImplementationOnce(() => f.lifecycle.proofRefused(refusal))
  await f.lifecycle.check({ trigger: 'startup' })
  expect(f.lifecycle.isPublishing()).toBe(false)
  expect(f.errors).toEqual([refusal])
  expect(f.onProved).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(10_000)
  expect(f.lifecycle.isPublishing()).toBe(true)
})

test('an open publication gate needs no asynchronous wait', async () => {
  const f = await fixture()
  await f.lifecycle.check({ trigger: 'startup' })
  expect(f.lifecycle.waitForPublishing()).toBeUndefined()
  expect(() => f.lifecycle.assertPublishing()).not.toThrow()
})

test('the pass settles the pending anchor before anything else', async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const f = await fixture(false, {
    settleStart: async () => {
      entered.resolve()
      await release.promise
    },
  })
  const load = vi.spyOn(f.slots, 'load')
  const ready = vi.spyOn(f.gate, 'ready')
  f.order.length = 0
  const pass = f.lifecycle.check({ trigger: 'startup' })
  await entered.promise
  try {
    expect(f.order).toEqual([])
    expect(load).not.toHaveBeenCalled()
    expect(ready).not.toHaveBeenCalled()
    expect(f.prepare).not.toHaveBeenCalled()
    expect(f.activate).not.toHaveBeenCalled()
  } finally {
    release.resolve()
  }
  await pass
  expect(f.order.length).toBeGreaterThan(0)
})

test('a failed pending-anchor settlement keeps the next pass first', async () => {
  let calls = 0
  const f = await fixture(false, {
    settleStart: async () => {
      calls++
      if (calls === 1) throw new Error('anchor unavailable')
      expect(f.order).toEqual([])
    },
  })
  f.order.length = 0
  await expect(f.lifecycle.check({ trigger: 'startup' })).rejects.toThrow('anchor unavailable')
  expect(f.order).toEqual([])
  await f.lifecycle.check({ trigger: 'startup' })
  expect(calls).toBe(2)
})
