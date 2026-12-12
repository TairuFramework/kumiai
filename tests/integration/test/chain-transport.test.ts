import { Client } from '@enkaku/client'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { type OwnIdentity, randomIdentity } from '@kokuin/token'
import {
  deriveBoundTopicID,
  deriveChainID,
  deriveNodeID,
  encodeSignedHubStatement,
  type HubKeyPair,
  type HubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
} from '@kumiai/hub-chain'
import { createHubLike, HubClient, type ReconnectingDeviceHub } from '@kumiai/hub-client'
import {
  HeadMismatchError,
  type HubProtocol,
  InvalidStatementError,
  type StoredMessage,
  SupersededError,
} from '@kumiai/hub-protocol'
import { createHub, createMemoryStore } from '@kumiai/hub-server'
import type { HubPublishTransition, LogHub } from '@kumiai/hub-tunnel'
import {
  commitLedgerEntries,
  ledgerEntryDigest,
  ROLE_ENTRY_TYPE,
  removeMember,
  signLedgerEntry,
} from '@kumiai/mls'
import {
  createGroupCrypto,
  createGroupMLS,
  createLedgerEntrySlot,
  readHubEpochKey,
  signHubProofForHandle,
  simpleHandleAccess,
  withRotationSigner,
} from '@kumiai/mls-rpc'
import { createRealGroupFactory, type RealMember } from '@kumiai/mls-rpc-testing'
import {
  commitTopic,
  createGroupPeer,
  type GroupMLS,
  type GroupMLSProcessCommitParams,
  type HubEpochKey,
  type JournalEntry,
} from '@kumiai/rpc'
import { createMemoryRecoveryJournal } from '@kumiai/rpc-testing'
import { fromUTF, toB64, toB64U } from '@sozai/codec'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test } from 'vitest'

import {
  chat,
  createMemoryAnchorStore,
  createMemoryAppCursorStore,
  createMemoryAppOutbox,
  createMemoryCommitJournal,
  encodeJournal,
  type MemoryCommitJournal,
  type Protocols,
} from './app-lane-e2e.js'

const NOW = 1_800_000_000
const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

type WireTransport = DirectTransports<
  AnyServerMessageOf<HubProtocol>,
  AnyClientMessageOf<HubProtocol>
>

function key(seed: number): HubKeyPair {
  return hubKeyPairFromSeed(new Uint8Array(32).fill(seed))
}

function signed(statement: HubStatement, signer: HubKeyPair): Uint8Array {
  return encodeSignedHubStatement(signHubStatement({ statement, secretKey: signer.secretKey }))
}

function wireFixture() {
  let now = NOW
  const identity = randomIdentity()
  const first: WireTransport = new DirectTransports()
  const transports = [first]
  const hub = createHub({
    identity,
    store: createMemoryStore(),
    transport: first.server,
    purge: false,
    now: () => now,
  })
  let firstUsed = false
  cleanup.push(async () => {
    await hub.server.dispose()
    await Promise.all(transports.map((transport) => transport.dispose()))
  })
  const connect = (memberIdentity: OwnIdentity) => {
    let current = first
    const clients: Array<Client<HubProtocol>> = []
    const newClient = () => {
      if (firstUsed) {
        current = new DirectTransports()
        transports.push(current)
        hub.server.handle(current.server)
      }
      firstUsed = true
      const client = new Client<HubProtocol>({
        identity: memberIdentity,
        serverID: identity.id,
        transport: current.client,
      })
      clients.push(client)
      return client
    }
    const raw = new HubClient({ client: newClient() })
    const adapter = createHubLike({
      localDID: memberIdentity.id,
      runtime: createRuntime(),
      createClient: newClient,
      backoffBaseMs: 1,
      backoffMaxMs: 1,
      backoffJitter: 0,
      pacer: { acquire: async () => {} },
    })
    cleanup.push(async () => {
      await adapter.dispose()
      await Promise.all(clients.map((client) => client.dispose()))
    })
    return { raw, adapter, disconnect: () => current.dispose() }
  }
  return {
    identity,
    connect,
    now: () => now,
    advance: () => {
      now += 301
    },
  }
}

type Connection = {
  raw: HubClient
  adapter: ReconnectingDeviceHub
  disconnect: () => Promise<void>
}

type Wire = {
  identity: OwnIdentity
  connect: (identity: OwnIdentity) => Connection
  now: () => number
  advance: () => void
}

