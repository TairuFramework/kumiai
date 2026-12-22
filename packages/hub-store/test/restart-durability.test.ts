import { createHash } from 'node:crypto'
import { Client } from '@enkaku/client'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import type { HozonDB } from '@hozon/db'
import { type OwnIdentity, randomIdentity } from '@kokuin/token'
import { hubKeyPairFromSeed } from '@kumiai/hub-chain'
import type { BoundRead, HubProtocol, HubStore } from '@kumiai/hub-protocol'
import { ControllerStaleError, InvalidStatementError } from '@kumiai/hub-protocol'
import { type CreateHubParams, createHub, type HubInstance } from '@kumiai/hub-server'
import { toB64U } from '@sozai/codec'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'

import { createHubStoreDefinition, getHubStore } from '../src/index.js'
import { chainFixture, DID, rotationFixture } from './chainFixtures.js'
import { backends, hubTables, icuBackend } from './databases.js'

const runners = backends()
const icu = icuBackend()
if (icu != null) runners.push(icu)

const RECEIVE_TIMEOUT_MS = 5000

type HubTransports = DirectTransports<
  AnyServerMessageOf<HubProtocol>,
  AnyClientMessageOf<HubProtocol>
>

type RunningHub = {
  hub: HubInstance
  store: HubStore
  db: HozonDB
  transports: Array<HubTransports>
}

