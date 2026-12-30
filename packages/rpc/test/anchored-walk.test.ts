import {
  decodeHubStatement,
  decodeSignedHubStatement,
  deriveBoundTopicID,
  deriveChainID,
  deriveNodeID,
  encodeSignedHubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
  verifyHubStatement,
} from '@kumiai/hub-chain'
import { type ChainNodeStatus, NodeUnknownError, type StoredMessage } from '@kumiai/hub-protocol'
import type { HubFetchTopicResult, LogHub } from '@kumiai/hub-tunnel'
import { fromB64U, toB64U } from '@sozai/codec'
import { EventEmitter } from '@sozai/event'
import { expect, test, vi } from 'vitest'

import { RollbackSuspectedError } from '../src/adoption-errors.js'
import type { AnchorSlot } from '../src/anchor.js'
import { createAnchorSlotQueue } from '../src/anchor-slot.js'
import { createAnchoredCommitLane } from '../src/anchored-commit.js'
import { createAnchoredCommitWalker } from '../src/anchored-walk.js'
import type { CommitCursor } from '../src/app-outbox.js'
import { classifyCommit, digestAppliedCommit } from '../src/classify.js'
import { createHubMux } from '../src/hub-mux.js'
import { createHubProofManager } from '../src/hub-proof.js'
import type { InstalledNodeWatcher } from '../src/node-status.js'
import type { StrandObservation } from '../src/peer-types.js'
import type { TopicBindings, TopicBindingsEvents } from '../src/topic-bindings.js'
import { createAdoptionStore } from './fixtures/adoption-store.js'
import { createFakeCrypto, fakeEpochSecret, signFakeRotation } from './fixtures/fake-crypto.js'
import { createMemoryCommitJournal } from './fixtures/journal.js'
import { createMemoryGroupMLS, encodeMemoryCommit } from './fixtures/memory-group-mls.js'
import { createMemoryAppOutbox } from './fixtures/outbox.js'
import { deferred } from './fixtures/single-connection-host.js'

function fixture(epoch = 0) {
  const source = 'hub:store'
  const audience = 'did:key:hub'
  const senderDID = 'did:key:sender'
  const genesis = hubKeyPairFromSeed(new Uint8Array(32).fill(1))
  const chainID = deriveChainID(genesis.publicKey)
  const anchor = { genesisKey: genesis.publicKey, initialControllerKey: null }
  const key = (at: number) =>
    hubKeyPairFromSeed(fakeEpochSecret({ epoch: at, label: 'kumiai/hub-epoch-key/v1', length: 32 }))
  const node = (at: number) => toB64U(deriveNodeID({ chainID, publicKey: key(at).publicKey }))
  const identity = {
    anchor,
    chainID: toB64U(chainID),
    commitTag: toB64U(new Uint8Array(32).fill(8)),
    commitTopicID: deriveBoundTopicID({ chainID, tag: toB64U(new Uint8Array(32).fill(8)) }),
    rendezvousTag: toB64U(new Uint8Array(32).fill(9)),
    rendezvousTopicID: deriveBoundTopicID({ chainID, tag: toB64U(new Uint8Array(32).fill(9)) }),
  }
  let mls = createMemoryGroupMLS({
    epoch,
    hubAnchor: anchor,
    localDID: 'did:key:receiver',
    members: ['did:key:receiver', senderDID],
  })
  let crypto = createFakeCrypto({ epoch, hubAnchor: anchor })
  const trace: Array<string> = []
  const pages = new Map<string, HubFetchTopicResult>()
  const statuses = new Map<string, ChainNodeStatus>()
  const status = ({
    at,
    state = 'live',
    adoptedChild = null,
  }: {
    at: number
    state?: ChainNodeStatus['state']
    adoptedChild?: string | null
  }) => {
    statuses.set(node(at), { nodeID: node(at), state, adoptedChild, head: null })
  }
  for (let i = 0; i < 5; i++) status({ at: i })
  const genesisBytes = encodeSignedHubStatement(
    signHubStatement({
      secretKey: genesis.secretKey,
      statement: {
        kind: 'genesis',
        chainID,
        rootEpoch: 0,
        rootKey: key(0).publicKey,
        rendezvousKey: key(4).publicKey,
        initialControllerKey: null,
        commitTag: identity.commitTag,
        rendezvousTag: identity.rendezvousTag,
      },
    }),
  )
  const fetch = vi.fn<LogHub['fetchTopic']>(async (query) => {
    if (
      query.requireBound !== identity.chainID ||
      query.topicID !== identity.commitTopicID ||
      query.node == null ||
      query.bound !== true
    )
      throw new Error('unguarded fetch')
    trace.push(`fetch:${query.node}`)
    const page = pages.get(query.node) ?? { messages: [], head: null, oldest: null, gap: false }
    return {
      ...page,
      messages: page.messages
        .filter((message) => query.after == null || message.sequenceID > query.after)
        .slice(0, query.limit),
    }
  })
  let speculativeProofCalls = 0
  const prove = vi.fn<NonNullable<LogHub['chain']>['prove']>(async ({ proof }) => {
    const statement = verifyHubStatement({
      signed: decodeSignedHubStatement(proof),
      publicKey: key(crypto.epoch()).publicKey,
      kind: 'proof',
    })
    if (
      statement.audience !== audience ||
      statement.requesterDID !== 'did:key:receiver' ||
      toB64U(statement.chainID) !== identity.chainID ||
      toB64U(statement.node) !== node(crypto.epoch())
    )
      throw new Error('invalid installed proof')
    if (statuses.get(node(crypto.epoch()))?.state == null) throw new Error('Unknown proof node')
    if (mls.commits() === 0) speculativeProofCalls++
    trace.push('prove')
    return {
      node: node(crypto.epoch()),
      live: statuses.get(node(crypto.epoch()))?.state === 'live',
      adoptedChild:
        crypto.epoch() === 0
          ? null
          : (statuses.get(node(crypto.epoch() - 1))?.adoptedChild ?? null),
    }
  })
  const hub: LogHub = {
    publish: async () => {
      throw new Error('unexpected publish')
    },
    subscribe: async ({ topicID, requireBound }) => {
      if (topicID !== identity.commitTopicID || requireBound !== identity.chainID)
        throw new Error('unguarded subscription')
    },
    unsubscribe: async () => {},
    receive: () => ({ async *[Symbol.asyncIterator]() {} }),
    fetchTopic: fetch,
    chain: {
      audience,
      register: async () => {
        throw new Error('unexpected register')
      },
      bind: vi.fn(async () => {
        throw new Error('unexpected bind')
      }),
      control: async () => {
        throw new Error('unexpected control')
      },
      prove,
      info: vi.fn<NonNullable<LogHub['chain']>['info']>(async ({ nodes = [] }) => ({
        genesis: genesisBytes,
        controllerKey: null,
        controllerIndex: 0,
        controllerSeq: 0,
        handovers: [],
        nodes: nodes.map((nodeID) =>
          structuredClone(
            statuses.get(nodeID) ?? { nodeID, state: null, adoptedChild: null, head: null },
          ),
        ),
      })),
    },
  }
  if (hub.chain == null) throw new Error('Missing fixture chain')
  const chain = hub.chain
  let slot: AnchorSlot = { anchor: { secret: new Uint8Array([8]), epoch: 0 }, proved: null }
  const save = vi.fn(async (value: AnchorSlot) => {
    trace.push('save')
    slot = structuredClone(value)
  })
  const createProofs = () =>
    createHubProofManager({
      identity,
      crypto,
      hub,
      slots: createAnchorSlotQueue({ store: { load: async () => structuredClone(slot), save } }),
      localDID: 'did:key:receiver',
      now: () => 100000,
      signal: new AbortController().signal,
      exportRecoverySecret: async () => mls.exportRecoverySecret(),
    })
  let proofs = createProofs()
  const outbox = createMemoryAppOutbox()
  const writes: Array<CommitCursor | null> = []
  const get = outbox.getCommitCursor.bind(outbox)
  outbox.getCommitCursor = vi.fn(async () => {
    trace.push('replace')
    return await get()
  })
  const put = outbox.putCommitCursor.bind(outbox)
  outbox.putCommitCursor = vi.fn(async (cursor) => {
    trace.push('cursor')
    await put(cursor)
    writes.push(structuredClone(cursor))
  })
  const trigger = vi.fn()
  const watcher: InstalledNodeWatcher = {
    trigger,
    replace: vi.fn(),
    check: async () => {
      throw new Error('unexpected check')
    },
    dispose: () => {},
    drained: async () => {},
  }
  const bindings: TopicBindings = {
    events: new EventEmitter<TopicBindingsEvents>(),
    prepare: vi.fn<TopicBindings['prepare']>(async ({ tag, historical }) => {
      if (tag !== identity.commitTag || !historical) throw new Error('unexpected preparation')
      trace.push('prepare')
      return 'bound'
    }),
    guard: async () => {},
    acknowledge: () => {},
    guardRestored: async () => {},
    forget: () => {},
    drained: async () => {},
  }
  const appliedPositions: Array<string> = []
  const confirmations: Array<string> = []
  const verdicts: Array<string> = []
  const strands: Array<StrandObservation> = []
  const onStrand = vi.fn((observation: StrandObservation) => {
    strands.push(observation)
  })
  const appliedByEpoch = new Map([
    [
      0,
      {
        sequenceID: '20',
        digest: digestAppliedCommit(
          encodeMemoryCommit({
            epoch: 0,
            committerDID: senderDID,
            options: { external: true, nonce: 'installed' },
          }),
        ),
      },
    ],
  ])
  const apply = vi.fn(async (message: StoredMessage) => {
    trace.push('apply')
    const header = await mls.readCommitHeader(message.payload)
    const disposition = classifyCommit({
      header,
      sequenceID: message.sequenceID,
      commitDigest: digestAppliedCommit(message.payload),
      state: { epoch: mls.epoch(), localDID: 'did:key:receiver', appliedByEpoch },
    })
    if (disposition.row === 'fork') {
      if (disposition.branch === 'losing')
        onStrand({
          groupID: identity.commitTopicID,
          position: message.sequenceID,
          commitDigest: digestAppliedCommit(message.payload),
          localEpoch: mls.epoch(),
          claimedEpoch: header?.epoch ?? null,
          kind: 'fork-losing',
          confidence: 'observed',
        })
      else verdicts.push(message.sequenceID)
      return { advanced: false, epochBefore: mls.epoch(), epochAfter: mls.epoch() }
    }
    const result = await mls.processCommit({
      commit: message.payload,
      context: { senderDID: message.senderDID },
      ...(message.transition == null
        ? {}
        : { transition: { ...message.transition, topicID: message.topicID } }),
    })
    if (result.advanced) {
      crypto.setEpoch(result.epochAfter)
      appliedPositions.push(message.sequenceID)
      appliedByEpoch.set(result.epochBefore, {
        sequenceID: message.sequenceID,
        digest: digestAppliedCommit(message.payload),
      })
      if (header?.external) {
        await mls.confirmationKey({
          position: message.sequenceID,
          commitDigest: digestAppliedCommit(message.payload),
        })
        confirmations.push(message.sequenceID)
      }
    } else verdicts.push(`refused:${result.refusal}`)
    return result
  })
  const drain = vi.fn(async () => {
    trace.push('drain')
  })
  const afterAdvance = vi.fn(async () => {
    trace.push('afterAdvance')
  })
  const onError = vi.fn()
  const malformed = new Map<string, Error>()
  const findUndecodable = (message: StoredMessage) => malformed.get(message.sequenceID)
  const onWalked = vi.fn()
  const onStranded = vi.fn()
  const controller = new AbortController()
  const mux = createHubMux({ hub, localDID: 'did:key:receiver', onReceiveEnded: () => {} })
  mux.start()
  const createWalker = () =>
    createAnchoredCommitWalker({
      source,
      localDID: 'did:key:receiver',
      identity,
      mux,
      mls,
      outbox,
      proofs,
      bindings,
      watcher,
      drain,
      findUndecodable,
      apply,
      afterAdvance,
      onWalked,
      onStranded,
      onError,
      signal: controller.signal,
    })
  const walker = createWalker()
  const message = ({
    at,
    position,
    childKey = key(at + 1).publicKey,
    external = true,
  }: {
    at: number
    position: string
    childKey?: Uint8Array
    external?: boolean
  }): StoredMessage => {
    const signed = signFakeRotation({
      epoch: at,
      childEpoch: at + 1,
      hubAnchor: anchor,
      transcript: {
        chainID,
        committerDID: senderDID,
        commitTopic: identity.commitTopicID,
        expectedHead: null,
        publishID: position,
      },
    })
    const rotation = decodeHubStatement(signed.signed.statement)
    if (rotation.kind !== 'rotation') throw new Error('unexpected rotation')
    return {
      sequenceID: position,
      logPosition: position,
      topicID: identity.commitTopicID,
      senderDID,
      nodeID: node(at),
      payload: encodeMemoryCommit({
        epoch: at,
        committerDID: senderDID,
        options: { external, nonce: position },
      }),
      transition: {
        rotation: encodeSignedHubStatement(
          signHubStatement({ secretKey: key(at).secretKey, statement: { ...rotation, childKey } }),
        ),
        handover: null,
        delegation: null,
      },
    }
  }
  const page = ({
    at,
    messages,
    metadata = {},
  }: {
    at: number
    messages: Array<StoredMessage>
    metadata?: Partial<HubFetchTopicResult>
  }) =>
    pages.set(node(at), {
      messages,
      head: messages.at(-1)?.sequenceID ?? null,
      oldest: messages[0]?.sequenceID ?? null,
      gap: false,
      ...metadata,
    })
  const cursor = (at: number, position: string | null = '05'): CommitCursor => ({
    source,
    epoch: at,
    position,
    authority: { audience, chainID: identity.chainID, nodeID: node(at) },
  })
  return {
    walker,
    createWalker,
    source,
    audience,
    identity,
    get mls() {
      return mls
    },
    get crypto() {
      return crypto
    },
    hub,
    chain,
    mux,
    node,
    key,
    status,
    statuses,
    pages,
    page,
    message,
    fetch,
    prove,
    speculativeProofCalls: () => speculativeProofCalls,
    save,
    get proofs() {
      return proofs
    },
    restart: () => {
      mls = mls.restart()
      crypto = createFakeCrypto({ epoch: mls.epoch(), hubAnchor: anchor })
      proofs = createProofs()
      return createWalker()
    },
    outbox,
    writes,
    trigger,
    bindings,
    apply,
    drain,
    afterAdvance,
    onError,
    onWalked,
    onStranded,
    malformed,
    controller,
    trace,
    appliedPositions,
    appliedByEpoch,
    confirmations,
    verdicts,
    strands,
    onStrand,
    cursor,
    slot: () => slot,
  }
}