type Setup = {
  wire: Wire
  alice: RealMember
  bob: RealMember
  carol: RealMember
  a: Connection
  b: Connection
  c: Connection
  chainID: Uint8Array
  root: HubEpochKey
  rootNode: Uint8Array
  controller: HubKeyPair
  topicID: string
  memberTopic: string
  proof: (member: RealMember) => Promise<string>
}

async function setup({ promoteBob = false, proveBob = true } = {}): Promise<Setup> {
  const genesisKey = key(1)
  const controller = key(2)
  const real = await createRealGroupFactory(createLedgerEntrySlot, {
    hub: { genesisKey: genesisKey.publicKey, initialControllerKey: controller.publicKey },
  })(2, 'chain-transport')
  const alice = real.committer
  const bob = real.members[0]
  const carol = real.members[1]
  if (bob == null || carol == null) throw new Error('Missing members')
  if (promoteBob) {
    const token = await signLedgerEntry({
      identity: alice.identity,
      entry: {
        type: ROLE_ENTRY_TYPE,
        groupID: alice.handle.groupID,
        subject: bob.identity.id,
        value: 'admin',
      },
    })
    real.bodies.set(ledgerEntryDigest(token), token)
    const promoted = await commitLedgerEntries({ group: alice.handle, tokens: [token] })
    alice.handle = promoted.newGroup
    for (const member of [bob, carol])
      await member.handle.processMessage({
        message: promoted.commitMessage,
        resolveCarriedTokens: async () => promoted.carriedTokens,
      })
  }
  const wire = wireFixture()
  const a = wire.connect(alice.identity)
  const b = wire.connect(bob.identity)
  const c = wire.connect(carol.identity)
  const chainID = deriveChainID(genesisKey.publicKey)
  const root = await readHubEpochKey(alice.handle)
  const rootNode = deriveNodeID({ chainID, publicKey: root.publicKey })
  const commitTag = toB64U(key(3).publicKey)
  const memberTag = toB64U(key(4).publicKey)
  const topicID = deriveBoundTopicID({ chainID, tag: commitTag })
  const memberTopic = deriveBoundTopicID({ chainID, tag: memberTag })
  const genesis = signed(
    {
      kind: 'genesis',
      chainID,
      rootEpoch: root.epoch,
      rootKey: root.publicKey,
      rendezvousKey: key(5).publicKey,
      initialControllerKey: controller.publicKey,
      commitTag,
      rendezvousTag: toB64U(key(6).publicKey),
    },
    genesisKey,
  )
  await a.raw.registerChain({ genesisKey: toB64(genesisKey.publicKey), genesis: toB64(genesis) })
  const proof = async (member: RealMember) => {
    const result = await signHubProofForHandle({
      handle: member.handle,
      audience: wire.identity.id,
      requesterDID: member.identity.id,
      chainID,
      issuedAt: wire.now(),
    })
    return toB64(encodeSignedHubStatement(result.signed))
  }
  for (const [connection, member] of [
    [a, alice],
    [b, bob],
    [c, carol],
  ] as const) {
    if (member === bob && !proveBob) continue
    await connection.raw.proveChain({ proof: await proof(member) })
  }
  await a.raw.bindChain({ chainID: toB64U(chainID), tags: [memberTag] })
  return {
    wire,
    alice,
    bob,
    carol,
    a,
    b,
    c,
    chainID,
    root,
    rootNode,
    controller,
    topicID,
    memberTopic,
    proof,
  }
}

type RemovalParams = {
  s: Setup
  member?: RealMember
  victim?: RealMember
  handover?: boolean
  publishID?: string
  expectedHead?: string | null
}

