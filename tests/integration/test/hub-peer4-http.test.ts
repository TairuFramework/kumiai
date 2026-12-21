import { Client } from '@enkaku/client'
import { ClientTransport } from '@enkaku/http-fetch'
import { HozonDB } from '@hozon/db'
import { NodeSQLiteAdapter } from '@hozon/node-sqlite'
import { createIdentity, randomIdentity } from '@kokuin/token'
import {
  decodeHubStatement,
  deriveBoundTopicID,
  deriveChainID,
  encodeSignedHubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
} from '@kumiai/hub-chain'
import { createHTTPHubClient, HubClient } from '@kumiai/hub-client'
import { composeHubServer } from '@kumiai/hub-http'
import { type HubProtocol, isVerifiableHubProcedure } from '@kumiai/hub-protocol'
import { removeMember } from '@kumiai/mls'
import {
  createLedgerEntrySlot,
  createRotationSigner,
  readHubEpochKey,
  signHubDelegationForHandle,
  signHubProofForHandle,
} from '@kumiai/mls-rpc'
import { createRealGroupFactory } from '@kumiai/mls-rpc-testing'
import { toB64, toB64U } from '@sozai/codec'
import { expect, test } from 'vitest'

import { deviceIdentity } from './fixtures/device.js'

for (const authorityFirst of [false, true]) {
  for (const embedLongForm of [undefined, true]) {
    test(`peer:4 HTTP proof and rotations with authority first ${authorityFirst} and embedding ${embedLongForm}`, async () => {
      const identity = authorityFirst
        ? await createIdentity({
            didMethod: 'peer:4',
            keys: [
              { purpose: 'write', alg: 'EdDSA' },
              { purpose: 'authority', alg: 'ML-DSA-65-Ed25519' },
              { purpose: 'kem', alg: 'X-Wing' },
            ],
          })
        : await deviceIdentity()
      if (identity.longForm == null) throw new Error('Missing long form')
      const hubIdentity = await deviceIdentity()
      const db = new HozonDB({ adapter: new NodeSQLiteAdapter({ database: ':memory:' }) })
      const seen: Array<string> = []
      const { server } = await composeHubServer({
        db,
        identity: hubIdentity,
        signReply: isVerifiableHubProcedure,
        port: 0,
        hostname: '127.0.0.1',
        purge: false,
        authorize: ({ did }) => {
          seen.push(did)
          return true
        },
      })
      const transports: Array<ClientTransport<HubProtocol>> = []
      const clients: Array<Client<HubProtocol>> = []
      const connect = (embedding: boolean | undefined) => {
        const transport = new ClientTransport<HubProtocol>({ url: `${server.url}/hub` })
        transports.push(transport)
        const client = new Client<HubProtocol>({
          transport,
          identity,
          serverID: hubIdentity.id,
          embedLongForm: embedding,
          verifyReply: isVerifiableHubProcedure,
        })
        clients.push(client)
        return new HubClient({ client })
      }
      try {
        await server.listen()
        const client = connect(embedLongForm)
        const genesis = hubKeyPairFromSeed(new Uint8Array(32).fill(9))
        const factory = createRealGroupFactory(createLedgerEntrySlot, {
          committerIdentity: identity,
          hub: { genesisKey: genesis.publicKey, initialControllerKey: null },
        })
        const real = await factory(2, 'peer4-http')
        let parent = real.committer.handle
        const chainBytes = deriveChainID(genesis.publicKey)
        const chainID = toB64U(chainBytes)
        const root = await readHubEpochKey(parent)
        const commitTag = toB64U(new Uint8Array(32).fill(11))
        const topicID = deriveBoundTopicID({ chainID: chainBytes, tag: commitTag })
        const signedGenesis = signHubStatement({
          secretKey: genesis.secretKey,
          statement: {
            kind: 'genesis',
            chainID: chainBytes,
            rootEpoch: root.epoch,
            rootKey: root.publicKey,
            rendezvousKey: genesis.publicKey,
            initialControllerKey: null,
            commitTag,
            rendezvousTag: toB64U(new Uint8Array(32).fill(12)),
          },
        })
        expect(
          await client.registerChain({
            genesisKey: toB64(genesis.publicKey),
            genesis: toB64(encodeSignedHubStatement(signedGenesis)),
          }),
        ).toEqual({ chainID })
        const proof = await signHubProofForHandle({
          handle: parent,
          audience: hubIdentity.id,
          requesterDID: identity.longForm,
          chainID: chainBytes,
          issuedAt: Math.floor(Date.now() / 1000),
        })
        await expect(
          client.proveChain({ proof: toB64(encodeSignedHubStatement(proof.signed)) }),
        ).resolves.toMatchObject({ live: true })
        const stranger = randomIdentity()
        const alienProof = await signHubProofForHandle({
          handle: parent,
          audience: hubIdentity.id,
          requesterDID: stranger.id,
          chainID: chainBytes,
          issuedAt: Math.floor(Date.now() / 1000),
        })
        await expect(
          client.proveChain({ proof: toB64(encodeSignedHubStatement(alienProof.signed)) }),
        ).rejects.toMatchObject({ code: 'HUB_INVALID_STATEMENT' })
        await client.subscribe({ topicID })
        const shortClient = connect(undefined)
        await shortClient.subscribe({ topicID })
        expect(seen.every((did) => did === identity.id)).toBe(true)
        let expectedHead: string | null = null
        for (const [index, delegated] of [true, false].entries()) {
          const member = real.members[index]
          if (member == null) throw new Error('Missing member')
          const leafIndex = parent.findMemberLeafIndex(member.identity.id)
          if (leafIndex == null) throw new Error('Missing leaf')
          const { newGroup: child } = await removeMember({ identity, group: parent, leafIndex })
          const parentProof = await signHubProofForHandle({
            handle: parent,
            audience: hubIdentity.id,
            requesterDID: identity.longForm,
            chainID: chainBytes,
            issuedAt: Math.floor(Date.now() / 1000),
          })
          await client.proveChain({ proof: toB64(encodeSignedHubStatement(parentProof.signed)) })
          const signer = createRotationSigner({ parent, child })
          const rotation = await signer.signRotation({
            chainID: chainBytes,
            committerDID: identity.longForm,
            commitTopic: topicID,
            expectedHead,
            publishID: `peer4-${index}`,
          })
          const delegate = hubKeyPairFromSeed(new Uint8Array(32).fill(14))
          const delegation = await signHubDelegationForHandle({
            handle: parent,
            chainID: chainBytes,
            delegateKey: delegate.publicKey,
            requesterDID: identity.longForm,
            notAfter: Math.floor(Date.now() / 1000) + 60,
            nonce: new Uint8Array(32).fill(index + 1),
          })
          const delegatedRotation = delegated
            ? signHubStatement({
                secretKey: delegate.secretKey,
                statement: decodeHubStatement(rotation.signed.statement),
              })
            : rotation.signed
          const published = await client.publish({
            topicID,
            payload: new Uint8Array([1]),
            publishID: `peer4-${index}`,
            expectedHead,
            rotation: toB64(encodeSignedHubStatement(delegatedRotation)),
            ...(delegated
              ? { delegation: toB64(encodeSignedHubStatement(delegation.signed)) }
              : {}),
          })
          expect(published.sequenceID).toEqual(expect.any(String))
          expectedHead = published.sequenceID
          signer.close()
          parent = child
        }
      } finally {
        await Promise.all(clients.map((client) => client.dispose()))
        await Promise.all(transports.map((transport) => transport.dispose()))
        await server.dispose()
        await db.close()
      }
    })
  }
}