test('commit pages switch immediately to child coverage', async () => {
  const h = fixture()
  h.status({ at: 0, state: 'superseded', adoptedChild: h.node(1) })
  h.page({
    at: 0,
    messages: [
      h.message({ at: 0, position: '10' }),
      h.message({ at: 0, position: '30', childKey: h.key(4).publicKey }),
    ],
  })
  h.page({ at: 1, messages: [h.message({ at: 1, position: '20' })] })
  expect.soft(await h.walker.walk()).toBe(true)
  const firstChildFetch = h.fetch.mock.calls.find(([query]) => query.node === h.node(1))?.[0]
  expect.soft(firstChildFetch).toMatchObject({
    topicID: h.identity.commitTopicID,
    node: h.node(1),
    requireBound: h.identity.chainID,
  })
  expect.soft(firstChildFetch?.after).toBeUndefined()
  expect.soft(h.appliedPositions).toEqual(['10', '20'])
  const cursorAfterHiddenChild = h.writes.find((cursor) => cursor?.position === '20')
  expect.soft(cursorAfterHiddenChild).toEqual(h.cursor(1, '20'))
  const selectedChildKey = {
    source: cursorAfterHiddenChild?.source,
    topicID: firstChildFetch?.topicID,
    authority: cursorAfterHiddenChild?.authority,
  }
  expect.soft(selectedChildKey).toEqual({
    source: h.source,
    topicID: h.identity.commitTopicID,
    authority: { audience: h.audience, chainID: h.identity.chainID, nodeID: h.node(1) },
  })
  expect.soft(h.apply.mock.calls.some(([message]) => message.sequenceID === '30')).toBe(false)
})

test.each(
  (['dead', 'excluded', 'unknown', 'failed'] as const).flatMap((variant) =>
    (['10', '30'] as const).map((candidatePosition) => ({
      variant,
      candidatePosition,
      installedPosition: '20',
    })),
  ),
)(
  'authenticated status defeats sibling position ordering: $variant ($candidatePosition, $installedPosition)',
  async ({ variant, candidatePosition, installedPosition }) => {
    const h = fixture(1)
    const candidate = h.message({
      at: 0,
      position: candidatePosition,
      childKey: h.key(4).publicKey,
    })
    h.status({ at: 0, state: 'superseded', adoptedChild: h.node(1) })
    h.status({ at: 4, state: variant === 'unknown' ? null : variant === 'dead' ? 'dead' : 'live' })
    if (variant === 'failed')
      vi.spyOn(h.chain, 'info').mockRejectedValueOnce(new Error('lookup failed'))
    await h.outbox.putCommitCursor(h.cursor(1, null))
    await h.walker.replace()
    const before = await h.outbox.getCommitCursor()
    h.page({ at: 1, messages: [candidate, h.message({ at: 1, position: '40' })] })
    await h.walker.walk()
    expect(h.hub.chain?.info).toHaveBeenCalledWith({
      chainID: h.identity.chainID,
      nodes: [h.node(0), h.node(4)],
    })
    expect
      .soft(h.apply.mock.calls.map(([message]) => message.sequenceID))
      .toEqual(variant === 'unknown' || variant === 'failed' ? [] : ['40'])
    expect
      .soft(h.confirmations)
      .toEqual(variant === 'unknown' || variant === 'failed' ? [] : ['40'])
    expect.soft(h.verdicts).toEqual([])
    expect.soft(h.strands).toEqual([])
    expect.soft(h.speculativeProofCalls()).toBe(0)
    expect.soft(h.writes.filter((cursor) => cursor?.stranded)).toEqual([])
    if (variant === 'unknown' || variant === 'failed') {
      expect(await h.outbox.getCommitCursor()).toEqual(before)
      expect(h.prove).not.toHaveBeenCalled()
      expect(h.fetch).toHaveBeenCalledOnce()
    } else {
      expect(h.prove).toHaveBeenCalledOnce()
      expect(h.appliedPositions).not.toContain(candidatePosition)
      expect(h.appliedByEpoch.get(0)?.sequenceID).toBe(installedPosition)
    }
  },
)