async function removal({
  s,
  member = s.alice,
  victim = s.carol,
  handover = false,
  publishID = 'remove-carol',
  expectedHead = null,
}: RemovalParams) {
  const parent = member.handle
  const leafIndex = parent.findMemberLeafIndex(victim.identity.id)
  if (leafIndex == null) throw new Error('Missing removal leaf')
  const nextController = key(7)
  const hubHandover = handover
    ? signHubStatement({
        statement: {
          kind: 'controllerHandover',
          chainID: s.chainID,
          epoch: s.root.epoch,
          controllerKey: nextController.publicKey,
          index: 1,
        },
        secretKey: s.controller.secretKey,
      })
    : undefined
  const result = await removeMember({ group: parent, leafIndex, hubHandover })
  const pending = withRotationSigner({
    parent,
    child: result.newGroup,
    pending: {
      commit: result.commitMessage,
      tokens: result.carriedTokens,
      bodies: [],
      kind: 'remove' as const,
      onDiscarded: () => {},
      journal: encodeJournal(result.newGroup),
      onAccepted: async () => {
        member.handle = result.newGroup
      },
    },
  })
  if (pending.signRotation == null) throw new Error('Missing signer')
  const rotation = await pending.signRotation({
    chainID: s.chainID,
    committerDID: member.identity.id,
    commitTopic: s.topicID,
    expectedHead,
    publishID,
  })
  const transition: HubPublishTransition = {
    rotation: encodeSignedHubStatement(rotation.signed),
    handover: rotation.handover == null ? null : encodeSignedHubStatement(rotation.handover),
    delegation: null,
  }
  return { pending, rotation, transition, nextController, child: result.newGroup }
}

function port(member: RealMember) {
  return createGroupMLS({
    access: simpleHandleAccess({
      handle: () => member.handle,
      adopt: (next) => {
        member.handle = next
      },
    }),
    identity: member.identity,
    entrySlot: member.slot,
  })
}

type PeerFixtureParams = {
  s: Setup
  member: RealMember
  connection: Connection
  journal?: MemoryCommitJournal
  adoptJournalled?: (blob: Uint8Array) => Promise<void>
}

async function peerFixture({
  s,
  member,
  connection,
  journal = createMemoryCommitJournal(),
  adoptJournalled = async () => {},
}: PeerFixtureParams) {
  const access = simpleHandleAccess({
    handle: () => member.handle,
    adopt: (next) => {
      member.handle = next
    },
  })
  const crypto = createGroupCrypto({ access })
  const realMLS = port(member)
  const localTopic = commitTopic(await realMLS.exportRecoverySecret())
  const outbound = (topicID: string) => (topicID === localTopic ? s.topicID : topicID)
  const inbound = (message: StoredMessage): StoredMessage => {
    return message.topicID === s.topicID ? { ...message, topicID: localTopic } : message
  }
  const live: Array<StoredMessage> = []
  const fetched: Array<StoredMessage> = []
  const published: Array<{ sequenceID: string }> = []
  const errors: Array<unknown> = []
  const processed: Array<GroupMLSProcessCommitParams> = []
  const adapter = connection.adapter
  const hub: LogHub = {
    events: adapter.events,
    chain: adapter.chain,
    subscribe: (params) => adapter.subscribe({ ...params, topicID: outbound(params.topicID) }),
    unsubscribe: (params) => {
      return adapter.unsubscribe?.({ ...params, topicID: outbound(params.topicID) })
    },
    publish: async (params) => {
      try {
        const result = await adapter.publish({ ...params, topicID: outbound(params.topicID) })
        published.push(result)
        return result
      } catch (error) {
        errors.push(error)
        throw error
      }
    },
    fetchTopic: async (params) => {
      const result = await adapter.fetchTopic({
        ...params,
        topicID: outbound(params.topicID),
        ...(params.topicID === localTopic ? { bound: true } : {}),
      })
      fetched.push(...result.messages.filter((message) => message.topicID === s.topicID))
      return { ...result, messages: result.messages.map(inbound) }
    },
    receive: (params) => {
      const subscription = adapter.receive(params)
      return {
        return: subscription.return?.bind(subscription),
        ack: subscription.ack?.bind(subscription),
        async *[Symbol.asyncIterator]() {
          for await (const message of subscription) {
            if (message.topicID === s.topicID) live.push(message)
            yield inbound(message)
          }
        },
      }
    },
  }
  const mls: GroupMLS = {
    ...realMLS,
    processCommit: async (params) => {
      processed.push(params)
      return realMLS.processCommit({
        ...params,
        ...(params.transition == null
          ? {}
          : { transition: { ...params.transition, topicID: outbound(params.transition.topicID) } }),
      })
    },
  }
  const peer = createGroupPeer<Protocols>({
    hub,
    crypto,
    mls,
    localDID: member.identity.id,
    recoveryJournal: createMemoryRecoveryJournal(),
    journal,
    appOutbox: createMemoryAppOutbox(),
    appOutboxLimit: 128,
    anchorStore: createMemoryAnchorStore(),
    appCursorStore: createMemoryAppCursorStore(),
    protocols: { chat },
    handlers: {
      chat: { 'chat/changed': () => {}, 'chat/posted': () => {}, 'chat/double': () => ({}) },
    },
    adoptJournalled,
  })
  cleanup.push(() => peer.dispose())
  return { peer, journal, mls, crypto, localTopic, live, fetched, published, errors, processed }
}

