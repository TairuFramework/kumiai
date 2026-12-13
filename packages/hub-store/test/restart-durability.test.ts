import { createHash } from 'node:crypto'
import { Client } from '@enkaku/client'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import type { HozonDB } from '@hozon/db'
import { type OwnIdentity, randomIdentity } from '@kokuin/token'
import { hubKeyPairFromSeed } from '@kumiai/hub-chain'
import type { HubProtocol, HubStore } from '@kumiai/hub-protocol'
import { ControllerStaleError, InvalidStatementError } from '@kumiai/hub-protocol'
import { createHub, type HubInstance } from '@kumiai/hub-server'
import { toB64U } from '@sozai/codec'
import { afterEach, beforeEach, describe, expect, test } from 'vitest'

import { createHubStoreDefinition, getHubStore } from '../src/index.js'
import { chainFixture, DID, rotationFixture } from './chainFixtures.js'
import { backends } from './databases.js'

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

describe.each(backends())('hub restart durability ($name)', (backend) => {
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

  async function startHub(identity: OwnIdentity): Promise<RunningHub> {
    const db = open()
    db.register(createHubStoreDefinition())
    const store = await getHubStore(db)
    const initial: HubTransports = new DirectTransports()
    const hub = createHub({ identity, store, transport: initial.server, purge: false })
    const r: RunningHub = { hub, store, db, transports: [initial] }
    running.push(r)
    return r
  }

  async function stopHub(r: RunningHub): Promise<void> {
    const index = running.indexOf(r)
    if (index !== -1) running.splice(index, 1)
    await r.hub.server.dispose()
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

  test('chain state survives reopen', async () => {
    const identity = randomIdentity()
    const first = await startHub(identity)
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

    const reopened = await startHub(identity)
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

    const hub1 = await startHub(hubIdentity)
    const a1 = connect({ r: hub1, identity: identityA, serverID: hubIdentity.id })
    const b1 = connect({ r: hub1, identity: identityB, serverID: hubIdentity.id })

    expect((await a1.request('hub/v1/subscribe', { param: { topicID } })).subscribed).toBe(true)
    expect((await b1.request('hub/v1/subscribe', { param: { topicID } })).subscribed).toBe(true)

    expect([...(await hub1.store.getSubscribers({ topicID }))].sort()).toEqual(
      [identityA.id, identityB.id].sort(),
    )

    await stopHub(hub1)

    const hub2 = await startHub(hubIdentity)

    const a2 = connect({ r: hub2, identity: identityA, serverID: hubIdentity.id })
    expect((await a2.request('hub/v1/subscribe', { param: { topicID } })).subscribed).toBe(true)

    expect(await hub2.store.getSubscribers({ topicID })).toContain(identityB.id)

    const payload = btoa('post-restart-message')
    const publishResult = await a2.request('hub/v1/publish', { param: { topicID, payload } })
    expect(typeof publishResult.sequenceID).toBe('string')

    await stopHub(hub2)
    const hub3 = await startHub(hubIdentity)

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

    const hub1 = await startHub(hubIdentity)
    const a1 = connect({ r: hub1, identity: identityA, serverID: hubIdentity.id })
    const b1 = connect({ r: hub1, identity: identityB, serverID: hubIdentity.id })

    await a1.request('hub/v1/subscribe', { param: { topicID } })
    await b1.request('hub/v1/subscribe', { param: { topicID } })

    await stopHub(hub1)

    const hub2 = await startHub(hubIdentity)
    const a2 = connect({ r: hub2, identity: identityA, serverID: hubIdentity.id })
    await a2.request('hub/v1/subscribe', { param: { topicID } })

    expect([...(await hub2.store.getSubscribers({ topicID }))].sort()).toEqual(
      [identityA.id, identityB.id].sort(),
    )
  }, 20000)
})