describe.each(runners)('hub restart durability ($name)', (backend) => {
  let open: () => HozonDB
  const running: Array<RunningHub> = []

  beforeEach(async () => {
    open = await backend.createReopenable()
  })

  afterEach(async () => {
    for (const r of running.splice(0)) {
      await stopHub(r)
    }
    await backend.cleanup()
  })

  async function startHub(options: {
    identity: OwnIdentity
    onInvocation?: CreateHubParams['onInvocation']
    authorize?: CreateHubParams['authorize']
  }): Promise<RunningHub> {
    const db = open()
    db.register(createHubStoreDefinition())
    const store = await getHubStore(db)
    const initial: HubTransports = new DirectTransports()
    const hub = createHub({
      ...options,
      store,
      transport: initial.server,
      purge: false,
      limits: { cleanupTimeoutMs: 100 },
    })
    const r: RunningHub = { hub, store, db, transports: [initial] }
    running.push(r)
    return r
  }

  async function stopHub(r: RunningHub): Promise<void> {
    const index = running.indexOf(r)
    if (index !== -1) running.splice(index, 1)
    await r.hub.dispose()
    await Promise.all(r.transports.map((transports) => transports.dispose()))
    await r.db.close()
  }

  type ConnectParams = {
    r: RunningHub
    identity: OwnIdentity
    serverID: string
  }

  function connect({ r, identity, serverID }: ConnectParams): Client<HubProtocol> {
    const transports: HubTransports = new DirectTransports()
    r.transports.push(transports)
    r.hub.server.handle(transports.server)
    return new Client<HubProtocol>({ transport: transports.client, identity, serverID })
  }

  test('store identity lasts for exactly one log lifetime', async () => {
    const identity = randomIdentity()
    const member = randomIdentity()
    const first = await startHub({ identity })
    const before = connect({ r: first, identity: member, serverID: identity.id })
    const originalID = (await before.request('hub/v1/info', { param: {} })).storeID
    expect(originalID).toEqual(expect.stringMatching(/^[\x21-\x7e]+$/))
    expect(originalID).toBe(await first.store.storeID())
    await stopHub(first)
    const reopened = await startHub({ identity })
    const after = connect({ r: reopened, identity: member, serverID: identity.id })
    expect(await after.request('hub/v1/info', { param: {} })).toEqual({ storeID: originalID })
    expect(await reopened.store.storeID()).toBe(originalID)
  })

  test('restarted replacement closes old connections and queued requests', async () => {
    const identity = randomIdentity()
    const member = randomIdentity()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const first = await startHub({
      identity,
      authorize: () => true,
      onInvocation: async ({ procedure }) => {
        if (procedure !== 'hub/v1/publish') return
        entered.resolve()
        await release.promise
      },
    })
    const firstClient = connect({ r: first, identity: member, serverID: identity.id })
    const clients = [firstClient, connect({ r: first, identity: member, serverID: identity.id })]
    const originalID = await first.store.storeID()
    for (const client of clients) {
      expect(await client.request('hub/v1/info', { param: {} })).toEqual({ storeID: originalID })
    }
    const topicID = createHash('sha256').update('replacement-topic').digest('base64url')
    const held = firstClient.request('hub/v1/publish', {
      param: { topicID, payload: btoa('old queued work'), retain: 'log' },
      signal: AbortSignal.timeout(5000),
    })
    const rejected = expect(held).rejects.toThrow()
    try {
      await entered.promise
      await stopHub(first)
      open = await backend.createReopenable()
      const replacement = await startHub({ identity, authorize: () => true })
      const current = connect({ r: replacement, identity: member, serverID: identity.id })
      const info = await current.request('hub/v1/info', { param: {} })
      expect(info.storeID).not.toBe(originalID)
      expect(info.storeID).toBe(await replacement.store.storeID())
      release.resolve()
      await rejected
      for (const client of clients) {
        await expect(
          client.request('hub/v1/info', { param: {}, signal: AbortSignal.timeout(1000) }),
        ).rejects.toThrow()
        await expect(
          client.request('hub/v1/publish', {
            param: { topicID, payload: btoa('stale connection'), retain: 'log' },
            signal: AbortSignal.timeout(1000),
          }),
        ).rejects.toThrow()
      }
      await current.request('hub/v1/subscribe', { param: { topicID } })
      expect(await current.request('hub/v1/topic/fetch', { param: { topicID } })).toMatchObject({
        messages: [],
        head: null,
      })
    } finally {
      release.resolve()
      await rejected
    }
  })

  test('reopen preserves exact proofs held deliveries heads and loss maxima', async () => {
    const identity = randomIdentity()
    const first = await startHub({ identity })
    const { chain, root, topicIDs } = chainFixture()
    const chainID = chain.chainID
    const reader = { chainID, did: 'did:key:reader' }
    const writer = { chainID, did: DID }
    const topicID = topicIDs[2]
    const mailboxTopic = topicIDs[3]
    const store = first.store
    await store.registerChain({ chain, root })
    await store.recordProof({ ...writer, nodeID: root.nodeID })
    await store.bindTopics({ ...writer, topicIDs: [topicID, mailboxTopic] })
    await store.recordRendezvousProof(reader)
    await store.recordRendezvousProof(reader)
    await store.recordProof({ ...reader, nodeID: root.nodeID })
    for (const topic of [topicID, mailboxTopic, chain.commitTopicID]) {
      await store.subscribe({
        subscriberDID: reader.did,
        topicID: topic,
        chain: { chainID, kind: topic === chain.commitTopicID ? 'commit' : 'member' },
      })
    }
    const publish = (
      target: HubStore,
      { nodeID, mailbox = false }: { nodeID: string; mailbox?: boolean },
    ) =>
      target.publish({
        senderDID: DID,
        topicID: mailbox ? mailboxTopic : topicID,
        payload: new Uint8Array([42]),
        retain: mailbox ? 'mailbox' : 'log',
        chain: { chainID, kind: 'member', nodeID },
      })
    const rootFrame = await publish(store, { nodeID: root.nodeID })
    const rootMail = await publish(store, { nodeID: root.nodeID, mailbox: true })
    const rotation = rotationFixture({ chain, parent: root, delegationNonce: 'reopen-nonce' })
    const { sequenceID: acceptedPosition } = await store.publish(rotation)
    const child = { ...rotation.chain.child, acceptedSeq: acceptedPosition }
    await store.recordProof({ ...writer, nodeID: child.nodeID })
    const childFrame = await publish(store, { nodeID: child.nodeID })
    const { sequenceID: X } = await publish(store, { nodeID: child.nodeID, mailbox: true })
    const descendant = rotationFixture({ chain, parent: child, seed: 21 })
    const descendantResult = await store.publish(descendant)
    await store.recordProof({ ...writer, nodeID: descendant.chain.child.nodeID })
    const descendantMail = await publish(store, {
      nodeID: descendant.chain.child.nodeID,
      mailbox: true,
    })
    await store.recordProof({ ...reader, nodeID: descendant.chain.child.nodeID })
    await store.recordProof({ ...reader, nodeID: root.nodeID })
    await store.adoptByController({
      chainID,
      parentID: root.nodeID,
      childID: child.nodeID,
      controllerKey: chain.controllerKey,
      seq: 1,
    })
    await store.trim({ topicID, before: '999999999999' })
    await store.trim({ topicID: chain.commitTopicID, before: '999999999999' })
    const read = async (target: HubStore): Promise<BoundRead> => {
      const version = await target.getChainVersion({ chainID })
      const proof = await target.getProof(reader)
      if (version == null || proof == null) throw new Error('Missing authority')
      return { chainID, expect: { version, proof: { did: reader.did, revision: proof.revision } } }
    }
    const union = async (target: HubStore) =>
      target.fetchPending({
        recipientDID: reader.did,
        chainID,
        expect: (await read(target)).expect,
        limit: 50,
      })
    const metadata = async (target: HubStore) => {
      const descriptor = await read(target)
      return await Promise.all([
        target.fetchTopic({ subscriberDID: reader.did, topicID, read: descriptor }),
        target.fetchTopic({
          subscriberDID: reader.did,
          topicID: chain.commitTopicID,
          read: descriptor,
        }),
        target.fetchTopic({
          subscriberDID: reader.did,
          topicID: chain.commitTopicID,
          liveHead: { ...descriptor, node: child.nodeID },
        }),
      ])
    }
    const savedSummary = await store.getProof(reader)
    const beforeCloseUnion = await union(store)
    const beforeCloseMetadata = await metadata(store)
    expect(beforeCloseUnion.messages.map((frame) => frame.sequenceID)).toEqual([
      rootMail.sequenceID,
      descendantMail.sequenceID,
    ])
    expect(savedSummary).toMatchObject({ epochProven: true, rendezvous: true, revision: 3 })
    expect(beforeCloseMetadata).toMatchObject([
      { messages: [], head: rootFrame.sequenceID, oldest: null, gap: true },
      { messages: [], head: acceptedPosition, oldest: null, gap: true },
      { messages: [], head: descendantResult.sequenceID, oldest: null, gap: false },
    ])
    const tables = await hubTables(first.db)
    const savedLoss = await tables
      .selectFrom('hub_node_removals')
      .selectAll()
      .orderBy('topic_id')
      .orderBy('node_id')
      .execute()
    expect(savedLoss).toContainEqual({
      topic_id: topicID,
      node_id: child.nodeID,
      removed_through: childFrame.sequenceID,
    })
    await stopHub(first)
    const reopened = await startHub({ identity })
    const reopenedSummary = await reopened.store.getProof(reader)
    const reopenedUnion = await union(reopened.store)
    const reopenedMetadata = await metadata(reopened.store)
    expect([reopenedSummary, reopenedUnion, reopenedMetadata]).toEqual([
      savedSummary,
      beforeCloseUnion,
      beforeCloseMetadata,
    ])
    const reopenedTables = await hubTables(reopened.db)
    expect(
      await reopenedTables
        .selectFrom('hub_node_removals')
        .selectAll()
        .orderBy('topic_id')
        .orderBy('node_id')
        .execute(),
    ).toEqual(savedLoss)
    const heldBeforeProof = await union(reopened.store)
    expect(heldBeforeProof.messages).not.toContainEqual(expect.objectContaining({ sequenceID: X }))
    expect((await reopened.store.fetch({ recipientDID: reader.did })).messages).toContainEqual(
      expect.objectContaining({ sequenceID: X }),
    )
    await reopened.store.recordProof({ ...reader, nodeID: child.nodeID })
    const releasedAfterProof = await union(reopened.store)
    expect(releasedAfterProof.messages).toContainEqual(expect.objectContaining({ sequenceID: X }))
    expect((await metadata(reopened.store))[0]).toMatchObject({
      head: childFrame.sequenceID,
      gap: true,
    })
    const replayedRotation = await reopened.store.publish(rotation)
    expect(replayedRotation).toMatchObject({
      sequenceID: acceptedPosition,
      deduped: true,
      storedBytes: 0,
    })
    const spent = rotationFixture({
      chain,
      parent: child,
      seed: 22,
      delegationNonce: 'reopen-nonce',
      expectedHead: descendantResult.sequenceID,
    })
    await expect(reopened.store.publish(spent)).rejects.toThrow(InvalidStatementError)
  })

  test('chain state survives reopen', async () => {
    const identity = randomIdentity()
    const first = await startHub({ identity })
    const { chain, root, topicIDs } = chainFixture()
    await first.store.registerChain({ chain, root })
    const proof = { chainID: chain.chainID, did: DID }
    await first.store.recordRendezvousProof(proof)
    await first.store.recordProof({ ...proof, nodeID: root.nodeID })
    await first.store.bindTopics({ ...proof, topicIDs: [topicIDs[2]] })
    const nonce = toB64U(crypto.getRandomValues(new Uint8Array(32)))
    const child = rotationFixture({ chain, parent: root, delegationNonce: nonce })
    const a = await first.store.publish(child)
    expect(child.chain.child.delegation).toBeInstanceOf(Uint8Array)
    const childNode = { ...child.chain.child, acceptedSeq: a.sequenceID }
    const nextKey = hubKeyPairFromSeed(new Uint8Array(32).fill(50)).publicKey
    const descendant = rotationFixture({
      chain,
      parent: childNode,
      seed: 21,
      delegationNonce: toB64U(crypto.getRandomValues(new Uint8Array(32))),
      handoverKey: nextKey,
    })
    const b = await first.store.publish(descendant)
    const descendantNode = { ...descendant.chain.child, acceptedSeq: b.sequenceID }
    await first.store.recordProof({ ...proof, nodeID: descendantNode.nodeID })
    await first.store.adoptByController({
      chainID: chain.chainID,
      parentID: childNode.nodeID,
      childID: descendantNode.nodeID,
      controllerKey: chain.controllerKey,
      seq: 1,
    })
    await first.store.adoptByController({
      chainID: chain.chainID,
      parentID: root.nodeID,
      childID: childNode.nodeID,
      controllerKey: nextKey,
      seq: 2,
    })
    const witness = { chainID: chain.chainID, did: 'did:key:historical-witness' }
    await first.store.recordProof({ ...witness, nodeID: descendantNode.nodeID })
    await first.store.recordProof({ ...witness, nodeID: root.nodeID })
    const expectedChain = await first.store.getChain({ chainID: chain.chainID })
    if (expectedChain == null) throw new Error('Missing chain')
    expect(expectedChain).toMatchObject({
      chain: { controllerSeq: 2, controllerKey: nextKey, handoverCount: 1, version: 5 },
      controllerKey: nextKey,
      handovers: [descendant.chain.child.handover],
    })
    await stopHub(first)

    const reopened = await startHub({ identity })
    const store = reopened.store
    expect(await store.getChain({ chainID: chain.chainID })).toEqual(expectedChain)
    expect(await store.getNode({ chainID: chain.chainID, nodeID: root.nodeID })).toEqual({
      ...root,
      state: 'superseded',
      adoptedChild: childNode.nodeID,
    })
    expect(await store.getNode({ chainID: chain.chainID, nodeID: childNode.nodeID })).toEqual({
      ...childNode,
      state: 'superseded',
      adoptedChild: descendantNode.nodeID,
    })
    expect(await store.getNode({ chainID: chain.chainID, nodeID: descendantNode.nodeID })).toEqual(
      descendantNode,
    )
    expect(await store.getProof(proof)).toEqual({
      ...proof,
      epochProven: true,
      revision: 3,
      rendezvous: true,
    })
    expect(await store.getTopicBinding({ topicID: topicIDs[2] })).toEqual({
      chainID: chain.chainID,
      kind: 'member',
    })
    const spent = rotationFixture({
      chain,
      parent: descendantNode,
      seed: 22,
      delegationNonce: nonce,
    })
    await expect(store.publish(spent)).rejects.toThrow(InvalidStatementError)
    expect(
      await store.getNode({ chainID: chain.chainID, nodeID: spent.chain.child.nodeID }),
    ).toBeNull()
    await expect(
      store.adoptByController({
        chainID: chain.chainID,
        parentID: root.nodeID,
        childID: childNode.nodeID,
        controllerKey: chain.controllerKey,
        seq: 3,
      }),
    ).rejects.toThrow(ControllerStaleError)
    expect(await store.publish(child)).toMatchObject({ sequenceID: a.sequenceID, deduped: true })
    expect(await store.publish(descendant)).toMatchObject({
      sequenceID: b.sequenceID,
      deduped: true,
    })
    await store.subscribe({
      subscriberDID: DID,
      topicID: chain.commitTopicID,
      chain: { chainID: chain.chainID, kind: 'commit' },
    })
    expect(
      (
        await store.fetchTopic({
          subscriberDID: DID,
          topicID: chain.commitTopicID,
          read: {
            chainID: chain.chainID,
            expect: {
              version: (await store.getChainVersion({ chainID: chain.chainID })) ?? 0,
              proof: { did: DID, revision: (await store.getProof(proof))?.revision ?? 0 },
            },
          },
        })
      ).messages.map((frame) => frame.sequenceID),
    ).toEqual([a.sequenceID])
    await store.recordProof({ ...proof, nodeID: childNode.nodeID })
    const version = await store.getChainVersion({ chainID: chain.chainID })
    const summary = await store.getProof(proof)
    if (version == null || summary == null) throw new Error('Missing reopened reader authority')
    expect(
      (
        await store.fetchTopic({
          subscriberDID: DID,
          topicID: chain.commitTopicID,
          read: {
            chainID: chain.chainID,
            expect: { version, proof: { did: DID, revision: summary.revision } },
          },
        })
      ).messages.map((frame) => frame.sequenceID),
    ).toEqual([a.sequenceID, b.sequenceID])
    expect(await store.getChain({ chainID: chain.chainID })).toEqual(expectedChain)
    expect(await store.getProof(witness)).toEqual({
      ...witness,
      epochProven: true,
      revision: 2,
      rendezvous: false,
    })
    const fresh = rotationFixture({
      chain,
      parent: descendantNode,
      seed: 23,
      delegationNonce: toB64U(crypto.getRandomValues(new Uint8Array(32))),
    })
    await store.publish(fresh)
    expect(await store.recordProof({ ...witness, nodeID: fresh.chain.child.nodeID })).toMatchObject(
      { adoptedChild: fresh.chain.child.nodeID },
    )
    expect(await store.getNode({ chainID: chain.chainID, nodeID: descendantNode.nodeID })).toEqual({
      ...descendantNode,
      state: 'superseded',
      adoptedChild: fresh.chain.child.nodeID,
    })
    expect(await store.getChain({ chainID: chain.chainID })).toEqual({
      ...expectedChain,
      chain: { ...expectedChain.chain, version: 7 },
    })
  })

  test('offline subscriber receives a post-restart message from a re-subscribed peer', async () => {
    const topicID = createHash('sha256').update('restart-topic').digest('base64url')
    const hubIdentity = randomIdentity()
    const identityA = randomIdentity()
    const identityB = randomIdentity()

    const hub1 = await startHub({ identity: hubIdentity, authorize: () => true })
    const a1 = connect({ r: hub1, identity: identityA, serverID: hubIdentity.id })
    const b1 = connect({ r: hub1, identity: identityB, serverID: hubIdentity.id })

    expect((await a1.request('hub/v1/subscribe', { param: { topicID } })).subscribed).toBe(true)
    expect((await b1.request('hub/v1/subscribe', { param: { topicID } })).subscribed).toBe(true)

    expect([...(await hub1.store.getSubscribers({ topicID }))].sort()).toEqual(
      [identityA.id, identityB.id].sort(),
    )

    await stopHub(hub1)

    const hub2 = await startHub({ identity: hubIdentity, authorize: () => true })

    const a2 = connect({ r: hub2, identity: identityA, serverID: hubIdentity.id })
    expect((await a2.request('hub/v1/subscribe', { param: { topicID } })).subscribed).toBe(true)

    expect(await hub2.store.getSubscribers({ topicID })).toContain(identityB.id)

    const payload = btoa('post-restart-message')
    const publishResult = await a2.request('hub/v1/publish', { param: { topicID, payload } })
    expect(typeof publishResult.sequenceID).toBe('string')

    await stopHub(hub2)
    const hub3 = await startHub({ identity: hubIdentity, authorize: () => true })

    const b3 = connect({ r: hub3, identity: identityB, serverID: hubIdentity.id })
    const channel = b3.createChannel('hub/v1/receive', { param: {} })
    void channel.catch(() => {})
    const reader = channel.readable.getReader()

    let timer: ReturnType<typeof setTimeout> | undefined
    const raceResult = await Promise.race([
      reader.read(),
      new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), RECEIVE_TIMEOUT_MS)
      }),
    ])
    clearTimeout(timer)
    reader.releaseLock()

    if (raceResult === 'timeout' || raceResult.done) {
      throw new Error('offline subscriber did not receive the post-restart message within timeout')
    }
    const received = raceResult.value
    expect(received.payload).toBe(payload)
    expect(received.senderDID).toBe(identityA.id)
    expect(received.topicID).toBe(topicID)
    channel.close()
  }, 20000)

  test('a re-subscribe after restart does not wipe an offline subscriber row', async () => {
    const topicID = createHash('sha256').update('merge-topic').digest('base64url')
    const hubIdentity = randomIdentity()
    const identityA = randomIdentity()
    const identityB = randomIdentity()

    const hub1 = await startHub({ identity: hubIdentity, authorize: () => true })
    const a1 = connect({ r: hub1, identity: identityA, serverID: hubIdentity.id })
    const b1 = connect({ r: hub1, identity: identityB, serverID: hubIdentity.id })

    await a1.request('hub/v1/subscribe', { param: { topicID } })
    await b1.request('hub/v1/subscribe', { param: { topicID } })

    await stopHub(hub1)

    const hub2 = await startHub({ identity: hubIdentity, authorize: () => true })
    const a2 = connect({ r: hub2, identity: identityA, serverID: hubIdentity.id })
    await a2.request('hub/v1/subscribe', { param: { topicID } })

    expect([...(await hub2.store.getSubscribers({ topicID }))].sort()).toEqual(
      [identityA.id, identityB.id].sort(),
    )
  }, 20000)
})