type EntryForParams = {
  pending: { commit: Uint8Array; tokens: Array<string>; journal: Uint8Array }
  transition: HubPublishTransition
  epoch: number
}

function entryFor({ pending, transition, epoch }: EntryForParams): JournalEntry {
  return {
    publishID: 'remove-carol',
    expectedHead: null,
    epoch,
    commit: pending.commit,
    tokens: pending.tokens,
    bodies: [],
    kind: 'remove',
    journal: pending.journal,
    transition,
  }
}

const interruptedAdoption = new Error('Simulated crash before local adoption')

async function crashBeforeAdoption(): Promise<void> {
  throw interruptedAdoption
}

test('regression guard: a bound commit published through one peer mux is received through another with verified metadata', async () => {
  const s = await setup()
  const receiver = await peerFixture({ s, member: s.bob, connection: s.b })
  await receiver.peer.resync()
  const epoch = Number(s.bob.handle.epoch)
  const { pending, rotation, transition, nextController } = await removal({ s, handover: true })
  const journal = createMemoryCommitJournal()
  await journal.put(entryFor({ pending, transition, epoch }))
  const committer = await peerFixture({
    s,
    member: s.alice,
    connection: s.a,
    journal,
    adoptJournalled: crashBeforeAdoption,
  })
  await expect(committer.peer.replay()).rejects.toBe(interruptedAdoption)
  const sequenceID = journal.slot()?.acceptedAs
  expect(sequenceID).toEqual(expect.any(String))
  await expect.poll(() => Number(s.bob.handle.epoch)).toBe(epoch + 1)
  expect(receiver.processed).toHaveLength(1)
  expect(receiver.processed[0]).toMatchObject({
    commit: pending.commit,
    transition: { ...transition, topicID: receiver.localTopic },
    context: { senderDID: s.alice.identity.id },
  })
  await receiver.peer.resync()
  const fetched = await s.b.adapter.fetchTopic({
    subscriberDID: s.bob.identity.id,
    topicID: s.topicID,
    bound: true,
  })
  expect(fetched.messages).toHaveLength(1)
  expect(receiver.live).toHaveLength(1)
  expect(receiver.fetched.length).toBeGreaterThan(0)
  for (const message of [receiver.live[0], fetched.messages[0], receiver.fetched[0]]) {
    expect(message).toMatchObject({
      sequenceID,
      topicID: s.topicID,
      senderDID: s.alice.identity.id,
      transition,
    })
  }
  await s.b.raw.proveChain({ proof: await s.proof(s.bob) })
  const info = await s.b.raw.chainInfo({
    chainID: toB64U(s.chainID),
    nodes: [toB64U(rotation.parent), toB64U(rotation.child)],
  })
  const controller = await receiver.mls.hubController()
  expect(controller?.index).toBe(1)
  expect(controller?.key).toEqual(nextController.publicKey)
  expect(info.controllerIndex).toBe(controller?.index)
  expect(info.nodes).toEqual([
    {
      nodeID: toB64U(rotation.parent),
      state: 'superseded',
      adoptedChild: toB64U(rotation.child),
      head: sequenceID,
    },
    { nodeID: toB64U(rotation.child), state: 'live', adoptedChild: null, head: sequenceID },
  ])
})

