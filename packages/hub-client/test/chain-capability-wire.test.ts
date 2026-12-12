import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { createIdentity, normalizeDID } from '@kokuin/token'
import {
  deriveBoundTopicID,
  deriveChainID,
  deriveNodeID,
  digestSignedHubStatement,
  encodeSignedHubStatement,
  type HubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
} from '@kumiai/hub-chain'
import type { HubProtocol } from '@kumiai/hub-protocol'
import { createHub, createMemoryStore } from '@kumiai/hub-server'
import { toB64, toB64U } from '@sozai/codec'
import { createRuntime } from '@sozai/runtime'
import { expect, test } from 'vitest'

import { createHubLike } from '../src/hub-like.js'

for (const controller of [false, true]) {
  test(`authenticated chain operations preserve bytes over the wire (controller: ${controller})`, async () => {
    const identity = await createIdentity({
      keys: [{ purpose: 'sig', alg: 'EdDSA' }],
      didMethod: 'peer:4',
    })
    const device = await createIdentity({
      keys: [{ purpose: 'sig', alg: 'EdDSA' }],
      didMethod: 'peer:4',
    })
    let now = Math.floor(Date.now() / 1000)
    const wire = new DirectTransports<
      AnyServerMessageOf<HubProtocol>,
      AnyClientMessageOf<HubProtocol>
    >()
    const hub = createHub({
      identity,
      signReply: true,
      transport: wire.server,
      store: createMemoryStore(),
      purge: false,
      now: () => now,
    })
    const connections = [wire]
    let latest = wire
    if (identity.longForm == null) throw new Error('Missing long-form DID')
    let pin: string = controller ? identity.longForm : identity.id
    const adapter = createHubLike({
      runtime: createRuntime(),
      localDID: device.id,
      authenticatedHub: {
        identity: device,
        getHubDID: () => pin,
        createTransport: () => {
          const next = new DirectTransports<
            AnyServerMessageOf<HubProtocol>,
            AnyClientMessageOf<HubProtocol>
          >()
          connections.push(next)
          latest = next
          hub.server.handle(next.server)
          return next.client
        },
      },
      backoffBaseMs: 5,
      backoffMaxMs: 20,
      backoffJitter: 0,
    })
    const genesisKey = hubKeyPairFromSeed(new Uint8Array(32).fill(1))
    const root = hubKeyPairFromSeed(new Uint8Array(32).fill(2))
    const nextController = hubKeyPairFromSeed(new Uint8Array(32).fill(3))
    const chainID = deriveChainID(genesisKey.publicKey)
    const node = deriveNodeID({ chainID, publicKey: root.publicKey })
    const commitTag = toB64U(new Uint8Array(32).fill(4))
    const signed = (statement: HubStatement, secretKey = root.secretKey) =>
      encodeSignedHubStatement(signHubStatement({ statement, secretKey }))
    const genesis = signed(
      {
        kind: 'genesis',
        chainID,
        rootEpoch: 0,
        rootKey: root.publicKey,
        rendezvousKey: root.publicKey,
        initialControllerKey: controller ? root.publicKey : null,
        commitTag,
        rendezvousTag: toB64U(new Uint8Array(32).fill(5)),
      },
      genesisKey.secretKey,
    )
    try {
      const chain = adapter.chain
      if (chain == null) throw new Error('Missing chain')
      expect(chain.audience).toBe(normalizeDID(identity.id))
      expect(await chain.register({ genesisKey: genesisKey.publicKey, genesis })).toEqual({
        chainID: toB64U(chainID),
      })
      const topicID = deriveBoundTopicID({ chainID, tag: commitTag })
      const proof = () =>
        signed({
          kind: 'proof',
          chainID,
          node,
          audience: chain.audience,
          requesterDID: device.id,
          issuedAt: now,
        })
      expect(await chain.prove({ proof: proof() })).toEqual({
        node: toB64U(node),
        live: true,
        adoptedChild: null,
      })
      expect(await chain.bind({ chainID: toB64U(chainID), tags: [commitTag] })).toEqual({
        topicIDs: [topicID],
      })
      const handover = signed({
        kind: 'controllerHandover',
        chainID,
        epoch: 0,
        controllerKey: nextController.publicKey,
        index: 1,
      })
      expect(await chain.info({ chainID: toB64U(chainID), nodes: [toB64U(node)] })).toEqual({
        genesis,
        controllerKey: controller ? root.publicKey : null,
        controllerSeq: 0,
        controllerIndex: 0,
        handovers: [],
        nodes: [{ nodeID: toB64U(node), state: 'live', adoptedChild: null, head: null }],
      })
      const audiences: Array<string> = []
      const issued: Array<number> = []
      await adapter.subscribe({
        subscriberDID: device.id,
        topicID,
        proof: async () => {
          audiences.push(chain.audience)
          issued.push(now)
          return toB64(proof())
        },
      })
      now += 301
      pin = controller ? identity.id : identity.longForm
      await latest.dispose()
      await expect.poll(() => issued.length).toBe(2)
      expect(issued[1]).toBe((issued[0] ?? 0) + 301)
      expect(audiences).toEqual([normalizeDID(identity.id), normalizeDID(identity.id)])
      await expect(adapter.retryNow()).resolves.toBe(true)
      const child = deriveNodeID({ chainID, publicKey: nextController.publicKey })
      const adoption = signed({ kind: 'controllerAdoption', chainID, parent: node, child, seq: 1 })
      if (controller) {
        const handoverSigned = signHubStatement({
          statement: {
            kind: 'controllerHandover',
            chainID,
            epoch: 0,
            controllerKey: nextController.publicKey,
            index: 1,
          },
          secretKey: root.secretKey,
        })
        const rotation = signed({
          kind: 'rotation',
          chainID,
          parent: node,
          epoch: 1,
          childKey: nextController.publicKey,
          committerDID: device.id,
          commitTopic: topicID,
          expectedHead: null,
          publishID: 'rotation',
          handover: digestSignedHubStatement(handoverSigned),
        })
        const published = await adapter.publish({
          senderDID: device.id,
          topicID,
          payload: new Uint8Array([1]),
          retain: 'log',
          expectedHead: null,
          publishID: 'rotation',
          transition: { rotation, handover, delegation: null },
        })
        expect(await chain.control({ statement: adoption })).toEqual({ adopted: true })
        expect(
          await chain.info({ chainID: toB64U(chainID), nodes: [toB64U(node), toB64U(child)] }),
        ).toEqual({
          genesis,
          controllerKey: nextController.publicKey,
          controllerSeq: 1,
          controllerIndex: 1,
          handovers: [handover],
          nodes: [
            {
              nodeID: toB64U(node),
              state: 'superseded',
              adoptedChild: toB64U(child),
              head: published.sequenceID,
            },
            {
              nodeID: toB64U(child),
              state: 'live',
              adoptedChild: null,
              head: published.sequenceID,
            },
          ],
        })
      } else {
        await expect(chain.control({ statement: adoption })).rejects.toMatchObject({
          code: 'HUB_INVALID_STATEMENT',
        })
      }
    } finally {
      await adapter.dispose()
      await hub.dispose()
      for (const connection of connections) await connection.dispose()
    }
  })
}
