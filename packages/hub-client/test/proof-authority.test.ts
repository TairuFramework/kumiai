import { Client } from '@enkaku/client'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { randomIdentity } from '@kokuin/token'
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
import type { HubProtocol } from '@kumiai/hub-protocol'
import { createHub, createMemoryStore } from '@kumiai/hub-server'
import { toB64, toB64U } from '@sozai/codec'
import { expect, onTestFinished, test } from 'vitest'

import { HubClient } from '../src/client.js'

function signed(params: { statement: HubStatement; signer: HubKeyPair }): string {
  return toB64(
    encodeSignedHubStatement(
      signHubStatement({ statement: params.statement, secretKey: params.signer.secretKey }),
    ),
  )
}

test('exact selectors preserve cumulative authority and held unacked rows release across reconnect', async () => {
  const serverIdentity = randomIdentity()
  const publisher = randomIdentity()
  const recipient = randomIdentity()
  const store = createMemoryStore()
  const initial = new DirectTransports<
    AnyServerMessageOf<HubProtocol>,
    AnyClientMessageOf<HubProtocol>
  >()
  const hub = createHub({
    identity: serverIdentity,
    store,
    transport: initial.server,
    purge: false,
  })
  const wires = [initial]
  onTestFinished(async () => {
    await hub.dispose()
    await Promise.all(wires.map((wire) => wire.dispose()))
  })
  const connect = (identity: typeof publisher) => {
    const wire = new DirectTransports<
      AnyServerMessageOf<HubProtocol>,
      AnyClientMessageOf<HubProtocol>
    >()
    wires.push(wire)
    hub.server.handle(wire.server)
    return new HubClient({
      client: new Client<HubProtocol>({
        identity,
        serverID: serverIdentity.id,
        transport: wire.client,
      }),
    })
  }
  const writer = connect(publisher)
  const reader = connect(recipient)
  const genesis = hubKeyPairFromSeed(new Uint8Array(32).fill(1))
  const P = hubKeyPairFromSeed(new Uint8Array(32).fill(2))
  const C = hubKeyPairFromSeed(new Uint8Array(32).fill(3))
  const chainID = deriveChainID(genesis.publicKey)
  const parent = deriveNodeID({ chainID, publicKey: P.publicKey })
  const child = deriveNodeID({ chainID, publicKey: C.publicKey })
  const commitTag = toB64U(new Uint8Array(32).fill(4))
  const memberTag = toB64U(new Uint8Array(32).fill(5))
  const commitTopic = deriveBoundTopicID({ chainID, tag: commitTag })
  const topicID = deriveBoundTopicID({ chainID, tag: memberTag })
  const proof = (params: { did: string; signer: HubKeyPair; node: Uint8Array }) =>
    signed({
      signer: params.signer,
      statement: {
        kind: 'proof',
        chainID,
        node: params.node,
        audience: serverIdentity.id,
        requesterDID: params.did,
        issuedAt: Math.floor(Date.now() / 1000),
      },
    })
  await writer.registerChain({
    genesisKey: toB64(genesis.publicKey),
    genesis: signed({
      signer: genesis,
      statement: {
        kind: 'genesis',
        chainID,
        rootEpoch: 0,
        rootKey: P.publicKey,
        rendezvousKey: P.publicKey,
        initialControllerKey: null,
        commitTag,
        rendezvousTag: toB64U(new Uint8Array(32).fill(6)),
      },
    }),
  })
  await writer.proveChain({ proof: proof({ did: publisher.id, signer: P, node: parent }) })
  await writer.bindChain({ chainID: toB64U(chainID), tags: [memberTag] })
  await writer.publish({
    topicID: commitTopic,
    payload: new Uint8Array([1]),
    retain: 'log',
    expectedHead: null,
    publishID: 'authority-rotation',
    rotation: signed({
      signer: P,
      statement: {
        kind: 'rotation',
        chainID,
        parent,
        epoch: 1,
        childKey: C.publicKey,
        committerDID: publisher.id,
        commitTopic,
        expectedHead: null,
        publishID: 'authority-rotation',
        handover: null,
      },
    }),
  })
  await writer.proveChain({ proof: proof({ did: publisher.id, signer: C, node: child }) })
  await reader.proveChain({ proof: proof({ did: recipient.id, signer: C, node: child }) })
  await reader.subscribe({ topicID })
  const X = await writer.publish({
    topicID,
    node: toB64U(parent),
    payload: new Uint8Array([1]),
    retain: 'log',
  })
  const Y = await writer.publish({
    topicID,
    node: toB64U(child),
    payload: new Uint8Array([2]),
    retain: 'log',
  })
  const page = await reader.fetchTopic({ topicID, node: toB64U(child) })
  expect(page.messages.map((message) => message.sequenceID)).toEqual([Y.sequenceID])
  expect(page).toMatchObject({ head: Y.sequenceID, oldest: Y.sequenceID, gap: false })
  await expect(reader.fetchTopic({ topicID, node: toB64U(parent) })).rejects.toMatchObject({
    code: 'KM02',
    data: { reason: 'PROOF_REQUIRED' },
  })
  const channel = reader.receive({ after: Y.sequenceID })
  const finished = channel.catch(() => {})
  onTestFinished(async () => {
    channel.dispose()
    await finished
  })
  const stream = channel.readable.getReader()
  expect((await stream.read()).value).toMatchObject({
    sequenceID: Y.sequenceID,
    node: toB64U(child),
  })
  const next = stream.read()
  await reader.proveChain({ proof: proof({ did: recipient.id, signer: P, node: parent }) })
  expect((await next).value).toMatchObject({ sequenceID: X.sequenceID, node: toB64U(parent) })
  const summary = await store.getProof({ chainID: toB64U(chainID), did: recipient.id })
  expect(
    (await reader.fetchTopic({ topicID, node: toB64U(parent) })).messages.map(
      (message) => message.sequenceID,
    ),
  ).toEqual([X.sequenceID])
  expect(await store.getProof({ chainID: toB64U(chainID), did: recipient.id })).toEqual(summary)
  channel.dispose()
  await finished
  const reconnect = connect(recipient).receive({ after: Y.sequenceID })
  const reconnectedDone = reconnect.catch(() => {})
  onTestFinished(async () => {
    reconnect.dispose()
    await reconnectedDone
  })
  const reconnected = reconnect.readable.getReader()
  expect((await reconnected.read()).value?.sequenceID).toBe(X.sequenceID)
  expect((await reconnected.read()).value?.sequenceID).toBe(Y.sequenceID)
  expect((await store.fetch({ recipientDID: recipient.id })).messages).toHaveLength(2)
})