test('one peer:4 device shares its subscription quota across long and short issuers', async () => {
  const identity = await deviceIdentity()
  if (identity.longForm == null) throw new Error('Missing long form')
  const hubIdentity = randomIdentity()
  const db = new HozonDB({ adapter: new NodeSQLiteAdapter({ database: ':memory:' }) })
  const issuers: Array<unknown> = []
  const authorised: Array<string> = []
  const { server } = await composeHubServer({
    db,
    identity: hubIdentity,
    port: 0,
    hostname: '127.0.0.1',
    purge: false,
    store: { maxSubscriptionsPerDID: 1 },
    onInvocation: ({ message }) => {
      issuers.push(message.payload.iss)
    },
    authorize: ({ did }) => {
      authorised.push(did)
      return true
    },
  })
  let shortClient: Client<HubProtocol> | undefined
  let shortTransport: ClientTransport<HubProtocol> | undefined
  let client: Client<HubProtocol> | undefined
  let transport: ClientTransport<HubProtocol> | undefined
  try {
    await server.listen()
    transport = new ClientTransport<HubProtocol>({ url: `${server.url}/hub` })
    client = new Client<HubProtocol>({ identity, transport, serverID: hubIdentity.id })
    const firstTopic = toB64U(new Uint8Array(32).fill(25))
    const secondTopic = toB64U(new Uint8Array(32).fill(26))
    await client.request('hub/v1/subscribe', { param: { topicID: firstTopic } })
    shortTransport = new ClientTransport<HubProtocol>({ url: `${server.url}/hub` })
    shortClient = new Client<HubProtocol>({
      identity,
      transport: shortTransport,
      serverID: hubIdentity.id,
      embedLongForm: false,
    })
    await expect(
      shortClient.request('hub/v1/subscribe', { param: { topicID: secondTopic } }),
    ).rejects.toThrow(`DID ${identity.id} exceeds the maximum of 1 subscriptions`)
    expect(issuers).toEqual([identity.longForm, identity.id])
    expect(authorised).toEqual([identity.id, identity.id])
  } finally {
    await shortClient?.dispose()
    await shortTransport?.dispose()
    await client?.dispose()
    await transport?.dispose()
    await server.dispose()
    await db.close()
  }
})

