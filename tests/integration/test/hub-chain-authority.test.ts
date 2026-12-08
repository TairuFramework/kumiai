import { Client } from '@enkaku/client'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { randomIdentity } from '@kokuin/token'
import {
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
import { HubClient } from '@kumiai/hub-client'
import { type HubProtocol, hubErrorFromCode, StaleEpochError } from '@kumiai/hub-protocol'
import { createHub, createMemoryStore } from '@kumiai/hub-server'
import { fromUTF, toB64, toB64U } from '@sozai/codec'
import { expect, test } from 'vitest'

const NOW = 1_800_000_000

function signed(statement: HubStatement, signer: HubKeyPair): string {
  return toB64(
    encodeSignedHubStatement(signHubStatement({ statement, secretKey: signer.secretKey })),
  )
}

function key(seed: number): HubKeyPair {
  return hubKeyPairFromSeed(new Uint8Array(32).fill(seed))
}

test('witness and controller adoptions enforce chain authority over the wire', async () => {
  const hubIdentity = randomIdentity()
  const transports: Array<
    DirectTransports<AnyServerMessageOf<HubProtocol>, AnyClientMessageOf<HubProtocol>>
  > = []
  const clients: Array<HubClient> = []
  const first = new DirectTransports<
    AnyServerMessageOf<HubProtocol>,
    AnyClientMessageOf<HubProtocol>
  >()
  transports.push(first)
  const hub = createHub({
    identity: hubIdentity,
    store: createMemoryStore(),
    transport: first.server,
    purge: false,
    now: () => NOW,
  })
  const peers = Array.from({ length: 3 }, (_, index) => {
    const identity = randomIdentity()
    const transport =
      index === 0
        ? first
        : new DirectTransports<AnyServerMessageOf<HubProtocol>, AnyClientMessageOf<HubProtocol>>()
    if (index !== 0) {
      transports.push(transport)
      hub.server.handle(transport.server)
    }
    const client = new HubClient({
      client: new Client<HubProtocol>({
        identity,
        serverID: hubIdentity.id,
        transport: transport.client,
      }),
    })
    clients.push(client)
    return { client, identity }
  })
  const [a, b, c] = peers
  if (a == null || b == null || c == null) throw new Error('Three peers required')
  const genesisKey = key(1)
  const root = key(2)
  const child = key(3)
  const controller = key(4)
  const nextController = key(5)
  const grandchild = key(6)
  const chainBytes = deriveChainID(genesisKey.publicKey)
  const chainID = toB64U(chainBytes)
  const rootNode = deriveNodeID({ chainID: chainBytes, publicKey: root.publicKey })
  const childNode = deriveNodeID({ chainID: chainBytes, publicKey: child.publicKey })
  const grandchildNode = deriveNodeID({ chainID: chainBytes, publicKey: grandchild.publicKey })
  const commitTag = toB64U(key(8).publicKey)
  const memberTag = toB64U(key(9).publicKey)
  const commitTopic = deriveBoundTopicID({ chainID: chainBytes, tag: commitTag })
  const memberTopic = deriveBoundTopicID({ chainID: chainBytes, tag: memberTag })
  const genesis = signed(
    {
      kind: 'genesis',
      chainID: chainBytes,
      rootEpoch: 7,
      rootKey: root.publicKey,
      rendezvousKey: key(10).publicKey,
      initialControllerKey: controller.publicKey,
      commitTag,
      rendezvousTag: toB64U(key(11).publicKey),
    },
    genesisKey,
  )
  const proofFor = (requesterDID: string, signer: HubKeyPair) =>
    signed(
      {
        kind: 'proof',
        audience: hubIdentity.id,
        requesterDID,
        chainID: chainBytes,
        node: deriveNodeID({ chainID: chainBytes, publicKey: signer.publicKey }),
        issuedAt: NOW,
      },
      signer,
    )
  try {
    const registration = a.client.registerChain({
      genesisKey: toB64(genesisKey.publicKey),
      genesis,
    })
    expect(registration.procedure).toBe('hub/v1/chain/register')
    expect(registration.id).toEqual(expect.any(String))
    expect(registration.abort).toEqual(expect.any(Function))
    expect(registration.signal).toBeInstanceOf(AbortSignal)
    expect(await registration).toEqual({ chainID })
    await expect(a.client.proveChain({ proof: proofFor(a.identity.id, root) })).resolves.toEqual({
      node: toB64U(rootNode),
      live: true,
      adoptedChild: null,
    })
    await expect(a.client.bindChain({ chainID, tags: [memberTag] })).resolves.toEqual({
      topicIDs: [memberTopic],
    })
    for (const peer of [b, c]) {
      await expect(
        peer.client.proveChain({ proof: proofFor(peer.identity.id, root) }),
      ).resolves.toEqual({
        node: toB64U(rootNode),
        live: true,
        adoptedChild: null,
      })
    }
    const handover = signHubStatement({
      statement: {
        kind: 'controllerHandover',
        chainID: chainBytes,
        epoch: 7,
        controllerKey: nextController.publicKey,
        index: 1,
      },
      secretKey: controller.secretKey,
    })
    const handoverWire = toB64(encodeSignedHubStatement(handover))
    const rotated = await a.client.publish({
      topicID: commitTopic,
      payload: fromUTF('first commit'),
      publishID: 'rotation-1',
      expectedHead: null,
      rotation: signed(
        {
          kind: 'rotation',
          chainID: chainBytes,
          parent: rootNode,
          epoch: 8,
          childKey: child.publicKey,
          committerDID: a.identity.id,
          commitTopic,
          publishID: 'rotation-1',
          expectedHead: null,
          handover: digestSignedHubStatement(handover),
        },
        root,
      ),
      handover: handoverWire,
    })
    expect(rotated.sequenceID).toEqual(expect.any(String))
    await expect(b.client.proveChain({ proof: proofFor(b.identity.id, child) })).resolves.toEqual({
      node: toB64U(childNode),
      live: true,
      adoptedChild: toB64U(childNode),
    })
    await expect(c.client.proveChain({ proof: proofFor(c.identity.id, child) })).resolves.toEqual({
      node: toB64U(childNode),
      live: true,
      adoptedChild: toB64U(childNode),
    })
    await expect(
      a.client
        .publish({ topicID: memberTopic, payload: fromUTF('stale message') })
        .catch((error: { code: string; message: string }) => {
          throw hubErrorFromCode(error) ?? error
        }),
    ).rejects.toBeInstanceOf(StaleEpochError)
    await expect(a.client.chainInfo({ chainID })).resolves.toEqual({
      genesis,
      controllerKey: toB64(nextController.publicKey),
      controllerSeq: 0,
      handovers: [handoverWire],
    })
    const second = await b.client.publish({
      topicID: commitTopic,
      payload: fromUTF('second commit'),
      publishID: 'rotation-2',
      expectedHead: rotated.sequenceID,
      rotation: signed(
        {
          kind: 'rotation',
          chainID: chainBytes,
          parent: childNode,
          epoch: 9,
          childKey: grandchild.publicKey,
          committerDID: b.identity.id,
          commitTopic,
          publishID: 'rotation-2',
          expectedHead: rotated.sequenceID,
          handover: null,
        },
        child,
      ),
    })
    expect(second.sequenceID).not.toBe(rotated.sequenceID)
    await expect(
      b.client.controlChain({
        statement: signed(
          {
            kind: 'controllerAdoption',
            chainID: chainBytes,
            parent: childNode,
            child: grandchildNode,
            seq: 1,
          },
          nextController,
        ),
      }),
    ).resolves.toEqual({ adopted: true })
    await expect(b.client.chainInfo({ chainID })).resolves.toEqual({
      genesis,
      controllerKey: toB64(nextController.publicKey),
      controllerSeq: 1,
      handovers: [handoverWire],
    })
    await expect(
      c.client.proveChain({ proof: proofFor(c.identity.id, grandchild) }),
    ).resolves.toEqual({
      node: toB64U(grandchildNode),
      live: true,
      adoptedChild: toB64U(grandchildNode),
    })
  } finally {
    await Promise.all(clients.map((client) => client.dispose()))
    await hub.server.dispose()
    await Promise.all(transports.map((transport) => transport.dispose()))
  }
})