test('authenticated candidates are intercepted before legacy fork effects', async () => {
  const h = fixture()
  const dead = h.message({ at: 0, position: '10', childKey: h.key(3).publicKey })
  const excluded = h.message({ at: 0, position: '20', childKey: h.key(4).publicKey })
  h.status({ at: 0, state: 'superseded', adoptedChild: h.node(1) })
  h.status({ at: 3, state: 'dead' })
  h.page({ at: 0, messages: [dead, excluded, h.message({ at: 0, position: '30' })] })
  await h.walker.walk()
  expect(h.appliedPositions).toEqual(['30'])
  expect.soft(h.apply.mock.calls.map(([message]) => message.sequenceID)).toEqual(['30'])
  expect.soft(h.confirmations).toEqual(['30'])
  expect.soft(h.verdicts).toEqual([])
  expect.soft(h.strands).toEqual([])
  expect.soft(h.speculativeProofCalls()).toBe(0)
  expect.soft(h.writes.filter((cursor) => cursor?.stranded)).toEqual([])
})

test('every incoming advance drains proves saves and prepares before the next fetch', async () => {
  const h = fixture()
  h.page({ at: 0, messages: [h.message({ at: 0, position: '10', external: false })] })
  h.page({ at: 1, messages: [h.message({ at: 1, position: '20', external: false })] })
  await h.walker.walk()
  expect(h.trace).toEqual([
    'replace',
    'prepare',
    `fetch:${h.node(0)}`,
    'drain',
    'apply',
    'prove',
    'save',
    'cursor',
    'replace',
    'cursor',
    'replace',
    'prepare',
    'afterAdvance',
    `fetch:${h.node(1)}`,
    'drain',
    'apply',
    'prove',
    'save',
    'cursor',
    'replace',
    'cursor',
    'replace',
    'prepare',
    'afterAdvance',
    `fetch:${h.node(2)}`,
  ])
  expect(h.hub.chain?.bind).not.toHaveBeenCalled()
  expect(h.slot().anchor.epoch).toBe(0)
  expect(h.slot().proved?.nodeID).toBe(h.node(2))
})

test('off node deliveries and bound metadata never manufacture coverage', async () => {
  const h = fixture(1)
  await h.outbox.putCommitCursor(h.cursor(1))
  await h.walker.replace()
  const before = await h.outbox.getCommitCursor()
  await h.walker.receive(h.message({ at: 0, position: '90' }))
  expect(h.trigger).toHaveBeenCalledOnce()
  expect(await h.outbox.getCommitCursor()).toEqual(before)
  h.page({ at: 1, messages: [], metadata: { head: '99', oldest: '90' } })
  await h.walker.walk()
  expect(h.onError).not.toHaveBeenCalled()
  expect(await h.outbox.getCommitCursor()).toEqual(before)
  h.page({ at: 1, messages: [], metadata: { head: '99', oldest: null, gap: true } })
  await h.walker.walk()
  expect(h.onError).toHaveBeenCalledOnce()
  expect(await h.outbox.getCommitCursor()).toEqual({ ...before, stranded: true })
})

test.each(
  (['dead', 'excluded'] as const).flatMap((variant) =>
    (['10', '30'] as const).map((loserPosition) => ({
      variant,
      loserPosition,
      winnerPosition: '20',
    })),
  ),
)(
  'current parent skips $variant at $loserPosition and follows its adopted winner',
  async ({ variant, loserPosition, winnerPosition }) => {
    const h = fixture()
    h.status({ at: 0, state: 'superseded', adoptedChild: h.node(1) })
    h.status({ at: 4, state: variant === 'dead' ? 'dead' : 'live' })
    const loser = h.message({ at: 0, position: loserPosition, childKey: h.key(4).publicKey })
    const winner = h.message({ at: 0, position: winnerPosition })
    h.page({
      at: 0,
      messages: [loser, winner].sort((a, b) => a.sequenceID.localeCompare(b.sequenceID)),
    })
    await h.walker.walk()
    expect.soft(h.apply.mock.calls.map(([message]) => message.sequenceID)).toEqual([winnerPosition])
    expect.soft(h.confirmations).toEqual([winnerPosition])
    expect.soft(h.verdicts).toEqual([])
    expect.soft(h.strands).toEqual([])
    expect.soft(h.speculativeProofCalls()).toBe(0)
    expect.soft(h.writes.filter((cursor) => cursor?.stranded)).toEqual([])
    expect(h.prove).toHaveBeenCalledOnce()
    expect(h.fetch.mock.calls[1]?.[0].node).toBe(h.node(1))
  },
)

test.each(['parent', 'child', 'lookup'] as const)(
  'unresolved current %s parks ahead of the winner without covering it',
  async (variant) => {
    const h = fixture()
    h.status({ at: 0, state: 'superseded', adoptedChild: h.node(1) })
    if (variant === 'parent') h.status({ at: 0, state: null })
    if (variant === 'child') h.status({ at: 4, state: null })
    if (variant === 'lookup')
      vi.spyOn(h.chain, 'info').mockRejectedValueOnce(new Error('lookup failed'))
    h.page({
      at: 0,
      messages: [
        h.message({ at: 0, position: '10', childKey: h.key(4).publicKey }),
        h.message({ at: 0, position: '20' }),
      ],
    })
    await h.walker.walk()
    expect(h.apply).not.toHaveBeenCalled()
    expect(h.writes).toEqual([])
    expect.soft(h.confirmations).toEqual([])
    expect.soft(h.verdicts).toEqual([])
    expect.soft(h.strands).toEqual([])
    expect.soft(h.speculativeProofCalls()).toBe(0)
    expect(h.prove).not.toHaveBeenCalled()
    expect(h.fetch).toHaveBeenCalledOnce()
    expect(h.trigger).toHaveBeenCalled()
  },
)

test.each([
  'topic',
  'node',
  'missing node',
  'missing transition',
  'bytes',
  'rotation parent',
  'rotation topic',
  'rotation chain',
  'derived child',
  'status identity',
] as const)('malformed %s is ignored before any legacy effect', async (variant) => {
  const h = fixture()
  const malformed = h.message({ at: 0, position: '10' })
  if (variant === 'topic') malformed.topicID = 'other'
  if (variant === 'node') malformed.nodeID = h.node(3)
  if (variant === 'missing node') malformed.nodeID = null
  if (variant === 'missing transition') malformed.transition = undefined
  if (variant === 'bytes')
    malformed.transition = { rotation: new Uint8Array([255]), handover: null, delegation: null }
  if (['rotation parent', 'rotation topic', 'rotation chain', 'derived child'].includes(variant)) {
    if (malformed.transition == null) throw new Error('Missing fixture transition')
    const rotation = decodeHubStatement(
      decodeSignedHubStatement(malformed.transition.rotation).statement,
    )
    if (rotation.kind !== 'rotation') throw new Error('unexpected rotation')
    if (variant === 'rotation parent') rotation.parent = fromB64U(h.node(3))
    if (variant === 'rotation topic') rotation.commitTopic = h.node(3)
    if (variant === 'rotation chain') rotation.chainID = fromB64U(h.node(3))
    if (variant === 'derived child') rotation.childKey = h.key(0).publicKey
    malformed.transition = {
      rotation: encodeSignedHubStatement(
        signHubStatement({ secretKey: h.key(0).secretKey, statement: rotation }),
      ),
      handover: null,
      delegation: null,
    }
  }
  if (variant === 'status identity')
    vi.spyOn(h.chain, 'info').mockResolvedValueOnce({
      genesis: encodeSignedHubStatement(
        signHubStatement({
          secretKey: hubKeyPairFromSeed(new Uint8Array(32).fill(1)).secretKey,
          statement: {
            kind: 'genesis',
            chainID: deriveChainID(h.identity.anchor.genesisKey),
            rootEpoch: 0,
            rootKey: h.key(0).publicKey,
            rendezvousKey: h.key(4).publicKey,
            initialControllerKey: null,
            commitTag: h.identity.commitTag,
            rendezvousTag: h.identity.rendezvousTag,
          },
        }),
      ),
      controllerKey: null,
      controllerIndex: 0,
      controllerSeq: 0,
      handovers: [],
      nodes: [
        { nodeID: h.node(0), state: 'live', adoptedChild: null, head: null },
        { nodeID: h.node(3), state: 'live', adoptedChild: null, head: null },
      ],
    })
  h.page({ at: 0, messages: [malformed, h.message({ at: 0, position: '20' })] })
  await h.walker.walk()
  const acceptedPositions = variant === 'status identity' ? [] : ['20']
  expect.soft(h.apply.mock.calls.map(([message]) => message.sequenceID)).toEqual(acceptedPositions)
  expect.soft(h.confirmations).toEqual(acceptedPositions)
  expect.soft(h.verdicts).toEqual([])
  expect.soft(h.strands).toEqual([])
  expect.soft(h.speculativeProofCalls()).toBe(0)
  expect.soft(h.writes.filter((cursor) => cursor?.stranded)).toEqual([])
  expect(h.onError).toHaveBeenCalledOnce()
  expect(h.prove).toHaveBeenCalledTimes(variant === 'status identity' ? 0 : 1)
})

