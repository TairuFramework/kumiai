import { randomUUID } from 'node:crypto'
import { Client } from '@enkaku/client'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { HozonDB } from '@hozon/db'
import { NodeSQLiteAdapter } from '@hozon/node-sqlite'
import { PostgresAdapter } from '@hozon/postgres'
import { randomIdentity, type SigningIdentity } from '@kokuin/token'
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
import { createHubLike, HubClient } from '@kumiai/hub-client'
import { composeHubServer } from '@kumiai/hub-http'
import {
  type HubProtocol,
  isVerifiableHubProcedure,
  type StoredMessage,
} from '@kumiai/hub-protocol'
import { createHub, createMemoryStore } from '@kumiai/hub-server'
import {
  commitLedgerEntries,
  type GroupHandle,
  ledgerEntryDigest,
  ROLE_ENTRY_TYPE,
  signLedgerEntry,
} from '@kumiai/mls'
import {
  createGroupCrypto,
  createLedgerEntrySlot,
  readHubEpochKey,
  signHubProofForHandle,
  simpleHandleAccess,
  withRotationSigner,
} from '@kumiai/mls-rpc'
import { createRealGroupFactory } from '@kumiai/mls-rpc-testing'
import { fromUTF, toB64, toB64U } from '@sozai/codec'
import { createRuntime } from '@sozai/runtime'
import { describe, expect, inject, onTestFinished, test } from 'vitest'

const NOW = 1_800_000_000

type WireTransport = DirectTransports<
  AnyServerMessageOf<HubProtocol>,
  AnyClientMessageOf<HubProtocol>
>

async function fixture(backend: 'memory' | 'sqlite' | 'postgres') {
  const identity = randomIdentity()
  const initial: WireTransport = new DirectTransports()
  const transports = [initial]
  const params = { identity, signReply: true, purge: false as const, now: () => NOW }
  const db =
    backend === 'memory'
      ? null
      : new HozonDB({
          adapter:
            backend === 'sqlite'
              ? new NodeSQLiteAdapter({ database: ':memory:' })
              : new PostgresAdapter({
                  url: requiredPostgresURL(),
                  options: { onnotice: () => {} },
                }),
          tablePrefix: `p${randomUUID().replaceAll('-', '').slice(0, 30)}`,
        })
  const composition =
    db == null ? null : await composeHubServer({ ...params, db, rateLimit: false, port: 0 })
  const memory =
    composition == null
      ? createHub({ ...params, store: createMemoryStore(), transport: initial.server })
      : null
  const server = composition?.hub.server ?? memory?.server
  if (server == null) throw new Error('Missing hub server')
  const accept = server.handle.bind(server)
  onTestFinished(async () => {
    await composition?.server.dispose()
    await memory?.dispose()
    await Promise.all(transports.map((transport) => transport.dispose()))
    await db?.close()
  })
  function connect(member: SigningIdentity) {
    let current: WireTransport = new DirectTransports()
    transports.push(current)
    accept(current.server)
    const raw = new HubClient({
      client: new Client<HubProtocol>({
        identity: member,
        serverID: identity.id,
        verifyReply: isVerifiableHubProcedure,
        transport: current.client,
      }),
    })
    const adapter = createHubLike({
      localDID: member.id,
      runtime: createRuntime(),
      authenticatedHub: {
        identity: member,
        getHubDID: () => identity.id,
        createTransport: () => {
          current = new DirectTransports()
          transports.push(current)
          accept(current.server)
          return current.client
        },
      },
      backoffBaseMs: 1,
      backoffMaxMs: 1,
      backoffJitter: 0,
      pacer: { acquire: async () => {} },
    })
    onTestFinished(async () => {
      await adapter.dispose()
      await raw.dispose()
    })
    return { raw, adapter }
  }
  return { connect }
}

function requiredPostgresURL(): string {
  const url = inject('postgresURL')
  if (url == null) throw new Error('PostgreSQL is required for hub proof authority integration')
  return url
}

function key(seed: number) {
  return hubKeyPairFromSeed(new Uint8Array(32).fill(seed))
}

function signed(statement: HubStatement, signer: HubKeyPair) {
  return encodeSignedHubStatement(signHubStatement({ statement, secretKey: signer.secretKey }))
}