test('regression guard: a joiner proves and subscribes over the wire and keeps receiving after a reconnect past 300 s', async () => {
  const s = await setup({ proveBob: false })
  const fresh = s.wire.connect(s.bob.identity)
  const issued: Array<number> = []
  const oldProof = await s.proof(s.bob)
  let useStaleProof = false
  const proof = async () => {
    issued.push(s.wire.now())
    return useStaleProof ? oldProof : s.proof(s.bob)
  }
  await expect(
    fresh.adapter.subscribe({ subscriberDID: s.bob.identity.id, topicID: s.memberTopic }),
  ).rejects.toMatchObject({ code: 'HUB_PROOF_REQUIRED' })
  const received = new Map<string, StoredMessage>()
  const subscription = fresh.adapter.receive({
    subscriberDID: s.bob.identity.id,
    topicID: s.memberTopic,
  })
  const reading = (async () => {
    for await (const message of subscription) {
      received.set(message.sequenceID, message)
      await subscription.ack?.(message.sequenceID)
    }
  })()
  cleanup.push(async () => {
    subscription.return?.()
    await reading
  })
  await fresh.adapter.subscribe({ subscriberDID: s.bob.identity.id, topicID: s.memberTopic, proof })
  await s.a.adapter.publish({
    senderDID: s.alice.identity.id,
    topicID: s.memberTopic,
    payload: fromUTF('before'),
  })
  await expect.poll(() => received.size).toBe(1)
  s.wire.advance()
  await expect(fresh.raw.proveChain({ proof: oldProof })).rejects.toMatchObject({
    code: 'HUB_INVALID_STATEMENT',
  })
  let connections = 0
  const failures: Array<unknown> = []
  fresh.adapter.events?.on('status', (event) => {
    if (event.type === 'connected') connections++
    if (event.type === 'subscriptionFailed') failures.push(event.error)
  })
  await fresh.disconnect()
  await expect.poll(() => connections).toBe(1)
  expect(issued).toEqual([NOW, NOW + 301])
  await s.a.adapter.publish({
    senderDID: s.alice.identity.id,
    topicID: s.memberTopic,
    payload: fromUTF('after'),
  })
  await expect.poll(() => received.size).toBe(2)
  expect([...received.values()].map((message) => message.payload)).toEqual([
    fromUTF('before'),
    fromUTF('after'),
  ])
  expect(failures).toEqual([])
  useStaleProof = true
  await fresh.disconnect()
  await expect.poll(() => failures[0]).toMatchObject({ code: 'HUB_INVALID_STATEMENT' })
  expect(issued.slice(0, 3)).toEqual([NOW, NOW + 301, NOW + 301])
})

async function seedAccepted(s: Setup) {
  const { pending, rotation, transition } = await removal({ s })
  const journal = createMemoryCommitJournal()
  const entry = entryFor({ pending, transition, epoch: Number(s.alice.handle.epoch) })
  await journal.put(entry)
  const committer = await peerFixture({
    s,
    member: s.alice,
    connection: s.a,
    journal,
    adoptJournalled: crashBeforeAdoption,
  })
  await expect(committer.peer.replay()).rejects.toBe(interruptedAdoption)
  const sequenceID = journal.slot()?.acceptedAs
  if (sequenceID == null) throw new Error('Publish was not accepted')
  await committer.peer.dispose()
  await journal.put(entry)
  expect(journal.slot()?.acceptedAs).toBeUndefined()
  return { pending, rotation, transition, journal, entry, sequenceID }
}

test('regression guard: accepted replay after witness adoption keeps the original sequence and marks the persistent journal accepted', async () => {
  const s = await setup()
  const seeded = await seedAccepted(s)
  const witness = port(s.bob)
  expect(
    await witness.processCommit({
      commit: seeded.pending.commit,
      context: {
        senderDID: s.alice.identity.id,
        resolveCarriedTokens: async () => seeded.pending.tokens,
      },
      transition: { ...seeded.transition, topicID: s.topicID },
    }),
  ).toMatchObject({ advanced: true })
  await s.b.raw.proveChain({ proof: await s.proof(s.bob) })
  const before = await s.b.raw.chainInfo({
    chainID: toB64U(s.chainID),
    nodes: [toB64U(seeded.rotation.parent), toB64U(seeded.rotation.child)],
  })
  expect(before?.nodes?.[0]?.state).toBe('superseded')
  const restart = await peerFixture({
    s,
    member: s.alice,
    connection: s.wire.connect(s.alice.identity),
    journal: seeded.journal,
    adoptJournalled: crashBeforeAdoption,
  })
  await expect(restart.peer.replay()).rejects.toBe(interruptedAdoption)
  expect(restart.published.length).toBeGreaterThan(0)
  expect(restart.published.every((result) => result.sequenceID === seeded.sequenceID)).toBe(true)
  expect(seeded.journal.slot()).toMatchObject({ ...seeded.entry, acceptedAs: seeded.sequenceID })
  expect(
    await s.b.raw.chainInfo({
      chainID: toB64U(s.chainID),
      nodes: [toB64U(seeded.rotation.parent), toB64U(seeded.rotation.child)],
    }),
  ).toEqual(before)
  await s.b.adapter.subscribe({ subscriberDID: s.bob.identity.id, topicID: s.topicID })
  const fetched = await s.b.adapter.fetchTopic({
    subscriberDID: s.bob.identity.id,
    topicID: s.topicID,
    bound: true,
  })
  expect(fetched.messages.map((message) => message.sequenceID)).toEqual([seeded.sequenceID])
})