test.each(['transition', 'sender', 'exporter', 'handover', 'signature'] as const)(
  'authenticated candidates still require MLS %s verification',
  async (variant) => {
    const h = fixture()
    const candidate = h.message({ at: 0, position: '10' })
    if (candidate.transition == null) throw new Error('Missing fixture transition')
    if (variant === 'sender') candidate.senderDID = 'did:key:impostor'
    if (variant === 'transition' || variant === 'exporter') {
      const statement = decodeHubStatement(
        decodeSignedHubStatement(candidate.transition.rotation).statement,
      )
      if (statement.kind !== 'rotation') throw new Error('unexpected rotation')
      if (variant === 'transition') statement.epoch = 9
      else statement.childKey = h.key(4).publicKey
      candidate.transition.rotation = encodeSignedHubStatement(
        signHubStatement({ secretKey: h.key(0).secretKey, statement }),
      )
    }
    if (variant === 'handover') candidate.transition.handover = new Uint8Array([255])
    if (variant === 'signature') {
      const signed = decodeSignedHubStatement(candidate.transition.rotation)
      const statement = decodeHubStatement(signed.statement)
      candidate.transition.rotation = encodeSignedHubStatement(
        signHubStatement({ secretKey: h.key(3).secretKey, statement }),
      )
    }
    h.page({ at: 0, messages: [candidate, h.message({ at: 0, position: '20' })] })
    await h.walker.walk()
    expect(h.apply).toHaveBeenCalledOnce()
    expect(h.mls.epoch()).toBe(0)
    expect.soft(h.confirmations).toEqual([])
    expect.soft(h.verdicts).toEqual(['refused:transition'])
    expect(await h.outbox.getCommitCursor()).toEqual({ ...h.cursor(0, null), stranded: true })
    expect(h.prove).not.toHaveBeenCalled()
    expect(h.fetch).toHaveBeenCalledOnce()
  },
)

test.each([
  'drain',
  'apply',
  'prove',
  'save',
  'cursor',
  'replace',
  'prepare',
  'afterAdvance',
] as const)('failed %s blocks the next fetch and runtime work', async (phase) => {
  const h = fixture()
  h.page({ at: 0, messages: [h.message({ at: 0, position: '10' })] })
  await h.walker.replace()
  const fail = async () => {
    throw new Error(phase)
  }
  if (phase === 'drain') h.drain.mockImplementation(fail)
  if (phase === 'apply') h.apply.mockImplementation(fail)
  if (phase === 'prove') h.prove.mockImplementation(fail)
  if (phase === 'save') h.save.mockImplementation(fail)
  if (phase === 'cursor') vi.spyOn(h.outbox, 'putCommitCursor').mockImplementation(fail)
  if (phase === 'replace') vi.spyOn(h.outbox, 'getCommitCursor').mockImplementation(fail)
  if (phase === 'prepare')
    vi.mocked(h.bindings.prepare)
      .mockImplementationOnce(async () => 'bound')
      .mockImplementation(fail)
  if (phase === 'afterAdvance') h.afterAdvance.mockImplementation(fail)
  await expect(h.walker.walk()).rejects.toThrow(phase)
  expect(h.fetch).toHaveBeenCalledOnce()
  if (phase !== 'afterAdvance') expect(h.afterAdvance).not.toHaveBeenCalled()
})

test.each(['source', 'audience', 'chain', 'node', 'epoch', 'stranded'] as const)(
  'replacement preserves an existing durable strand despite a %s mismatch',
  async (variant) => {
    const h = fixture()
    const stored = { ...h.cursor(0), stranded: true as const }
    if (stored.authority == null) throw new Error('Missing fixture authority')
    if (variant === 'source') stored.source = 'hub:other'
    if (variant === 'audience') stored.authority.audience = 'did:key:other'
    if (variant === 'chain') stored.authority.chainID = h.node(4)
    if (variant === 'node') stored.authority.nodeID = h.node(4)
    if (variant === 'epoch') stored.epoch = 1
    await h.outbox.putCommitCursor(stored)
    h.writes.length = 0
    await h.walker.replace()
    await h.walker.walk()
    expect(await h.outbox.getCommitCursor()).toEqual(stored)
    expect(h.writes).toEqual([])
    expect(h.chain.info).not.toHaveBeenCalled()
    expect(h.fetch).not.toHaveBeenCalled()
    expect(h.apply).not.toHaveBeenCalled()
  },
)

test.each(['ancestor', 'ahead', 'sideways', 'source', 'audience', 'chain', 'unqualified'] as const)(
  'non-stranded %s coverage starts the installed node independently',
  async (variant) => {
    const h = fixture(1)
    const stored = h.cursor(variant === 'ancestor' ? 0 : 2, '90')
    if (stored.authority == null) throw new Error('Missing fixture authority')
    if (variant === 'sideways') stored.epoch = 1
    if (variant === 'source') stored.source = 'hub:other'
    if (variant === 'audience') stored.authority.audience = 'did:key:other'
    if (variant === 'chain') stored.authority.chainID = h.node(4)
    if (variant === 'unqualified') delete stored.authority
    await h.outbox.putCommitCursor(stored)
    h.writes.length = 0
    await h.walker.replace()
    expect(await h.outbox.getCommitCursor()).toEqual(h.cursor(1, null))
    await h.walker.walk()
    expect(h.fetch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ node: h.node(1) }))
    expect(h.fetch.mock.calls[0]?.[0].after).toBeUndefined()
    expect(h.writes).toEqual([h.cursor(1, null)])
    expect(h.apply).not.toHaveBeenCalled()
    expect(h.onError).not.toHaveBeenCalled()
    if (variant === 'ahead' || variant === 'sideways')
      expect(h.chain.info).toHaveBeenCalledExactlyOnceWith({
        chainID: h.identity.chainID,
        nodes: [h.node(2)],
      })
    else expect(h.chain.info).not.toHaveBeenCalled()
  },
)

test.each(['ahead', 'sideways'] as const)(
  'missing %s cursor evidence raises rollback without overwriting or reading',
  async (variant) => {
    const h = fixture(1)
    const stored = h.cursor(2)
    if (variant === 'sideways') stored.epoch = 1
    await h.outbox.putCommitCursor(stored)
    h.writes.length = 0
    h.statuses.delete(h.node(2))
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(h.walker.walk()).rejects.toMatchObject({
        name: 'RollbackSuspectedError',
        nodeID: h.node(2),
        epoch: stored.epoch,
      })
    }
    expect(await h.outbox.getCommitCursor()).toEqual(stored)
    expect(h.writes).toEqual([])
    expect(h.fetch).not.toHaveBeenCalled()
    expect(h.apply).not.toHaveBeenCalled()
  },
)

test('an unknown cursor chain raises rollback and leaves evidence untouched', async () => {
  const h = fixture(1)
  const stored = h.cursor(2)
  await h.outbox.putCommitCursor(stored)
  h.writes.length = 0
  vi.mocked(h.chain.info).mockRejectedValue(new NodeUnknownError())
  await expect(h.walker.replace()).rejects.toBeInstanceOf(RollbackSuspectedError)
  expect(await h.outbox.getCommitCursor()).toEqual(stored)
  expect(h.writes).toEqual([])
  expect(h.fetch).not.toHaveBeenCalled()
})

test.each([false, true])(
  'future cursor evidence survives replacement of the saved proof by an older installed proof (warm %s)',
  async (warm) => {
    const h = fixture(2)
    await h.proofs.proveInstalled()
    await h.outbox.putCommitCursor(h.cursor(2))
    if (warm) await h.walker.replace()
    const parent = createMemoryGroupMLS({
      epoch: 1,
      hubAnchor: h.identity.anchor,
      localDID: 'did:key:receiver',
    })
    const savedChild = h.slot().proved
    h.crypto.setEpoch(1)
    h.mls.readEpoch = () => parent.readEpoch()
    await h.proofs.proveInstalled()
    expect(savedChild?.nodeID).toBe(h.node(2))
    expect(h.slot().proved?.nodeID).toBe(h.node(1))
    h.statuses.delete(h.node(2))
    await h.proofs.checkSaved()
    h.writes.length = 0
    await expect(h.walker.replace()).rejects.toMatchObject({
      name: 'RollbackSuspectedError',
      nodeID: h.node(2),
      epoch: 2,
    })
    expect(await h.outbox.getCommitCursor()).toEqual(h.cursor(2))
    expect(h.writes).toEqual([])
    expect(h.fetch).not.toHaveBeenCalled()
  },
)

test('matching coverage alone seeds the exclusive after cursor', async () => {
  const h = fixture()
  await h.outbox.putCommitCursor(h.cursor(0, '07'))
  await h.walker.replace()
  await h.walker.walk()
  expect(h.fetch.mock.calls[0]?.[0]).toMatchObject({
    after: '07',
    node: h.node(0),
    requireBound: h.identity.chainID,
    bound: true,
  })
})

test.each([false, true])('explicit gaps strand even first reads (empty %s)', async (empty) => {
  const h = fixture()
  h.page({
    at: 0,
    messages: empty ? [] : [h.message({ at: 0, position: '30' })],
    metadata: { gap: true, head: '99', oldest: empty ? null : '30' },
  })
  await h.walker.walk()
  await h.walker.walk()
  expect(h.onError).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ message: 'Anchored commit retention-gap' }),
  )
  expect(await h.outbox.getCommitCursor()).toEqual({ ...h.cursor(0, null), stranded: true })
  expect(h.apply).not.toHaveBeenCalled()
})