async function setup(backend: 'memory' | 'sqlite' | 'postgres') {
  const wire = await fixture(backend)
  const genesisKey = key(1)
  const controller = key(2)
  const rendezvous = key(3)
  const real = await createRealGroupFactory(createLedgerEntrySlot, {
    hub: { genesisKey: genesisKey.publicKey, initialControllerKey: controller.publicKey },
  })(1, 'proof-authority')
  const alice = real.committer
  const bob = real.members[0]
  if (bob == null) throw new Error('Missing Bob')
  const a = wire.connect(alice.identity)
  const b = wire.connect(bob.identity)
  const chainID = deriveChainID(genesisKey.publicKey)
  const root = await readHubEpochKey(alice.handle)
  const P = toB64U(deriveNodeID({ chainID, publicKey: root.publicKey }))
  const commitTag = toB64U(key(4).publicKey)
  const memberTag = toB64U(key(5).publicKey)
  const rendezvousTag = toB64U(key(6).publicKey)
  const commitTopic = deriveBoundTopicID({ chainID, tag: commitTag })
  const topicID = deriveBoundTopicID({ chainID, tag: memberTag })
  const rendezvousTopic = deriveBoundTopicID({ chainID, tag: rendezvousTag })
  const chain = a.adapter.chain
  if (chain == null) throw new Error('Missing authenticated chain capability')
  await chain.register({
    genesisKey: genesisKey.publicKey,
    genesis: signed(
      {
        kind: 'genesis',
        chainID,
        rootEpoch: root.epoch,
        rootKey: root.publicKey,
        rendezvousKey: rendezvous.publicKey,
        initialControllerKey: controller.publicKey,
        commitTag,
        rendezvousTag,
      },
      genesisKey,
    ),
  })
  const proof = async (params: { handle: GroupHandle; did: string }) => {
    const result = await signHubProofForHandle({
      ...params,
      requesterDID: params.did,
      audience: chain.audience,
      chainID,
      issuedAt: NOW,
    })
    return encodeSignedHubStatement(result.signed)
  }
  await chain.prove({ proof: await proof({ handle: alice.handle, did: alice.identity.id }) })
  const bChain = b.adapter.chain
  if (bChain == null) throw new Error('Missing authenticated reader chain capability')
  await bChain.prove({ proof: await proof({ handle: bob.handle, did: bob.identity.id }) })
  await chain.bind({ chainID: toB64U(chainID), tags: [memberTag] })
  const seal = async (params: { handle: GroupHandle; text: string }) => {
    const crypto = createGroupCrypto({
      access: simpleHandleAccess({ handle: () => params.handle, adopt: () => {} }),
    })
    const epoch = await readHubEpochKey(params.handle)
    const node = toB64U(deriveNodeID({ chainID, publicKey: epoch.publicKey }))
    return { payload: await crypto.wrap({ bytes: fromUTF(params.text) }), node }
  }
  const rotate = async (params: {
    parent: GroupHandle
    expectedHead: string | null
    publishID: string
  }) => {
    const token = await signLedgerEntry({
      identity: alice.identity,
      entry: {
        type: ROLE_ENTRY_TYPE,
        groupID: params.parent.groupID,
        subject: bob.identity.id,
        value: Number(params.parent.epoch) % 2 === 0 ? 'admin' : 'member',
      },
    })
    real.bodies.set(ledgerEntryDigest(token), token)
    const next = await commitLedgerEntries({
      identity: alice.identity,
      group: params.parent,
      tokens: [token],
    })
    const pending = withRotationSigner({
      parent: params.parent,
      child: next.newGroup,
      pending: {
        commit: next.commitMessage,
        tokens: next.carriedTokens,
        bodies: [],
        kind: 'ledger' as const,
        journal: new Uint8Array(),
        onAccepted: async () => {},
        onDiscarded: () => {},
      },
    })
    if (pending.signRotation == null) throw new Error('Missing rotation signer')
    const rotation = await pending.signRotation({
      chainID,
      committerDID: alice.identity.id,
      commitTopic,
      expectedHead: params.expectedHead,
      publishID: params.publishID,
    })
    const publication = {
      senderDID: alice.identity.id,
      topicID: commitTopic,
      payload: pending.commit,
      retain: 'log' as const,
      expectedHead: params.expectedHead,
      publishID: params.publishID,
      transition: {
        rotation: encodeSignedHubStatement(rotation.signed),
        handover: null,
        delegation: null,
      },
    }
    const receipt = await a.adapter.publish(publication)
    return { child: next.newGroup, C: toB64U(rotation.child), publication, receipt }
  }
  return {
    wire,
    alice,
    bob,
    a,
    b,
    chain,
    bChain,
    chainID,
    P,
    topicID,
    commitTopic,
    rendezvousTopic,
    rendezvous,
    controller,
    proof,
    seal,
    rotate,
  }
}