test('an unsubscribe carries no document once both sides know each other', async () => {
  const identity = await deviceIdentity()
  const hub = await deviceIdentity()
  const db = new HozonDB({ adapter: new NodeSQLiteAdapter({ database: ':memory:' }) })
  const { server } = await composeHubServer({
    db,
    identity: hub,
    signReply: isVerifiableHubProcedure,
    port: 0,
    hostname: '127.0.0.1',
    purge: false,
  })
  const requests: Array<number> = []
  const replies: Array<number> = []
  const connect = createHTTPHubClient({
    identity,
    serverID: hub.id,
    verifyReply: isVerifiableHubProcedure,
    fetch: async (url, init) => {
      if (typeof init?.body !== 'string') throw new Error('Expected a JSON body')
      requests.push(Buffer.byteLength(init.body))
      const response = await fetch(url, init)
      replies.push((await response.clone().arrayBuffer()).byteLength)
      return response
    },
  })
  try {
    await server.listen()
    const url = `${server.url}/hub`
    const param = { topicID: toB64U(new Uint8Array(32).fill(27)) }
    // Start the measured connection with an unsubscribe so its reply still carries the document.
    const setup = await connect(url)
    const client = await connect(url)
    try {
      for (let i = 0; i < 5; i++) {
        await (i === 0 ? setup : client).request('hub/v1/subscribe', { param })
        await expect(client.request('hub/v1/unsubscribe', { param })).resolves.toEqual({
          unsubscribed: true,
        })
      }
      for (const sizes of [requests, replies]) {
        expect(sizes).toHaveLength(10)
        const first = sizes[1]
        const last = sizes[9]
        if (first == null || last == null) throw new Error('Missing unsubscribe')
        expect(first - last).toBeGreaterThanOrEqual(6_000)
      }
    } finally {
      await setup.dispose()
      await client.dispose()
    }
  } finally {
    await server.dispose()
    await db.close()
  }
})