test('held old pages cannot write coverage after replacement', async () => {
  const h = fixture()
  const entered = deferred<void>()
  const held = deferred<HubFetchTopicResult>()
  h.fetch.mockImplementationOnce(async () => {
    entered.resolve()
    return await held.promise
  })
  const walking = h.walker.walk()
  const rejected = expect(walking).rejects.toThrow('context changed')
  await entered.promise
  const advanced = await h.apply(h.message({ at: 0, position: '05' }))
  expect(advanced.advanced).toBe(true)
  await h.proofs.proveInstalled()
  await h.outbox.putCommitCursor(h.cursor(1, null))
  h.writes.length = 0
  h.apply.mockClear()
  const replacing = h.walker.replace()
  held.resolve({
    messages: [h.message({ at: 0, position: '10' })],
    head: '10',
    oldest: '10',
    gap: false,
  })
  await rejected
  await replacing
  await h.walker.walk()
  expect(h.fetch.mock.calls.at(-1)?.[0]).toMatchObject({ node: h.node(1) })
  expect(h.fetch.mock.calls.at(-1)?.[0].after).toBeUndefined()
  expect(h.writes).toEqual([])
  expect(h.apply).not.toHaveBeenCalled()
})

test('drained waits for started hub work after cancellation', async () => {
  const h = fixture()
  const entered = deferred<void>()
  const held = deferred<HubFetchTopicResult>()
  h.fetch.mockImplementationOnce(async () => {
    entered.resolve()
    return await held.promise
  })
  const walking = h.walker.walk()
  const rejected = expect(walking).rejects.toThrow()
  await entered.promise
  h.controller.abort()
  let drained = false
  const draining = h.walker.drained().then(() => {
    drained = true
  })
  await Promise.resolve()
  expect(drained).toBe(false)
  held.resolve({
    messages: [h.message({ at: 0, position: '10' })],
    head: '10',
    oldest: '10',
    gap: false,
  })
  await rejected
  await draining
  expect(drained).toBe(true)
  expect(h.apply).not.toHaveBeenCalled()
  expect(h.writes).toEqual([])
})

test.each([
  'apply-rejects-after-adoption',
  'prove',
  'save',
  'cursor',
  'replace',
  'prepare',
  'afterAdvance',
] as const)('an incomplete advance retries %s before any child read', async (phase) => {
  const h = fixture()
  h.page({ at: 0, messages: [h.message({ at: 0, position: '10' })] })
  await h.walker.replace()
  const fail = async () => {
    throw new Error(phase)
  }
  if (phase === 'apply-rejects-after-adoption') {
    const original = h.apply.getMockImplementation()
    if (original == null) throw new Error('Missing fixture apply')
    h.apply.mockImplementationOnce(async (message) => {
      await original(message)
      return await fail()
    })
    h.prove.mockImplementation(fail)
  }
  if (phase === 'prove') h.prove.mockImplementation(fail)
  if (phase === 'save') h.save.mockImplementation(fail)
  if (phase === 'cursor') vi.spyOn(h.outbox, 'putCommitCursor').mockImplementation(fail)
  if (phase === 'replace') vi.spyOn(h.outbox, 'getCommitCursor').mockImplementation(fail)
  if (phase === 'prepare')
    vi.mocked(h.bindings.prepare)
      .mockImplementationOnce(async () => 'bound')
      .mockImplementation(fail)
  if (phase === 'afterAdvance') h.afterAdvance.mockImplementation(fail)
  await expect(h.walker.walk()).rejects.toThrow(phase)
  await expect(h.walker.walk()).rejects.toThrow(phase)
  expect(h.fetch).toHaveBeenCalledOnce()
  expect(h.apply).toHaveBeenCalledOnce()
})

test.each(['gap', 'refusal'] as const)(
  'failed genuine %s persistence gates every subsequent advance',
  async (variant) => {
    const h = fixture()
    await h.outbox.putCommitCursor(h.cursor(0))
    h.page({
      at: 0,
      messages: [h.message({ at: 0, position: '10' })],
      metadata: { gap: variant === 'gap' },
    })
    if (variant === 'refusal')
      h.apply.mockResolvedValue({
        advanced: false,
        epochBefore: 0,
        epochAfter: 0,
        refusal: 'transition',
      })
    vi.spyOn(h.outbox, 'putCommitCursor').mockRejectedValue(new Error('save strand'))
    await expect(h.walker.walk()).rejects.toThrow('save strand')
    h.page({ at: 0, messages: [h.message({ at: 0, position: '20' })] })
    await expect(h.walker.replace()).rejects.toThrow('save strand')
    await expect(h.walker.walk()).rejects.toThrow('save strand')
    expect(h.apply).toHaveBeenCalledTimes(variant === 'gap' ? 0 : 1)
    expect(h.fetch).toHaveBeenCalledOnce()
  },
)

test('failed cursor loads block reads and adoption', async () => {
  const h = fixture()
  vi.spyOn(h.outbox, 'getCommitCursor').mockRejectedValue(new Error('load failed'))
  h.page({ at: 0, messages: [h.message({ at: 0, position: '10' })] })
  await expect(h.walker.walk()).rejects.toThrow('load failed')
  expect(h.fetch).not.toHaveBeenCalled()
  expect(h.apply).not.toHaveBeenCalled()
})

test('held status results have no effects after connection replacement', async () => {
  const h = fixture()
  const entered = deferred<void>()
  const release = deferred<void>()
  const chain = h.chain
  const lookup = chain.info
  vi.spyOn(chain, 'info').mockImplementationOnce(async (query) => {
    const result = await lookup(query)
    entered.resolve()
    await release.promise
    return result
  })
  h.page({ at: 0, messages: [h.message({ at: 0, position: '10' })] })
  const walking = h.walker.walk()
  const rejected = expect(walking).rejects.toThrow('context changed')
  await entered.promise
  h.hub.chain = { ...chain }
  release.resolve()
  await rejected
  expect(h.apply).not.toHaveBeenCalled()
  expect(h.writes).toEqual([])
  expect(h.prove).not.toHaveBeenCalled()
  expect(h.onError).not.toHaveBeenCalled()
})

test('a replacement connection prepares again before fetching', async () => {
  const h = fixture()
  await h.walker.walk()
  h.trace.length = 0
  h.hub.chain = { ...h.chain }
  await h.walker.walk()
  expect(h.trace).toEqual(['replace', 'prepare', `fetch:${h.node(0)}`])
})

test('a sparse bound page without an explicit gap cannot strand', async () => {
  const h = fixture()
  await h.outbox.putCommitCursor(h.cursor(0, '01'))
  h.status({ at: 4, state: 'dead' })
  h.page({
    at: 0,
    messages: [h.message({ at: 0, position: '90', childKey: h.key(4).publicKey })],
    metadata: { oldest: '90', head: '99' },
  })
  await h.walker.walk()
  expect(h.onError).not.toHaveBeenCalled()
  expect.soft(h.writes.filter((cursor) => cursor?.stranded)).toEqual([])
  expect(await h.outbox.getCommitCursor()).toEqual(h.cursor(0, '90'))
  expect(h.apply).not.toHaveBeenCalled()
})

test('on node push wakes a qualified walk instead of covering its acceptance position', async () => {
  const h = fixture()
  const pushed = { ...h.message({ at: 0, position: 'delivery-99' }), logPosition: '10' }
  h.page({ at: 0, messages: [h.message({ at: 0, position: '10' })] })
  await h.walker.receive(pushed)
  expect(h.appliedPositions).toEqual(['10'])
  expect(
    h.writes.filter((cursor) => cursor?.position != null).map((cursor) => cursor?.position),
  ).toEqual(['10'])
  expect(h.fetch.mock.calls[0]?.[0].after).toBeUndefined()
})

test('a dead installed parent parks without changing branches', async () => {
  const h = fixture()
  h.status({ at: 0, state: 'dead' })
  h.page({ at: 0, messages: [h.message({ at: 0, position: '10' })] })
  await h.walker.walk()
  expect(h.trigger).toHaveBeenCalledOnce()
  expect(h.apply).not.toHaveBeenCalled()
  expect(h.prove).not.toHaveBeenCalled()
  expect(h.writes).toEqual([])
})

test('a live parent skips a dead child before following a valid child', async () => {
  const h = fixture()
  h.status({ at: 3, state: 'dead' })
  h.page({
    at: 0,
    messages: [
      h.message({ at: 0, position: '10', childKey: h.key(3).publicKey }),
      h.message({ at: 0, position: '20' }),
    ],
  })
  await h.walker.walk()
  expect.soft(h.apply.mock.calls.map(([message]) => message.sequenceID)).toEqual(['20'])
  expect.soft(h.confirmations).toEqual(['20'])
  expect.soft(h.verdicts).toEqual([])
  expect.soft(h.strands).toEqual([])
  expect.soft(h.speculativeProofCalls()).toBe(0)
  expect.soft(h.writes.filter((cursor) => cursor?.stranded)).toEqual([])
})

test('failed explicit gap persistence is retried before replacement or reads', async () => {
  const h = fixture()
  await h.outbox.putCommitCursor(h.cursor(0, '05'))
  h.page({ at: 0, messages: [], metadata: { head: '99', gap: true } })
  const put = vi.mocked(h.outbox.putCommitCursor).getMockImplementation()
  if (put == null) throw new Error('Missing cursor implementation')
  vi.spyOn(h.outbox, 'putCommitCursor').mockRejectedValueOnce(new Error('strand failed'))
  await expect(h.walker.walk()).rejects.toThrow('strand failed')
  vi.mocked(h.outbox.putCommitCursor).mockImplementation(put)
  h.page({ at: 0, messages: [h.message({ at: 0, position: '10' })] })
  await h.walker.replace()
  await h.walker.walk()
  expect(await h.outbox.getCommitCursor()).toEqual({ ...h.cursor(0, '05'), stranded: true })
  expect(h.apply).not.toHaveBeenCalled()
  expect(h.fetch).toHaveBeenCalledOnce()
})