for (const backend of ['memory', 'sqlite', 'postgres'] as const) {
  describe(`hub proof authority (${backend})`, () => {
    for (const adoption of ['other-DID', 'controller'] as const) {
      test(`shared DID exact authority over authenticated transport (${adoption})`, async () => {
        const s = await setup(backend)
        const { P, topicID, commitTopic } = s
        const sameDID = s.wire.connect(s.bob.identity)
        const subscriberDID = s.bob.identity.id
        for (const topic of [topicID, commitTopic])
          await s.b.adapter.subscribe({ subscriberDID, topicID: topic })
        const commitsReceived = s.b.adapter.receive({ subscriberDID, topicID: commitTopic })
        const commitNext = commitsReceived[Symbol.asyncIterator]().next()
        onTestFinished(() => {
          commitsReceived.return?.()
        })
        const before = await s.seal({ handle: s.alice.handle, text: 'P before C' })
        const retry = {
          senderDID: s.alice.identity.id,
          topicID,
          ...before,
          retain: 'log' as const,
          publishID: 'old-node-retry',
        }
        const first = await s.a.adapter.publish(retry)
        const rotation = await s.rotate({
          parent: s.alice.handle,
          expectedHead: null,
          publishID: 'P-C',
        })
        const C = rotation.C
        expect((await commitNext).value).toMatchObject({
          sequenceID: rotation.receipt.sequenceID,
          nodeID: P,
          logPosition: rotation.receipt.sequenceID,
          transition: rotation.publication.transition,
        })
        const childProof = await s.proof({ handle: rotation.child, did: s.alice.identity.id })
        await s.chain.prove({ proof: childProof })
        const childFrame = await s.seal({ handle: rotation.child, text: 'C' })
        const childReceipt = await s.a.adapter.publish({
          senderDID: s.alice.identity.id,
          topicID,
          ...childFrame,
          retain: 'log',
        })
        const late = await s.seal({ handle: s.alice.handle, text: 'late P' })
        const lateReceipt = await s.a.adapter.publish({
          senderDID: s.alice.identity.id,
          topicID,
          ...late,
          retain: 'log',
        })
        const fetch = (node?: string) =>
          s.b.adapter.fetchTopic({ subscriberDID, topicID, node, bound: true })
        const parentOnly = await fetch()
        expect(parentOnly.messages.map((message) => message.sequenceID)).toEqual([
          first.sequenceID,
          lateReceipt.sequenceID,
        ])
        const unprovedChildFrames = parentOnly.messages.filter((message) => message.nodeID === C)
        expect(unprovedChildFrames).toEqual([])
        await expect(fetch(C)).rejects.toMatchObject({
          code: 'KM02',
          data: { reason: 'PROOF_REQUIRED' },
        })
        if (adoption === 'other-DID') {
          await s.bChain.prove({
            proof: await s.proof({ handle: rotation.child, did: subscriberDID }),
          })
        } else {
          await s.chain.control({
            statement: signed(
              {
                kind: 'controllerAdoption',
                chainID: s.chainID,
                parent: deriveNodeID({
                  chainID: s.chainID,
                  publicKey: (await readHubEpochKey(s.alice.handle)).publicKey,
                }),
                child: deriveNodeID({
                  chainID: s.chainID,
                  publicKey: (await readHubEpochKey(rotation.child)).publicKey,
                }),
                seq: 1,
              },
              s.controller,
            ),
          })
          await expect(
            s.a.adapter.publish({ ...retry, publishID: 'new-P-after-controller-adoption' }),
          ).rejects.toMatchObject({ code: 'KM06', data: { reason: 'STALE_EPOCH' } })
          expect((await fetch()).messages.map((message) => message.nodeID)).toEqual([P, P])
          await sameDID.raw.proveChain({
            proof: toB64(await s.proof({ handle: rotation.child, did: subscriberDID })),
          })
        }
        await sameDID.raw.proveChain({
          proof: toB64(await s.proof({ handle: s.bob.handle, did: subscriberDID })),
        })
        const union = await fetch()
        const unionNodeIDs = [...new Set(union.messages.map((message) => message.nodeID))]
        expect(unionNodeIDs).toEqual([P, C])
        const exactP = await fetch(P)
        const exactPNodeIDs = exactP.messages.map((message) => message.nodeID)
        expect(exactPNodeIDs.every((nodeID) => nodeID === P)).toBe(true)
        expect(exactP.messages.map((message) => message.sequenceID)).toEqual([
          first.sequenceID,
          lateReceipt.sequenceID,
        ])
        expect(exactP).toMatchObject({
          head: lateReceipt.sequenceID,
          oldest: first.sequenceID,
          gap: false,
        })
        expect((await fetch(C)).messages.map((message) => message.sequenceID)).toEqual([
          childReceipt.sequenceID,
        ])
        const page = await s.b.adapter.fetchTopic({
          subscriberDID,
          topicID,
          node: C,
          after: first.sequenceID,
          limit: 1,
          bound: true,
        })
        expect(page.messages.map((message) => message.nodeID)).toEqual([C])
        expect(await s.a.adapter.publish(retry)).toMatchObject({ sequenceID: first.sequenceID })
        await expect(
          s.a.adapter.publish({ ...retry, publishID: 'new-stale-P' }),
        ).rejects.toMatchObject({ code: 'KM06', data: { reason: 'STALE_EPOCH' } })
        expect(await s.a.adapter.publish(rotation.publication)).toMatchObject({
          sequenceID: rotation.receipt.sequenceID,
        })
        const commits = await s.b.adapter.fetchTopic({
          subscriberDID,
          topicID: commitTopic,
          bound: true,
        })
        const winningCommit = commits.messages[0]
        expect(winningCommit?.nodeID).toBe(P)
        expect(winningCommit?.transition).toEqual(rotation.publication.transition)
        expect(commits.messages).toHaveLength(1)
        expect((await fetch()).messages).toHaveLength(3)
        expect(
          (
            await s.b.adapter.fetchTopic({
              subscriberDID,
              topicID: commitTopic,
              node: C,
              bound: true,
            })
          ).head,
        ).toBeNull()
        const parentOutgoingHead = rotation.receipt.sequenceID
        const explicitParentHead = (await s.chain.info({ chainID: toB64U(s.chainID), nodes: [P] }))
          .nodes?.[0]?.head
        expect(explicitParentHead).toBe(parentOutgoingHead)
        const rIdentity = randomIdentity()
        const r = s.wire.connect(rIdentity)
        await r.adapter.chain?.prove({
          proof: signed(
            {
              kind: 'rendezvousProof',
              chainID: s.chainID,
              audience: s.chain.audience,
              requesterDID: rIdentity.id,
              issuedAt: NOW,
            },
            s.rendezvous,
          ),
        })
        const liveHead = await r.adapter.fetchTopic({
          subscriberDID: rIdentity.id,
          topicID: commitTopic,
          liveHead: true,
        })
        const rOnlyCommitFrames = liveHead.messages
        expect(rOnlyCommitFrames).toEqual([])
        expect(liveHead).toMatchObject({
          messages: [],
          oldest: null,
          gap: false,
          head: parentOutgoingHead,
        })
        await expect(r.raw.fetchTopic({ topicID: commitTopic })).rejects.toMatchObject({
          code: 'KM02',
          data: { reason: 'PROOF_REQUIRED' },
        })
        await expect(
          r.adapter.subscribe({ subscriberDID: rIdentity.id, topicID: commitTopic }),
        ).rejects.toMatchObject({ code: 'KM02', data: { reason: 'PROOF_REQUIRED' } })
        await r.adapter.subscribe({ subscriberDID: rIdentity.id, topicID: s.rendezvousTopic })
        await s.a.adapter.publish({
          senderDID: s.alice.identity.id,
          topicID: s.rendezvousTopic,
          payload: await s
            .seal({ handle: rotation.child, text: 'R' })
            .then(({ payload }) => payload),
          retain: 'log',
        })
        expect(
          (await r.adapter.fetchTopic({ subscriberDID: rIdentity.id, topicID: s.rendezvousTopic }))
            .messages,
        ).toHaveLength(1)
      })
    }

    test('held row below receive cursor releases only on exact proof', async () => {
      const s = await setup(backend)
      await s.b.adapter.subscribe({ subscriberDID: s.bob.identity.id, topicID: s.topicID })
      const heldAckCalls: Array<string> = []
      const received: Array<StoredMessage> = []
      const subscription = s.b.adapter.receive({ subscriberDID: s.bob.identity.id })
      const rotation = await s.rotate({
        parent: s.alice.handle,
        expectedHead: null,
        publishID: 'held-P-C',
      })
      const C = rotation.C
      await s.chain.prove({
        proof: await s.proof({ handle: rotation.child, did: s.alice.identity.id }),
      })
      const held = await s.a.adapter.publish({
        senderDID: s.alice.identity.id,
        topicID: s.topicID,
        ...(await s.seal({ handle: rotation.child, text: 'held C' })),
        retain: 'mailbox',
      })
      const X = held.sequenceID
      const later = await s.a.adapter.publish({
        senderDID: s.alice.identity.id,
        topicID: s.topicID,
        ...(await s.seal({ handle: s.alice.handle, text: 'later P' })),
        retain: 'log',
      })
      const reading = (async () => {
        for await (const message of subscription) {
          received.push(message)
          if (message.sequenceID === X) heldAckCalls.push(message.sequenceID)
          await subscription.ack?.(message.sequenceID)
        }
      })()
      onTestFinished(async () => {
        subscription.return?.()
        await reading
      })
      await expect.poll(() => received.length).toBe(1)
      expect(received[0]).toMatchObject({
        sequenceID: later.sequenceID,
        nodeID: s.P,
        logPosition: later.sequenceID,
      })
      expect(heldAckCalls).toEqual([])
      subscription.return?.()
      await reading
      await s.b.adapter.dispose()
      const reconnect = s.wire.connect(s.bob.identity)
      await expect(reconnect.raw.fetchTopic({ topicID: s.topicID, node: C })).rejects.toMatchObject(
        { code: 'KM02', data: { reason: 'PROOF_REQUIRED' } },
      )
      const channel = reconnect.raw.receive({ after: later.sequenceID })
      const settled = channel.catch(() => {})
      onTestFinished(async () => {
        channel.dispose()
        await settled
      })
      const reader = channel.readable.getReader()
      const parentNext = reader.read()
      await reconnect.raw.proveChain({
        proof: toB64(await s.proof({ handle: s.bob.handle, did: s.bob.identity.id })),
      })
      const sentinel = await s.a.adapter.publish({
        senderDID: s.alice.identity.id,
        topicID: s.topicID,
        ...(await s.seal({ handle: s.alice.handle, text: 'duplicate P proof still holds C' })),
        retain: 'log',
      })
      let parentFrame = (await parentNext).value
      if (parentFrame?.sequenceID === later.sequenceID) {
        await channel.send({ ack: [later.sequenceID] })
        parentFrame = (await reader.read()).value
      }
      expect(parentFrame).toMatchObject({ sequenceID: sentinel.sequenceID, node: s.P })
      await channel.send({ ack: [sentinel.sequenceID] })
      const next = reader.read()
      await reconnect.raw.proveChain({
        proof: toB64(await s.proof({ handle: rotation.child, did: s.bob.identity.id })),
      })
      const released = (await next).value
      const reconnectedReleased = { sequenceID: released?.sequenceID, nodeID: released?.node }
      expect(reconnectedReleased.sequenceID).toBe(X)
      expect(reconnectedReleased.nodeID).toBe(C)
      expect(released?.logPosition).toBeUndefined()
      expect(heldAckCalls).toEqual([])
    })

    test('proofs at nodes 1 and 8 grant no intervening epochs', async () => {
      const s = await setup(backend)
      const subscriberDID = s.bob.identity.id
      await s.b.adapter.subscribe({ subscriberDID, topicID: s.topicID })
      let parent = s.alice.handle
      let expectedHead: string | null = null
      const nodes = [s.P]
      for (let index = 1; index <= 8; index++) {
        await s.chain.prove({ proof: await s.proof({ handle: parent, did: s.alice.identity.id }) })
        await s.a.adapter.publish({
          senderDID: s.alice.identity.id,
          topicID: s.topicID,
          ...(await s.seal({ handle: parent, text: `epoch ${index}` })),
          retain: 'log',
        })
        if (index === 8) break
        const rotation = await s.rotate({ parent, expectedHead, publishID: `gap-${index}` })
        parent = rotation.child
        const info = await s.chain.info({ chainID: toB64U(s.chainID), nodes: [rotation.C] })
        expectedHead = info.nodes?.[0]?.head ?? null
        expect(expectedHead).toBe(rotation.receipt.sequenceID)
        nodes.push(rotation.C)
      }
      await s.bChain.prove({
        proof: await s.proof({ handle: parent, did: subscriberDID }),
      })
      await s.bChain.prove({
        proof: await s.proof({ handle: s.bob.handle, did: subscriberDID }),
      })
      const result = await s.b.adapter.fetchTopic({
        subscriberDID,
        topicID: s.topicID,
        limit: 2,
        bound: true,
      })
      expect(result.messages.map((message) => message.nodeID)).toEqual([nodes[0], nodes[7]])
      expect(result).toMatchObject({
        head: result.messages[1]?.sequenceID,
        oldest: result.messages[0]?.sequenceID,
        gap: false,
      })
      const page = await s.b.adapter.fetchTopic({
        subscriberDID,
        topicID: s.topicID,
        after: result.messages[0]?.sequenceID,
        limit: 1,
        bound: true,
      })
      expect(page.messages.map((message) => message.nodeID)).toEqual([nodes[7]])
      expect(page).toMatchObject({ head: result.head, oldest: result.oldest, gap: false })
    })
  })
}