for (const mismatch of ['rotation', 'sender'] as const) {
  test(`regression guard: accepted replay rejects a changed ${mismatch}`, async () => {
    const s = await setup()
    const seeded = await seedAccepted(s)
    const member = mismatch === 'sender' ? s.carol : s.alice
    const transition =
      mismatch === 'rotation'
        ? {
            ...seeded.transition,
            rotation: new Uint8Array([
              ...seeded.transition.rotation.slice(0, -1),
              (seeded.transition.rotation.at(-1) ?? 0) ^ 1,
            ]),
          }
        : seeded.transition
    await seeded.journal.put({ ...seeded.entry, transition })
    const restart = await peerFixture({
      s,
      member,
      connection: s.wire.connect(member.identity),
      journal: seeded.journal,
    })
    await expect(restart.peer.replay()).rejects.toBeInstanceOf(InvalidStatementError)
    expect(restart.errors.some((error) => error instanceof InvalidStatementError)).toBe(true)
    expect(seeded.journal.slot()).toMatchObject({ transition })
    expect(seeded.journal.slot()?.acceptedAs).toBeUndefined()
  })
}

for (const parentState of ['live', 'superseded', 'dead'] as const) {
  test(`regression guard: never accepted replay from a ${parentState} parent ${parentState === 'live' ? 'clears a head mismatch' : 'rejects as superseded'}`, async () => {
    const s = await setup({ promoteBob: true })
    const { pending, rotation, transition } = await removal({ s })
    const journal = createMemoryCommitJournal()
    const entry = entryFor({ pending, transition, epoch: Number(s.alice.handle.epoch) })
    let replayEntry = entry
    let expectedHead: string | null = null
    if (parentState === 'dead') {
      const first = await s.a.adapter.publish({
        senderDID: s.alice.identity.id,
        topicID: s.topicID,
        payload: pending.commit,
        retain: 'log',
        expectedHead: null,
        publishID: 'remove-carol',
        transition,
      })
      expectedHead = first.sequenceID
    }
    const competitor = await removal({
      s,
      member: s.bob,
      publishID: 'competing-commit',
      expectedHead,
    })
    const competing = await s.b.adapter.publish({
      senderDID: s.bob.identity.id,
      topicID: s.topicID,
      payload: competitor.pending.commit,
      retain: 'log',
      expectedHead,
      publishID: 'competing-commit',
      transition: competitor.transition,
    })
    if (parentState !== 'live') {
      const proof = await signHubProofForHandle({
        handle: competitor.child,
        audience: s.wire.identity.id,
        requesterDID: s.alice.identity.id,
        chainID: s.chainID,
        issuedAt: s.wire.now(),
      })
      await s.a.raw.proveChain({ proof: toB64(encodeSignedHubStatement(proof.signed)) })
    }
    if (parentState === 'dead') {
      await pending.onAccepted()
      const neverAccepted = await removal({
        s,
        victim: s.bob,
        publishID: 'never-accepted',
        expectedHead: competing.sequenceID,
      })
      replayEntry = {
        ...entryFor({
          pending: neverAccepted.pending,
          transition: neverAccepted.transition,
          epoch: Number(s.alice.handle.epoch),
        }),
        publishID: 'never-accepted',
        expectedHead: competing.sequenceID,
      }
    }
    const parentNode = parentState === 'dead' ? rotation.child : rotation.parent
    const info = await s.b.raw.chainInfo({
      chainID: toB64U(s.chainID),
      nodes: [toB64U(parentNode)],
    })
    expect(info?.nodes?.[0]?.state).toBe(parentState)
    await journal.put(replayEntry)
    const restart = await peerFixture({
      s,
      member: s.alice,
      connection: s.wire.connect(s.alice.identity),
      journal,
    })
    if (parentState === 'live') {
      await restart.peer.replay()
      expect(restart.errors.some((error) => error instanceof HeadMismatchError)).toBe(true)
      expect(journal.slot()).toBeNull()
    } else {
      await expect(restart.peer.replay()).rejects.toBeInstanceOf(SupersededError)
      expect(journal.slot()).toEqual(replayEntry)
    }
  })
}