test.each(['malformed', 'off node'] as const)(
  'a full %s page can be scanned without inventing durable coverage',
  async (variant) => {
    const h = fixture()
    const ignored = Array.from({ length: 100 }, (_, index) => {
      const message = h.message({
        at: variant === 'off node' ? 3 : 0,
        position: String(index + 1).padStart(3, '0'),
      })
      if (variant === 'malformed') message.topicID = 'wrong'
      return message
    })
    h.page({ at: 0, messages: [...ignored, h.message({ at: 0, position: '101' })] })
    await h.walker.walk()
    expect(h.fetch.mock.calls[1]?.[0]).toMatchObject({ node: h.node(0), after: '100' })
    expect(h.appliedPositions).toEqual(['101'])
    expect(
      h.writes.filter((cursor) => cursor?.position != null).map((cursor) => cursor?.position),
    ).toEqual(['101'])
  },
)

test('a completed walk leaves restartable child coverage without copying a parent position', async () => {
  const h = fixture()
  h.page({ at: 0, messages: [h.message({ at: 0, position: '30' })] })
  await h.walker.walk()
  expect(await h.outbox.getCommitCursor()).toEqual(h.cursor(1, null))
  await h.walker.drained()
  h.fetch.mockClear()
  h.page({ at: 1, messages: [h.message({ at: 1, position: '20' })] })
  const restarted = h.createWalker()
  await restarted.walk()
  expect(h.fetch.mock.calls[0]?.[0]).toMatchObject({ node: h.node(1) })
  expect(h.fetch.mock.calls[0]?.[0].after).toBeUndefined()
  expect(h.appliedPositions).toEqual(['30', '20'])
  expect.soft(h.writes.filter((cursor) => cursor?.stranded)).toEqual([])
})

test('replacement retires an incomplete advance after an externally proved recovery', async () => {
  const h = fixture()
  h.page({ at: 0, messages: [h.message({ at: 0, position: '10' })] })
  h.afterAdvance.mockRejectedValue(new Error('reconciliation failed'))
  await expect(h.walker.walk()).rejects.toThrow('reconciliation failed')
  expect(h.mls.epoch()).toBe(1)
  const recovered = await h.apply(h.message({ at: 1, position: '20' }))
  expect(recovered.advanced).toBe(true)
  await h.proofs.proveInstalled()
  await h.outbox.putCommitCursor(h.cursor(2, null))
  await h.walker.replace()
  h.fetch.mockClear()
  h.prove.mockClear()
  await expect(h.walker.walk()).resolves.toBe(false)
  expect(h.fetch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ node: h.node(2) }))
  expect(h.prove).not.toHaveBeenCalled()
  expect(await h.outbox.getCommitCursor()).toEqual(h.cursor(2, null))
})

test('a late apply result cannot restore an advance retired by replacement', async () => {
  const h = fixture()
  const original = h.apply.getMockImplementation()
  if (original == null) throw new Error('Missing apply implementation')
  const entered = deferred<void>()
  const release = deferred<void>()
  h.apply.mockImplementationOnce(async (message) => {
    const result = await original(message)
    entered.resolve()
    await release.promise
    return result
  })
  h.page({ at: 0, messages: [h.message({ at: 0, position: '10' })] })
  const walking = h.walker.walk()
  const rejected = expect(walking).rejects.toThrow('context changed')
  await entered.promise
  await original(h.message({ at: 1, position: '20' }))
  await h.proofs.proveInstalled()
  await h.outbox.putCommitCursor(h.cursor(2, null))
  const replacing = h.walker.replace()
  release.resolve()
  await rejected
  await replacing
  h.prove.mockClear()
  h.fetch.mockClear()
  await expect(h.walker.walk()).resolves.toBe(false)
  expect(h.prove).not.toHaveBeenCalled()
  expect(h.fetch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ node: h.node(2) }))
})

test('a landed adoption followed by apply rejection cannot resume parent reads', async () => {
  const h = fixture()
  const original = h.apply.getMockImplementation()
  if (original == null) throw new Error('Missing fixture apply')
  h.page({ at: 0, messages: [h.message({ at: 0, position: '10' })] })
  h.page({ at: 1, messages: [h.message({ at: 1, position: '20' })] })
  h.apply.mockImplementationOnce(async (message) => {
    await original(message)
    throw new Error('adoption landed, later callback effect rejected')
  })
  await expect(h.walker.walk()).rejects.toThrow('adoption landed')
  expect(h.mls.epoch()).toBe(1)
  const callsBeforeRetry = h.fetch.mock.calls.length
  h.trace.length = 0
  await expect.soft(h.walker.walk()).resolves.toBe(true)
  expect
    .soft(h.fetch.mock.calls.slice(callsBeforeRetry).some(([q]) => q.node === h.node(0)))
    .toBe(false)
  expect.soft(h.appliedPositions).toEqual(['10', '20'])
  expect.soft(h.slot().proved?.nodeID).toBe(h.node(2))
  expect
    .soft(h.trace.slice(0, 9))
    .toEqual([
      'prove',
      'save',
      'cursor',
      'replace',
      'cursor',
      'replace',
      'prepare',
      'afterAdvance',
      `fetch:${h.node(1)}`,
    ])
  expect.soft(h.apply.mock.calls.map(([message]) => message.sequenceID)).toEqual(['10', '20'])
})

test.each(['MLS only', 'installed key only', 'position unavailable'] as const)(
  'an unresolved rejected apply blocks reads when state is %s',
  async (state) => {
    const h = fixture()
    const candidate = h.message({ at: 0, position: '10' })
    h.page({ at: 0, messages: [candidate] })
    h.page({ at: 1, messages: [h.message({ at: 1, position: '20' })] })
    h.apply.mockRejectedValueOnce(new Error('apply outcome unknown'))
    await expect(h.walker.walk()).rejects.toThrow('apply outcome unknown')
    if (state === 'MLS only') {
      await h.mls.processCommit({
        commit: candidate.payload,
        context: { senderDID: candidate.senderDID },
        transition:
          candidate.transition == null
            ? undefined
            : {
                ...candidate.transition,
                topicID: candidate.topicID,
              },
      })
    }
    if (state === 'installed key only') h.crypto.setEpoch(1)
    if (state === 'position unavailable')
      vi.spyOn(h.proofs, 'position').mockRejectedValue(new Error('position unavailable'))
    for (let retry = 0; retry < 2; retry++) {
      await expect(h.walker.walk()).rejects.toThrow()
      await expect(h.walker.receive(candidate)).rejects.toThrow()
    }
    expect.soft(h.fetch).toHaveBeenCalledOnce()
    expect.soft(h.apply).toHaveBeenCalledOnce()
    expect.soft(h.prove).not.toHaveBeenCalled()
    expect.soft(h.writes).toEqual([])
    expect.soft(h.afterAdvance).not.toHaveBeenCalled()
  },
)

test('a rejected apply that lands before the next walk resumes at the child', async () => {
  const h = fixture()
  const original = h.apply.getMockImplementation()
  if (original == null) throw new Error('Missing fixture apply')
  const candidate = h.message({ at: 0, position: '10' })
  h.page({ at: 0, messages: [candidate] })
  h.page({ at: 1, messages: [h.message({ at: 1, position: '20' })] })
  h.apply.mockRejectedValueOnce(new Error('apply outcome unknown'))
  await expect(h.walker.walk()).rejects.toThrow('apply outcome unknown')
  await original(candidate)
  h.trace.length = 0
  await expect(h.walker.walk()).resolves.toBe(true)
  expect(h.trace[0]).toBe('prove')
  expect(h.fetch.mock.calls[1]?.[0]).toMatchObject({ node: h.node(1) })
  expect(h.appliedPositions).toEqual(['10', '20'])
})

test('an unlanded apply throw retries the same position on the next walk', async () => {
  const h = fixture()
  await h.outbox.putCommitCursor(h.cursor(0, '05'))
  h.writes.length = 0
  h.page({ at: 0, messages: [h.message({ at: 0, position: '10' })] })
  const failure = new Error('store unavailable')
  h.apply.mockRejectedValueOnce(failure)
  await expect(h.walker.walk()).rejects.toBe(failure)
  expect(h.onError).toHaveBeenCalledExactlyOnceWith(failure)
  expect(h.writes).toEqual([])
  expect(h.walker.isStranded()).toBe(false)
  await expect(h.walker.walk()).resolves.toBe(true)
  expect(h.fetch.mock.calls.slice(0, 2).map(([query]) => [query.node, query.after])).toEqual([
    [h.node(0), '05'],
    [h.node(0), '05'],
  ])
  expect(h.apply.mock.calls.map(([message]) => message.sequenceID)).toEqual(['10', '10'])
  expect(h.appliedPositions).toEqual(['10'])
  expect(await h.outbox.getCommitCursor()).toEqual(h.cursor(1, null))
})

test('repeated unlanded apply throws never strand or cover the position', async () => {
  const h = fixture()
  const candidate = h.message({ at: 0, position: '10' })
  h.page({ at: 0, messages: [candidate] })
  for (let attempt = 0; attempt < 4; attempt++) {
    const failure = new Error(`store unavailable ${attempt}`)
    h.apply.mockRejectedValueOnce(failure)
    await expect(attempt % 2 === 0 ? h.walker.walk() : h.walker.receive(candidate)).rejects.toBe(
      failure,
    )
    expect(h.walker.isStranded()).toBe(false)
  }
  expect(h.writes).toEqual([])
  expect(h.apply).toHaveBeenCalledTimes(4)
  expect(h.prove).not.toHaveBeenCalled()
  await expect(h.walker.walk()).resolves.toBe(true)
  expect(h.appliedPositions).toEqual(['10'])
  expect(h.writes.filter((cursor) => cursor?.stranded)).toEqual([])
})

test('an apply outcome that was unreadable when it threw is settled by the next walk', async () => {
  const h = fixture()
  h.page({ at: 0, messages: [h.message({ at: 0, position: '10' })] })
  const readEpoch = vi.spyOn(h.mls, 'readEpoch')
  const failure = new Error('store unavailable')
  h.apply.mockImplementationOnce(async () => {
    readEpoch.mockRejectedValue(new Error('epoch unavailable'))
    throw failure
  })
  await expect(h.walker.walk()).rejects.toBe(failure)
  await expect(h.walker.walk()).rejects.toThrow('epoch unavailable')
  expect(h.fetch).toHaveBeenCalledOnce()
  readEpoch.mockRestore()
  await expect(h.walker.walk()).resolves.toBe(true)
  expect(h.appliedPositions).toEqual(['10'])
})

test('a moved proved position keeps a thrown apply unresolved at an unmoved epoch', async () => {
  const h = fixture()
  h.page({ at: 0, messages: [h.message({ at: 0, position: '10' })] })
  h.apply.mockRejectedValueOnce(new Error('store unavailable'))
  await expect(h.walker.walk()).rejects.toThrow('store unavailable')
  const proved = await h.proofs.position()
  const position = vi
    .spyOn(h.proofs, 'position')
    .mockResolvedValue({ ...proved, epoch: 1, nodeID: h.node(1) })
  await expect(h.walker.walk()).rejects.toThrow('Incoming apply outcome is unresolved')
  expect(h.fetch).toHaveBeenCalledOnce()
  position.mockRestore()
  await expect(h.walker.walk()).resolves.toBe(true)
  expect(h.appliedPositions).toEqual(['10'])
})

test('replacement during an unlanded apply throw keeps the parent selection', async () => {
  const h = fixture()
  h.page({ at: 0, messages: [h.message({ at: 0, position: '10' })] })
  const entered = deferred<void>()
  const release = deferred<void>()
  h.apply.mockImplementationOnce(async () => {
    entered.resolve()
    await release.promise
    throw new Error('store unavailable')
  })
  const walking = h.walker.walk()
  const rejected = expect(walking).rejects.toThrow()
  await entered.promise
  const replacing = h.walker.replace()
  release.resolve()
  await rejected
  await replacing
  expect(h.writes).toEqual([])
  await expect(h.walker.walk()).resolves.toBe(true)
  expect(h.appliedPositions).toEqual(['10'])
})

test.each(['unchanged', 'landed', 'recovered'] as const)(
  'replacement reconciles a rejected apply when adoption is %s',
  async (state) => {
    const h = fixture()
    const original = h.apply.getMockImplementation()
    if (original == null) throw new Error('Missing fixture apply')
    const candidate = h.message({ at: 0, position: '10' })
    h.page({ at: 0, messages: [candidate] })
    h.apply.mockImplementationOnce(async (message) => {
      if (state !== 'unchanged') await original(message)
      throw new Error('apply rejected')
    })
    await expect(h.walker.walk()).rejects.toThrow('apply rejected')
    if (state === 'recovered') {
      await original(h.message({ at: 1, position: '20' }))
      await h.proofs.proveInstalled()
      await h.outbox.putCommitCursor(h.cursor(2, null))
    }
    h.trace.length = 0
    if (state === 'unchanged') {
      await h.walker.replace()
      expect(h.writes).toEqual([])
      expect(h.prove).not.toHaveBeenCalled()
      await expect(h.walker.walk()).resolves.toBe(true)
      expect(h.fetch.mock.calls[1]?.[0]).toMatchObject({ node: h.node(0) })
      expect(h.apply).toHaveBeenCalledTimes(2)
      expect(h.appliedPositions).toEqual(['10'])
    } else {
      await h.walker.replace()
      await h.walker.walk()
      const at = state === 'landed' ? 1 : 2
      expect(h.fetch.mock.calls[1]?.[0]).toMatchObject({ node: h.node(at) })
      expect(h.slot().proved?.nodeID).toBe(h.node(at))
      expect(await h.outbox.getCommitCursor()).toEqual(h.cursor(at, null))
      if (state === 'landed')
        expect(h.trace.slice(0, 9)).toEqual([
          'prove',
          'save',
          'cursor',
          'replace',
          'cursor',
          'replace',
          'prepare',
          'afterAdvance',
          `fetch:${h.node(1)}`,
        ])
    }
  },
)

test.each(['empty preparation', 'refused fetch'] as const)(
  'an unvalidated guard refuses inspection: %s',
  async (variant) => {
    const h = fixture()
    h.page({ at: 0, messages: [h.message({ at: 0, position: '10' })] })
    const acknowledge = vi.spyOn(h.bindings, 'acknowledge')
    const info = vi.spyOn(h.chain, 'info')
    if (variant === 'empty preparation') vi.mocked(h.bindings.prepare).mockResolvedValue('empty')
    else h.fetch.mockRejectedValue(new Error('Guard refused'))
    await expect(h.walker.walk()).rejects.toThrow()
    expect(acknowledge).not.toHaveBeenCalled()
    expect(info).not.toHaveBeenCalled()
    expect(h.apply).not.toHaveBeenCalled()
    expect(h.writes).toEqual([])
  },
)

const incomingWindows = [
  'proof save',
  'proof key verification',
  'parent save before',
  'parent save after',
  'child position',
  'child epoch',
  'cursor load',
  'child save before',
  'child save after',
  'child readback',
] as const

const localWindows = [
  ...incomingWindows.filter((window) => !window.startsWith('parent save')),
  'installed status',
] as const

type CrashWindow = (typeof incomingWindows)[number] | 'installed status'

function interruptAdvance(h: ReturnType<typeof fixture>, window: CrashWindow) {
  let interrupted = false
  const interrupt = (at: CrashWindow) => {
    if (!interrupted && window === at) {
      interrupted = true
      throw new Error(`crash: ${window}`)
    }
  }
  const save = h.save.getMockImplementation()
  if (save == null) throw new Error('Missing proof save')
  h.save.mockImplementation(async (value) => {
    await save(value)
    interrupt('proof save')
  })
  const key = h.crypto.hubEpochKey.bind(h.crypto)
  vi.spyOn(h.crypto, 'hubEpochKey').mockImplementation(async () => {
    if (h.slot().proved?.epoch === 1) interrupt('proof key verification')
    return await key()
  })
  const put = vi.mocked(h.outbox.putCommitCursor).getMockImplementation()
  if (put == null) throw new Error('Missing cursor write')
  vi.spyOn(h.outbox, 'putCommitCursor').mockImplementation(async (cursor) => {
    const parent = cursor?.epoch === 0
    interrupt(parent ? 'parent save before' : 'child save before')
    await put(cursor)
    interrupt(parent ? 'parent save after' : 'child save after')
  })
  const info = vi.mocked(h.chain.info).getMockImplementation()
  if (info == null) throw new Error('Missing status lookup')
  vi.mocked(h.chain.info).mockImplementation(async (query) => {
    if (h.slot().proved?.epoch === 1) interrupt('installed status')
    return await info(query)
  })
  const position = h.proofs.position.bind(h.proofs)
  vi.spyOn(h.proofs, 'position').mockImplementation(async () => {
    if (h.slot().proved?.epoch === 1) interrupt('child position')
    return await position()
  })
  const epoch = h.mls.readEpoch.bind(h.mls)
  vi.spyOn(h.mls, 'readEpoch').mockImplementation(async () => {
    if (h.slot().proved?.epoch === 1) interrupt('child epoch')
    return await epoch()
  })
  const get = vi.mocked(h.outbox.getCommitCursor).getMockImplementation()
  if (get == null) throw new Error('Missing cursor read')
  vi.spyOn(h.outbox, 'getCommitCursor').mockImplementation(async () => {
    const saved = await get()
    if (h.slot().proved?.epoch === 1)
      interrupt(saved?.epoch === 1 ? 'child readback' : 'cursor load')
    return saved
  })
}

test.each(incomingWindows)(
  'restart resumes the child independently after an incoming crash at %s',
  async (window) => {
    const h = fixture()
    await h.outbox.putCommitCursor(h.cursor(0))
    h.page({
      at: 0,
      messages: [h.message({ at: 0, position: '30' }), h.message({ at: 0, position: '40' })],
    })
    interruptAdvance(h, window)
    await expect(h.walker.walk()).rejects.toThrow(`crash: ${window}`)
    expect(h.slot().proved?.epoch).toBe(1)
    expect(h.mls.epoch()).toBe(1)
    await h.walker.drained()
    h.fetch.mockClear()
    const restarted = h.restart()
    await h.proofs.checkSaved()
    await h.proofs.proveInstalled()
    await restarted.walk()
    expect(h.fetch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ node: h.node(1) }))
    expect(h.fetch.mock.calls[0]?.[0].after).toBeUndefined()
    expect(await h.outbox.getCommitCursor()).toEqual(h.cursor(1, null))
    expect(h.appliedPositions).toEqual(['30'])
    expect(h.confirmations).toEqual(['30'])
    expect(h.apply).toHaveBeenCalledOnce()
    expect(h.writes.filter((cursor) => cursor?.stranded)).toEqual([])
    h.page({ at: 1, messages: [h.message({ at: 1, position: '20' })] })
    await restarted.walk()
    expect(h.appliedPositions).toEqual(['30', '20'])
    expect(h.apply.mock.calls.some(([message]) => message.sequenceID === '40')).toBe(false)
  },
)

test.each(localWindows)(
  'local adoption resumes the child after a landed rejection at %s',
  async (window) => {
    const h = fixture()
    const journal = createMemoryCommitJournal()
    const commit = h.mls.buildCommit()
    await journal.put({
      publishID: 'local',
      epoch: 0,
      expectedHead: null,
      acceptedAs: '90',
      commit,
      tokens: [],
      bodies: [],
      kind: 'ledger',
      journal: commit,
    })
    await h.outbox.putCommitCursor(h.cursor(0))
    const lane = createAnchoredCommitLane({
      identity: h.identity,
      localDID: 'did:key:receiver',
      hub: h.hub,
      mls: h.mls,
      journal,
      obligations: createAdoptionStore().port,
      proofs: h.proofs,
      checkInLane: async () => ({ state: 'ready', pending: 0 }),
      installedStatus: async () => {
        const info = await h.chain.info({ chainID: h.identity.chainID, nodes: [h.node(1)] })
        const status = info.nodes?.[0]
        if (status == null) throw new Error('Missing child status')
        return status
      },
      prepareAfterAdvance: () => h.walker.replace(),
      signal: h.controller.signal,
    })
    const adopt = vi.spyOn(h.mls, 'adopt')
    h.mls.adopt(commit)
    h.crypto.setEpoch(h.mls.epoch())
    interruptAdvance(h, window)
    await expect(lane.adopted()).rejects.toThrow(`crash: ${window}`)
    expect(h.mls.epoch()).toBe(1)
    expect(h.slot().proved?.epoch).toBe(1)
    expect((await journal.get())?.acceptedAs).toBe('90')
    expect(h.fetch).not.toHaveBeenCalled()
    const restarted = h.restart()
    await h.proofs.proveInstalled()
    await restarted.replace()
    await journal.clear({ publishID: 'local', outcome: 'installed' })
    await restarted.walk()
    expect(h.fetch).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ node: h.node(1) }))
    expect(h.fetch.mock.calls[0]?.[0].after).toBeUndefined()
    expect(await h.outbox.getCommitCursor()).toEqual(h.cursor(1, null))
    expect(adopt).toHaveBeenCalledExactlyOnceWith(commit)
    expect(h.mls.epoch()).toBe(1)
    expect(h.apply).not.toHaveBeenCalled()
    expect(h.writes.filter((cursor) => cursor?.stranded)).toEqual([])
  },
)

test.each(['unlanded', 'landed rejected', 'stale readback', 'failed readback'] as const)(
  'child selection remains gated after %s persistence',
  async (variant) => {
    const h = fixture(1)
    const previous = h.cursor(0)
    await h.outbox.putCommitCursor(previous)
    const put = vi.mocked(h.outbox.putCommitCursor).getMockImplementation()
    if (put == null) throw new Error('Missing cursor write')
    if (variant === 'unlanded') vi.spyOn(h.outbox, 'putCommitCursor').mockResolvedValue()
    if (variant === 'landed rejected')
      vi.spyOn(h.outbox, 'putCommitCursor').mockImplementation(async (cursor) => {
        await put(cursor)
        throw new Error('write acknowledgement lost')
      })
    if (variant === 'stale readback')
      vi.spyOn(h.outbox, 'getCommitCursor').mockResolvedValue(previous)
    if (variant === 'failed readback')
      vi.spyOn(h.outbox, 'getCommitCursor')
        .mockResolvedValueOnce(previous)
        .mockRejectedValue(new Error('readback failed'))
    await expect(h.walker.walk()).rejects.toThrow()
    expect(h.fetch).not.toHaveBeenCalled()
    expect(h.apply).not.toHaveBeenCalled()
    if (variant === 'landed rejected') {
      await expect(h.walker.walk()).resolves.toBe(false)
      expect(h.fetch.mock.calls[0]?.[0].after).toBeUndefined()
    }
  },
)

test.each(['gap', 'refusal'] as const)(
  'genuine %s strands survive installed-node replacement and restart',
  async (variant) => {
    const h = fixture()
    const apply = h.apply.getMockImplementation()
    if (apply == null) throw new Error('Missing apply implementation')
    const candidate = h.message({ at: 0, position: '10' })
    h.page({ at: 0, messages: [candidate], metadata: { gap: variant === 'gap' } })
    if (variant === 'refusal')
      h.apply.mockResolvedValueOnce({
        advanced: false,
        epochBefore: 0,
        epochAfter: 0,
        refusal: 'transition',
      })
    await h.walker.walk()
    const stranded = { ...h.cursor(0, null), stranded: true }
    expect(await h.outbox.getCommitCursor()).toEqual(stranded)
    await apply(candidate)
    await h.proofs.proveInstalled()
    h.writes.length = 0
    h.fetch.mockClear()
    await h.walker.replace()
    await h.walker.walk()
    const restarted = h.restart()
    await restarted.walk()
    expect(h.fetch).not.toHaveBeenCalled()
    expect(h.writes).toEqual([])
    expect(await h.outbox.getCommitCursor()).toEqual(stranded)
  },
)

test('an undecided undecodable commit neither strands nor moves the cursor past it', async () => {
  const h = fixture()
  const failure = new Error('undecodable')
  h.malformed.set('10', failure)
  h.status({ at: 3, state: 'dead' })
  h.page({
    at: 0,
    messages: [
      h.message({ at: 0, position: '10', childKey: h.key(4).publicKey }),
      h.message({ at: 0, position: '20', childKey: h.key(3).publicKey }),
    ],
  })
  expect(await h.walker.walk()).toBe(false)
  expect(await h.walker.walk()).toBe(false)
  expect(h.apply).not.toHaveBeenCalled()
  expect(h.walker.isStranded()).toBe(false)
  expect(h.writes).toEqual([])
  expect(h.onError.mock.calls).toEqual([[failure]])
  expect(h.onStranded).not.toHaveBeenCalled()
  expect(h.onWalked).toHaveBeenLastCalledWith({ unsettled: true })
  h.status({ at: 0, state: 'superseded', adoptedChild: h.node(4) })
  expect(await h.walker.walk()).toBe(false)
  expect(h.walker.isStranded()).toBe(true)
  expect(await h.outbox.getCommitCursor()).toEqual({ ...h.cursor(0, null), stranded: true })
  expect(h.onWalked).toHaveBeenLastCalledWith({ unsettled: false })
  await h.walker.walk()
  expect(h.onStranded).toHaveBeenCalledOnce()
})

test('an undecided undecodable commit does not hide a later sibling', async () => {
  const h = fixture()
  h.malformed.set('10', new Error('undecodable'))
  h.page({
    at: 0,
    messages: [
      h.message({ at: 0, position: '10', childKey: h.key(4).publicKey }),
      h.message({ at: 0, position: '20' }),
    ],
  })
  expect(await h.walker.walk()).toBe(true)
  expect(h.appliedPositions).toEqual(['20'])
  expect(h.writes.filter((cursor) => cursor?.stranded)).toEqual([])
  expect(h.onWalked).toHaveBeenLastCalledWith({ unsettled: false })
})

test('a failed status lookup leaves the walk unsettled', async () => {
  const h = fixture()
  h.page({ at: 0, messages: [h.message({ at: 0, position: '10' })] })
  vi.spyOn(h.chain, 'info').mockRejectedValueOnce(new Error('lookup failed'))
  expect(await h.walker.walk()).toBe(false)
  expect(h.onWalked).toHaveBeenLastCalledWith({ unsettled: true })
  expect(await h.walker.walk()).toBe(true)
  expect(h.onWalked).toHaveBeenLastCalledWith({ unsettled: false })
})

test('a restart on a stranded cursor announces the strand again', async () => {
  const h = fixture()
  await h.outbox.putCommitCursor({ ...h.cursor(0, null), stranded: true })
  await h.walker.walk()
  await h.walker.walk()
  expect(h.onStranded).toHaveBeenCalledOnce()
})

test('a strand after an undecided commit settles the walk', async () => {
  const h = fixture()
  h.malformed.set('10', new Error('undecodable'))
  h.page({
    at: 0,
    messages: [
      h.message({ at: 0, position: '10', childKey: h.key(4).publicKey }),
      h.message({ at: 0, position: '20' }),
    ],
  })
  h.apply.mockResolvedValueOnce({
    advanced: false,
    epochBefore: 0,
    epochAfter: 0,
    refusal: 'policy',
  })
  for (let walk = 0; walk < 2; walk++) {
    await h.walker.walk()
    expect(h.walker.isStranded()).toBe(true)
    expect(h.onWalked).toHaveBeenLastCalledWith({ unsettled: false })
  }
})

test('an undecodable commit that lost to its sibling is skipped', async () => {
  const h = fixture()
  h.malformed.set('10', new Error('undecodable'))
  h.status({ at: 0, state: 'superseded', adoptedChild: h.node(1) })
  h.page({
    at: 0,
    messages: [
      h.message({ at: 0, position: '10', childKey: h.key(4).publicKey }),
      h.message({ at: 0, position: '20' }),
    ],
  })
  expect(await h.walker.walk()).toBe(true)
  expect(h.appliedPositions).toEqual(['20'])
  expect(h.walker.isStranded()).toBe(false)
  expect(h.onError).not.toHaveBeenCalled()
})
