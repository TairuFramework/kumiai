import {
  decodeSignedHubStatement,
  deriveBoundTopicID,
  deriveChainID,
  deriveNodeID,
  digestSignedHubStatement,
  encodeSignedHubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
} from '@kumiai/hub-chain'
import type { ChainNodeRecord, ChainRecord, HubStore, PublishParams } from '@kumiai/hub-protocol'
import { pathHead } from '@kumiai/hub-protocol'
import { fromB64U, toB64U } from '@sozai/codec'
import { describe, expect, test } from 'vitest'

import { hasHubReason } from './hub-error.js'

export type ChainConformanceStoreOptions = {
  now?: () => number
  maxDepth?: number
}

export type HubChainConformanceParams = {
  createStore(options?: ChainConformanceStoreOptions): HubStore | Promise<HubStore>
}

type ChainFixture = {
  chain: ChainRecord & { controllerKey: Uint8Array }
  root: ChainNodeRecord
  topicIDs: [string, string, string, string]
}

function fixture(seed = 1): ChainFixture {
  const genesisKey = hubKeyPairFromSeed(new Uint8Array(32).fill(seed))
  const key = hubKeyPairFromSeed(new Uint8Array(32).fill(seed + 1)).publicKey
  const rendezvousKey = hubKeyPairFromSeed(new Uint8Array(32).fill(seed + 2)).publicKey
  const controllerKey = hubKeyPairFromSeed(new Uint8Array(32).fill(seed + 3)).publicKey
  const chainID = deriveChainID(genesisKey.publicKey)
  const commitTag = toB64U(new Uint8Array(32).fill(4))
  const rendezvousTag = toB64U(new Uint8Array(32).fill(5))
  const topicIDs: [string, string, string, string] = [
    deriveBoundTopicID({ chainID, tag: commitTag }),
    deriveBoundTopicID({ chainID, tag: rendezvousTag }),
    deriveBoundTopicID({
      chainID,
      tag: toB64U(new Uint8Array(32).fill(6)),
    }),
    deriveBoundTopicID({
      chainID,
      tag: toB64U(new Uint8Array(32).fill(7)),
    }),
  ]
  const rootID = toB64U(deriveNodeID({ chainID, publicKey: key }))
  const chain: ChainRecord & { controllerKey: Uint8Array } = {
    chainID: toB64U(chainID),
    genesis: encodeSignedHubStatement(
      signHubStatement({
        statement: {
          kind: 'genesis',
          chainID,
          rootEpoch: 0,
          rootKey: key,
          rendezvousKey,
          initialControllerKey: controllerKey,
          commitTag,
          rendezvousTag,
        },
        secretKey: genesisKey.secretKey,
      }),
    ),
    genesisKey: genesisKey.publicKey,
    rendezvousKey,
    initialControllerKey: controllerKey,
    controllerKey,
    controllerSeq: 0,
    handoverCount: 0,
    version: 1,
    rootID,
    commitTopicID: topicIDs[0],
    rendezvousTopicID: topicIDs[1],
  }
  const root: ChainNodeRecord = {
    chainID: chain.chainID,
    nodeID: rootID,
    key,
    epoch: 0,
    parentID: null,
    committerDID: null,
    publishID: null,
    acceptedSeq: null,
    rotation: null,
    delegation: null,
    handover: null,
    handoverKey: null,
    state: 'live',
    adoptedChild: null,
  }
  return { chain, root, topicIDs }
}

const DID = 'did:key:alice'

type RotationFixtureParams = {
  chain: ChainRecord & { controllerKey: Uint8Array }
  parent: ChainNodeRecord
  seed?: number
  expectedHead?: string | null
  delegationNonce?: string | null
  handoverKey?: Uint8Array
}

function rotationFixture({
  chain,
  parent,
  seed = 20,
  expectedHead = parent.acceptedSeq,
  delegationNonce = null,
  handoverKey,
}: RotationFixtureParams): PublishParams & {
  chain: Extract<NonNullable<PublishParams['chain']>, { kind: 'rotation' }>
} {
  const key = hubKeyPairFromSeed(new Uint8Array(32).fill(seed))
  const publishID = crypto.randomUUID()
  const handover =
    handoverKey == null
      ? null
      : encodeSignedHubStatement(
          signHubStatement({
            statement: {
              kind: 'controllerHandover',
              chainID: fromB64U(chain.chainID),
              epoch: parent.epoch,
              controllerKey: handoverKey,
              index: 1,
            },
            secretKey: key.secretKey,
          }),
        )
  const rotation = encodeSignedHubStatement(
    signHubStatement({
      statement: {
        kind: 'rotation',
        chainID: fromB64U(chain.chainID),
        parent: fromB64U(parent.nodeID),
        epoch: parent.epoch + 1,
        childKey: key.publicKey,
        committerDID: DID,
        commitTopic: chain.commitTopicID,
        expectedHead,
        publishID,
        handover:
          handover == null ? null : digestSignedHubStatement(decodeSignedHubStatement(handover)),
      },
      secretKey: key.secretKey,
    }),
  )
  return {
    senderDID: DID,
    topicID: chain.commitTopicID,
    payload: rotation,
    publishID,
    expectedHead,
    chain: {
      kind: 'rotation',
      chainID: chain.chainID,
      parentID: parent.nodeID,
      delegationNonce,
      child: {
        chainID: chain.chainID,
        nodeID: toB64U(
          deriveNodeID({ chainID: fromB64U(chain.chainID), publicKey: key.publicKey }),
        ),
        parentID: parent.nodeID,
        epoch: parent.epoch + 1,
        key: key.publicKey,
        committerDID: DID,
        publishID,
        acceptedSeq: null,
        rotation,
        delegation:
          delegationNonce == null
            ? null
            : encodeSignedHubStatement(
                signHubStatement({
                  statement: {
                    kind: 'delegation',
                    chainID: fromB64U(chain.chainID),
                    parent: fromB64U(parent.nodeID),
                    delegateKey: key.publicKey,
                    requesterDID: DID,
                    notAfter: 1800000060,
                    nonce: key.publicKey,
                  },
                  secretKey: key.secretKey,
                }),
              ),
        handover,
        handoverKey: handoverKey ?? null,
        state: 'live',
        adoptedChild: null,
      },
    },
  }
}

type AdoptFixtureParams = {
  childID?: string
  seq?: number
  controllerKey?: Uint8Array
  parentID?: string
}

async function expectation({
  store,
  chainID,
  did,
}: {
  store: HubStore
  chainID: string
  did: string
}) {
  const [version, proof] = await Promise.all([
    store.getChainVersion({ chainID }),
    store.getProof({ chainID, did }),
  ])
  if (version == null || proof == null) throw new Error('Missing reader authority')
  return { version, proof: { did, revision: proof.revision } }
}

export function testHubChainConformance({ createStore }: HubChainConformanceParams): void {
  describe('HubStore chain conformance', () => {
    async function setup(options?: ChainConformanceStoreOptions) {
      const store = await createStore(options)
      const data = fixture()
      await store.registerChain(data)
      const proof = { chainID: data.chain.chainID, did: DID, nodeID: data.root.nodeID }
      await store.recordProof(proof)
      const rotation = rotationFixture({ chain: data.chain, parent: data.root })
      const adopt = ({
        childID = rotation.chain.child.nodeID,
        seq = 1,
        controllerKey = data.chain.controllerKey,
        parentID = data.root.nodeID,
      }: AdoptFixtureParams = {}) => {
        return store.adoptByController({
          chainID: data.chain.chainID,
          parentID,
          childID,
          seq,
          controllerKey,
        })
      }
      const node = (nodeID: string) => store.getNode({ chainID: data.chain.chainID, nodeID })
      return { store, ...data, proof, rotation, adopt, node }
    }

    async function readSetup(options?: ChainConformanceStoreOptions) {
      const data = await setup(options)
      const { store, chain, root, topicIDs } = data
      const topicID = topicIDs[2]
      await store.bindTopics({ chainID: chain.chainID, did: DID, topicIDs: [topicID] })
      for (const topic of [topicID, chain.commitTopicID]) {
        await store.subscribe({
          subscriberDID: DID,
          topicID: topic,
          chain: { chainID: chain.chainID, kind: topic === topicID ? 'member' : 'commit' },
        })
      }
      const publish = async (nodeID: string) => {
        const did = `did:key:writer-${nodeID}`
        if ((await store.getProof({ chainID: chain.chainID, did })) == null) {
          await store.recordProof({ chainID: chain.chainID, did, nodeID })
        }
        return await store.publish({
          senderDID: did,
          topicID,
          payload: new Uint8Array([1]),
          retain: 'log',
          chain: { chainID: chain.chainID, kind: 'member', nodeID },
        })
      }
      const read = async ({ did, node }: { did: string; node?: string }) => ({
        chainID: chain.chainID,
        ...(node == null ? {} : { node }),
        expect: await expectation({ store, chainID: chain.chainID, did }),
      })
      let readerIndex = 0
      const makeReader = async (nodeID = root.nodeID, initialNode = root.nodeID) => {
        const did = initialNode === root.nodeID ? DID : `did:key:reader-${readerIndex++}`
        const chainID = chain.chainID
        await store.recordProof({ chainID, did, nodeID: initialNode })
        await store.recordProof({ chainID, did, nodeID })
        await store.subscribe({ subscriberDID: did, topicID, chain: { chainID, kind: 'member' } })
        await store.subscribe({
          subscriberDID: did,
          topicID: chain.commitTopicID,
          chain: { chainID, kind: 'commit' },
        })
        return { subscriberDID: did, read: await read({ did }) }
      }
      return { ...data, topicID, publish, makeReader, read }
    }

    test('bound member head mismatch does not disclose an unproved head', async () => {
      const { store, chain, root, topicID, publish, read, rotation } = await readSetup()
      const visible = await publish(root.nodeID)
      await store.publish(rotation)
      const hidden = await publish(rotation.chain.child.nodeID)
      const page = await store.fetchTopic({
        subscriberDID: DID,
        topicID,
        read: await read({ did: DID }),
      })
      expect(page.head).toBe(visible.sequenceID)
      expect(page.messages.map((message) => message.sequenceID)).toEqual([visible.sequenceID])
      for (const expectedHead of [null, visible.sequenceID]) {
        const result = store.publish({
          senderDID: DID,
          topicID,
          payload: new Uint8Array([2]),
          retain: 'log',
          expectedHead,
          chain: { chainID: chain.chainID, kind: 'member', nodeID: root.nodeID },
        })
        await expect(result).rejects.toSatisfy(hasHubReason('HEAD_MISMATCH'))
        await expect(result).rejects.toMatchObject({ message: 'Head mismatch' })
        await expect(result).rejects.not.toThrow(hidden.sequenceID)
      }
    })

    test('bound commit head mismatch does not disclose an unproved head', async () => {
      const store = await createStore()
      const { chain, root } = fixture()
      await store.registerChain({ chain, root })
      const hidden = await store.publish(
        rotationFixture({ chain, parent: root, delegationNonce: 'first-delegation' }),
      )
      expect(await store.getProof({ chainID: chain.chainID, did: DID })).toBeNull()
      const result = store.publish(
        rotationFixture({ chain, parent: root, seed: 21, delegationNonce: 'second-delegation' }),
      )
      await expect(result).rejects.toSatisfy(hasHubReason('HEAD_MISMATCH'))
      await expect(result).rejects.toMatchObject({ message: 'Head mismatch' })
      await expect(result).rejects.not.toThrow(hidden.sequenceID)
    })

    test.each(['member', 'commit'] as const)(
      'exact possession before pagination and metadata (%s)',
      async (kind) => {
        const { store, chain, root, topicID: memberTopic, publish, read, adopt } = await readSetup()
        const chainID = chain.chainID
        const nodes = [root]
        const memberFrames: Array<string> = []
        const commitFrames: Array<string> = []
        let parent = root
        for (let index = 0; index < 8; index++) {
          await store.recordProof({ chainID, did: DID, nodeID: parent.nodeID })
          memberFrames.push((await publish(parent.nodeID)).sequenceID)
          const rotation = rotationFixture({ chain, parent, seed: 40 + index })
          const accepted = await store.publish(rotation)
          commitFrames.push(accepted.sequenceID)
          parent = { ...rotation.chain.child, acceptedSeq: accepted.sequenceID }
          nodes.push(parent)
        }
        const N1 = root.nodeID
        const N8 = nodes[7]?.nodeID
        if (N8 == null) throw new Error('Missing eighth node')
        const topicID = kind === 'member' ? memberTopic : chain.commitTopicID
        const ids = kind === 'member' ? memberFrames : commitFrames
        for (const reverse of [false, true]) {
          const did = `did:key:exact-${reverse}`
          await store.subscribe({ subscriberDID: did, topicID, chain: { chainID, kind } })
          for (const nodeID of reverse ? [N8, N1, N8, N1] : [N1, N8, N1, N8])
            await store.recordProof({ chainID, did, nodeID })
          const params = {
            subscriberDID: did,
            topicID,
            requireBound: chainID,
            read: await read({ did }),
          }
          const union = await store.fetchTopic(params)
          expect(union.messages.map((message) => message.nodeID)).toEqual([N1, N8])
          expect(union).toMatchObject({ head: ids[7], oldest: ids[0], gap: false })
          const summary = await store.getProof({ chainID, did })
          const exact = { ...params, read: await read({ did, node: N1 }) }
          const atN1 = await store.fetchTopic(exact)
          expect(atN1.messages.map((message) => message.nodeID)).toEqual([N1])
          expect(atN1).toMatchObject({ head: ids[0], oldest: ids[0], gap: false })
          const atN8 = await store.fetchTopic({
            ...params,
            read: await read({ did, node: N8 }),
          })
          expect(atN8.messages.map((message) => message.nodeID)).toEqual([N8])
          expect(atN8).toMatchObject({ head: ids[7], oldest: ids[7], gap: false })
          expect(await store.getProof({ chainID, did })).toEqual(summary)
          for (const after of [ids[0], ids[3], ids[6]]) {
            const page = await store.fetchTopic({ ...params, after, limit: 1 })
            expect(page.messages.map((message) => message.nodeID)).toEqual([N8])
            expect(page.oldest).toBe(ids[0])
          }
          await store.trim({ topicID, before: ids[0] ?? '' })
          expect((await store.fetchTopic(params)).gap).toBe(false)
        }
        const childOnly = 'did:key:welcome-only'
        await store.recordProof({ chainID, did: childOnly, nodeID: parent.nodeID })
        await store.subscribe({
          subscriberDID: childOnly,
          topicID: chain.commitTopicID,
          chain: { chainID, kind: 'commit' },
        })
        expect(
          await store.fetchTopic({
            subscriberDID: childOnly,
            topicID: chain.commitTopicID,
            read: await read({ did: childOnly }),
          }),
        ).toEqual({ messages: [], head: null, oldest: null, gap: false })
        expect((await store.getChain({ chainID, nodes: [parent.nodeID] }))?.nodes?.[0]?.head).toBe(
          commitFrames[7],
        )
        const did = 'did:key:exact-false'
        const params = {
          subscriberDID: did,
          topicID,
          requireBound: chainID,
          read: await read({ did }),
        }
        await adopt({ parentID: root.nodeID, childID: nodes[1]?.nodeID })
        const renewed = { ...params, read: await read({ did }) }
        expect((await store.fetchTopic(renewed)).messages.map((message) => message.nodeID)).toEqual(
          [N1, N8],
        )
        await store.trim({ topicID, before: ids[1] ?? '' })
        const removedN1 = await store.fetchTopic({
          ...renewed,
          read: await read({ did, node: N1 }),
        })
        expect(removedN1).toEqual({ messages: [], head: ids[0], oldest: null, gap: true })
        const retainedN8 = await store.fetchTopic({
          ...renewed,
          read: await read({ did, node: N8 }),
        })
        expect(retainedN8.messages.map((message) => message.nodeID)).toEqual([N8])
        expect(retainedN8).toMatchObject({ head: ids[7], oldest: ids[7], gap: false })
        await store.trim({ topicID, before: '999999999999' })
        expect(await store.fetchTopic(renewed)).toEqual({
          messages: [],
          head: ids[7],
          oldest: null,
          gap: true,
        })
        for (const [node, head, gap] of [
          [N1, ids[0], false],
          [N8, ids[7], true],
        ] as const) {
          expect(
            await store.fetchTopic({
              ...renewed,
              after: ids[0],
              read: await read({ did, node }),
            }),
          ).toEqual({ messages: [], head, oldest: null, gap })
        }
        expect((await store.fetchTopic({ ...renewed, after: ids[7] })).gap).toBe(false)
        expect((await store.fetchTopic({ ...renewed, after: ids[0] })).gap).toBe(true)
      },
    )

    test('matching guards retain exact possession and rendezvous limits', async () => {
      const { store, chain, root, rotation, topicID, read, publish } = await readSetup()
      const chainID = chain.chainID
      const installedNode = root.nodeID
      await publish(installedNode)
      await store.publish(rotation)
      await publish(rotation.chain.child.nodeID)
      const params = {
        subscriberDID: DID,
        topicID,
        requireBound: chainID,
        read: await read({ did: DID, node: installedNode }),
      }
      const memberFrames = (await store.fetchTopic(params)).messages
      expect(memberFrames.map((frame) => frame.nodeID)).toEqual([installedNode])
      for (const guardedTopic of ['absent', topicID]) {
        const requireBound = guardedTopic === topicID ? 'different-chain' : chainID
        await expect(
          store.fetchTopic({ ...params, topicID: guardedTopic, requireBound }),
        ).rejects.toSatisfy(hasHubReason('TOPIC_NOT_BOUND'))
        await expect(
          store.subscribe({
            subscriberDID: DID,
            topicID: guardedTopic,
            requireBound,
            chain: { chainID, kind: 'member' },
          }),
        ).rejects.toSatisfy(hasHubReason('TOPIC_NOT_BOUND'))
      }
      await expect(
        store.fetchTopic({ subscriberDID: DID, topicID, requireBound: chainID }),
      ).rejects.toSatisfy(hasHubReason('PROOF_REQUIRED'))
      await store.unsubscribe({ subscriberDID: DID, topicID })
      await expect(store.fetchTopic(params)).rejects.toSatisfy(hasHubReason('NOT_SUBSCRIBED'))
      const did = 'did:key:rendezvous-only'
      await store.recordRendezvousProof({ chainID, did })
      const expectRead = await expectation({ store, chainID, did })
      await store.subscribe({
        subscriberDID: did,
        topicID: chain.rendezvousTopicID,
        requireBound: chainID,
        chain: { chainID, kind: 'rendezvous' },
      })
      await expect(
        store.fetchTopic({
          subscriberDID: did,
          topicID: chain.rendezvousTopicID,
          requireBound: chainID,
          read: { chainID, expect: expectRead },
        }),
      ).resolves.toMatchObject({ gap: false })
      await expect(
        store.fetchTopic({
          subscriberDID: did,
          topicID: chain.commitTopicID,
          requireBound: chainID,
          liveHead: { chainID, node: root.nodeID, expect: expectRead },
        }),
      ).resolves.toMatchObject({ messages: [] })
      const rOnlyCommitError = await store
        .fetchTopic({
          subscriberDID: did,
          topicID: chain.commitTopicID,
          requireBound: chainID,
          read: { chainID, expect: expectRead },
        })
        .catch((error: unknown) => error)
      expect(rOnlyCommitError).toSatisfy(hasHubReason('PROOF_REQUIRED'))
    })

    test('stale revision, version, identity, binding and subscription fail closed', async () => {
      const { store, chain, root, rotation, topicID, read, publish } = await readSetup()
      const chainID = chain.chainID
      await store.publish(rotation)
      await publish(root.nodeID)
      const params = { subscriberDID: DID, topicID, read: await read({ did: DID }) }
      await store.recordProof({ chainID, did: DID, nodeID: root.nodeID })
      await expect(store.fetchTopic(params)).resolves.toMatchObject({ gap: false })
      await store.recordProof({ chainID, did: DID, nodeID: rotation.chain.child.nodeID })
      await store.recordProof({ chainID, did: DID, nodeID: root.nodeID })
      await expect(store.fetchTopic(params)).rejects.toSatisfy(hasHubReason('STALE_VIEW'))
      const fresh = await read({ did: DID })
      await expect(
        store.fetchTopic({
          ...params,
          read: {
            ...fresh,
            expect: { ...fresh.expect, proof: { ...fresh.expect.proof, did: 'did:key:other' } },
          },
        }),
      ).rejects.toSatisfy(hasHubReason('STALE_VIEW'))
      await expect(
        store.fetchTopic({ ...params, read: fresh, expectedBinding: { chainID, kind: 'commit' } }),
      ).rejects.toSatisfy(hasHubReason('STALE_VIEW'))
      const summary = await store.getProof({ chainID, did: DID })
      await expect(
        store.fetchTopic({ ...params, read: { ...fresh, node: 'unknown-without-proof' } }),
      ).rejects.toSatisfy(hasHubReason('PROOF_REQUIRED'))
      expect(await store.getProof({ chainID, did: DID })).toEqual(summary)
      await expect(store.fetchTopic({ subscriberDID: DID, topicID })).rejects.toSatisfy(
        hasHubReason('PROOF_REQUIRED'),
      )
      await store.unsubscribe({ subscriberDID: DID, topicID })
      await expect(store.fetchTopic({ ...params, read: fresh })).rejects.toSatisfy(
        hasHubReason('NOT_SUBSCRIBED'),
      )
    })

    test('pending rejects a same-chain stale version without deleting deliveries', async () => {
      const { store, chain, root, rotation, topicID, publish, read } = await readSetup()
      const chainID = chain.chainID
      const did = 'did:key:pending-version'
      await store.recordProof({ chainID, did, nodeID: root.nodeID })
      await store.subscribe({ subscriberDID: did, topicID, chain: { chainID, kind: 'member' } })
      const ids = [(await publish(root.nodeID)).sequenceID, (await publish(root.nodeID)).sequenceID]
      const params = { recipientDID: did, chainID, limit: 50, expect: (await read({ did })).expect }
      const before = await store.fetchPending(params)
      expect(before.messages.map((message) => message.sequenceID)).toEqual(ids)
      const summary = await store.getProof({ chainID, did })
      const mailbox = await store.fetch({ recipientDID: did })
      await store.publish(rotation)
      expect(await store.getProof({ chainID, did })).toEqual(summary)
      expect(await store.getChainVersion({ chainID })).toBeGreaterThan(params.expect.version)
      await expect(store.fetchPending(params)).rejects.toSatisfy(hasHubReason('STALE_VIEW'))
      expect(await store.fetch({ recipientDID: did })).toEqual(mailbox)
      const after = await store.fetchPending({ ...params, expect: (await read({ did })).expect })
      expect(after.messages).toEqual(before.messages)
      expect(after.cursor).toBe(before.cursor)
      expect(after.hasMore).toBe(before.hasMore)
      expect(after.scannedThrough).toBeTypeOf('string')
    })

    test('pending pages filter before limit and hasMore', async () => {
      const { store, chain, root, rotation, topicID, publish, read } = await readSetup()
      const chainID = chain.chainID
      const did = 'did:key:pending-exact'
      for (const [topic, kind] of [
        [topicID, 'member'],
        [chain.commitTopicID, 'commit'],
        [chain.rendezvousTopicID, 'rendezvous'],
      ] as const)
        await store.subscribe({ subscriberDID: did, topicID: topic, chain: { chainID, kind } })
      const olderHeld = (await publish(root.nodeID)).sequenceID
      await store.publish(rotation)
      for (let index = 0; index < 110; index++) await publish(root.nodeID)
      const R = await store.publish({
        senderDID: DID,
        topicID: chain.rendezvousTopicID,
        payload: new Uint8Array([1]),
        chain: { chainID, kind: 'rendezvous' },
      })
      const child = rotation.chain.child.nodeID
      const readable1 = (await publish(child)).sequenceID
      await publish(root.nodeID)
      const readable2 = (await publish(child)).sequenceID
      const readable3 = (await publish(child)).sequenceID
      const heldInput = { recipientDID: did, chainID, limit: 2 }
      await expect(
        store.fetchPending({
          ...heldInput,
          expect: {
            version: (await store.getChainVersion({ chainID })) ?? 0,
            proof: { did, revision: 0 },
          },
        }),
      ).rejects.toSatisfy(hasHubReason('STALE_VIEW'))
      await store.recordRendezvousProof({ chainID, did })
      expect(
        (
          await store.fetchPending({ ...heldInput, expect: (await read({ did })).expect })
        ).messages.map((message) => message.sequenceID),
      ).toEqual([R.sequenceID])
      await store.recordProof({ chainID, did, nodeID: child })
      await store.ack({ recipientDID: did, sequenceIDs: [R.sequenceID] })
      const params = { ...heldInput, expect: (await read({ did })).expect }
      const first = await store.fetchPending(params)
      expect(first.messages.map((message) => message.sequenceID)).toEqual([readable1, readable2])
      expect(first).toMatchObject({ cursor: readable2, hasMore: true })
      const inclusive = await store.fetchPending({ ...params, from: readable2 })
      expect(inclusive.messages.map((message) => message.sequenceID)).toEqual([
        readable2,
        readable3,
      ])
      expect(inclusive.hasMore ?? false).toBe(false)
      await expect(
        store.fetchPending({
          ...params,
          expect: { ...params.expect, proof: { ...params.expect.proof, did: DID } },
        }),
      ).rejects.toSatisfy(hasHubReason('STALE_VIEW'))
      await store.recordProof({ chainID, did, nodeID: root.nodeID })
      await expect(store.fetchPending(params)).rejects.toSatisfy(hasHubReason('STALE_VIEW'))
      const released = await store.fetchPending({
        ...params,
        limit: 200,
        expect: (await read({ did })).expect,
      })
      expect(released.messages.map((message) => message.sequenceID)).toContain(olderHeld)
      expect(
        (await store.fetch({ recipientDID: did })).messages.map((message) => message.sequenceID),
      ).toContain(olderHeld)
      await store.unsubscribe({ subscriberDID: did, topicID })
      const remaining = await store.fetchPending({
        ...params,
        limit: 200,
        expect: (await read({ did })).expect,
      })
      expect(remaining.messages.every((message) => message.topicID !== topicID)).toBe(true)
    }, 60_000)

    test.each(['witness', 'controller'] as const)(
      'proved parent retains winning sibling without reproof (%s)',
      async (adoption) => {
        const { store, chain, root, rotation, adopt, read, topicID, publish } = await readSetup()
        const chainID = chain.chainID
        const first = await store.publish(rotation)
        const sibling = rotationFixture({
          chain,
          parent: root,
          seed: 21,
          expectedHead: first.sequenceID,
        })
        const second = await store.publish(sibling)
        const atA = await publish(rotation.chain.child.nodeID)
        const atB = await publish(sibling.chain.child.nodeID)
        const atP = await publish(root.nodeID)
        for (const [did, possessed] of [
          ['did:key:parent-reader', [root.nodeID]],
          ['did:key:child-reader', [rotation.chain.child.nodeID]],
          ['did:key:same-epoch-reader', [rotation.chain.child.nodeID, sibling.chain.child.nodeID]],
        ] as const) {
          for (const nodeID of possessed) await store.recordProof({ chainID, did, nodeID })
          for (const [topic, kind] of [
            [chain.commitTopicID, 'commit'],
            [topicID, 'member'],
          ] as const)
            await store.subscribe({ subscriberDID: did, topicID: topic, chain: { chainID, kind } })
        }
        const did = 'did:key:parent-reader'
        const before = await store.getProof({ chainID, did })
        if (adoption === 'controller') await adopt({ childID: sibling.chain.child.nodeID })
        else {
          await store.recordProof({
            chainID,
            did: 'did:key:independent-witness',
            nodeID: root.nodeID,
          })
          await store.recordProof({
            chainID,
            did: 'did:key:independent-witness',
            nodeID: sibling.chain.child.nodeID,
          })
        }
        expect(await store.getProof({ chainID, did })).toEqual(before)
        const parent = await store.fetchTopic({
          subscriberDID: did,
          topicID: chain.commitTopicID,
          read: await read({ did }),
        })
        expect(parent.messages.map((message) => message.sequenceID)).toEqual([
          first.sequenceID,
          second.sequenceID,
        ])
        expect(parent.head).toBe(second.sequenceID)
        expect(
          (
            await store.fetchTopic({ subscriberDID: did, topicID, read: await read({ did }) })
          ).messages.map((message) => message.sequenceID),
        ).toEqual([atP.sequenceID])
        const childDID = 'did:key:child-reader'
        expect(
          await store.fetchTopic({
            subscriberDID: childDID,
            topicID: chain.commitTopicID,
            read: await read({ did: childDID }),
          }),
        ).toEqual({ messages: [], head: null, oldest: null, gap: false })
        expect(
          (
            await store.fetchTopic({
              subscriberDID: childDID,
              topicID,
              read: await read({ did: childDID }),
            })
          ).messages.map((message) => message.sequenceID),
        ).toEqual([atA.sequenceID])
        const sameDID = 'did:key:same-epoch-reader'
        expect(
          (
            await store.fetchTopic({
              subscriberDID: sameDID,
              topicID,
              read: await read({ did: sameDID }),
            })
          ).messages.map((message) => message.sequenceID),
        ).toEqual([atA.sequenceID, atB.sequenceID])
        const foreign = fixture(30)
        await store.registerChain(foreign)
        await store.recordProof({
          chainID: foreign.chain.chainID,
          did,
          nodeID: foreign.root.nodeID,
        })
        await expect(
          store.fetchTopic({
            subscriberDID: did,
            topicID,
            read: {
              chainID: foreign.chain.chainID,
              expect: await expectation({ store, chainID: foreign.chain.chainID, did }),
            },
          }),
        ).rejects.toSatisfy(hasHubReason('STALE_VIEW'))
      },
    )

    test.each(['trim', 'depth', 'purge', 'unsubscribe'] as const)(
      'pending proof releases only surviving rows after %s',
      async (removal) => {
        const { store, chain, root, rotation, topicID, publish, read } = await readSetup({
          maxDepth: removal === 'depth' ? 1 : 1000,
        })
        const chainID = chain.chainID
        await store.publish(rotation)
        const did = 'did:key:held-recipient'
        const otherDID = 'did:key:other-recipient'
        await store.recordProof({ chainID, did, nodeID: rotation.chain.child.nodeID })
        for (const subscriberDID of [did, otherDID])
          await store.subscribe({ subscriberDID, topicID, chain: { chainID, kind: 'member' } })
        const removed = await publish(root.nodeID)
        const mailbox = await store.publish({
          senderDID: DID,
          topicID,
          payload: new Uint8Array([1]),
          chain: { chainID, kind: 'member', nodeID: root.nodeID },
        })
        await publish(rotation.chain.child.nodeID)
        if (removal === 'trim') await store.trim({ topicID, before: '999999999999' })
        if (removal === 'purge') await store.purge({ olderThan: 0 })
        if (removal === 'unsubscribe') await store.unsubscribe({ subscriberDID: did, topicID })
        await store.recordProof({ chainID, did, nodeID: root.nodeID })
        const released = await store.fetchPending({
          recipientDID: did,
          chainID,
          expect: (await read({ did })).expect,
          limit: 50,
        })
        expect(released.messages.map((message) => message.sequenceID)).not.toContain(
          removed.sequenceID,
        )
        if (removal === 'trim' || removal === 'depth')
          expect(released.messages.map((message) => message.sequenceID)).toContain(
            mailbox.sequenceID,
          )
        else expect(released.messages).toEqual([])
        if (removal === 'unsubscribe')
          expect(
            (await store.fetch({ recipientDID: otherDID })).messages.map(
              (message) => message.sequenceID,
            ),
          ).toContain(mailbox.sequenceID)
      },
    )

    test('records cumulative authority with distinct-event revisions', async () => {
      const { store, chain, root, rotation, adopt } = await setup()
      const chainID = chain.chainID
      const did = 'did:key:cumulative'
      const input = { chainID, did }
      expect(await store.getProof(input)).toBeNull()
      await store.recordRendezvousProof(input)
      const afterR = await store.getProof(input)
      expect(afterR).toEqual({ chainID, did, epochProven: false, rendezvous: true, revision: 1 })
      await store.recordRendezvousProof(input)
      expect(await store.getProof(input)).toEqual(afterR)
      await store.recordProof({ ...input, nodeID: root.nodeID })
      const afterP = await store.getProof(input)
      expect(afterP).toEqual({ chainID, did, epochProven: true, rendezvous: true, revision: 2 })
      await store.recordProof({ ...input, nodeID: root.nodeID })
      expect(await store.getProof(input)).toEqual(afterP)
      const first = await store.publish(rotation)
      const sibling = rotationFixture({
        chain,
        parent: root,
        seed: 21,
        expectedHead: first.sequenceID,
      })
      await store.publish(sibling)
      await store.recordProof({ ...input, nodeID: rotation.chain.child.nodeID })
      const afterC = await store.getProof(input)
      expect(afterC).toMatchObject({ revision: 3 })
      await store.recordProof({ ...input, nodeID: root.nodeID })
      expect(await store.getProof(input)).toEqual(afterC)
      const beforeAdoption = await store.getProof(input)
      const parent = { ...rotation.chain.child, acceptedSeq: first.sequenceID }
      const grandchild = rotationFixture({
        chain,
        parent,
        seed: 22,
        delegationNonce: crypto.randomUUID(),
      })
      await store.publish(grandchild)
      await adopt({ parentID: parent.nodeID, childID: grandchild.chain.child.nodeID })
      expect(await store.getProof(input)).toEqual(beforeAdoption)
      const reply = await store.recordProof({ ...input, nodeID: sibling.chain.child.nodeID })
      expect(reply.node).toBe(sibling.chain.child.nodeID)
      expect(reply.live).toBe(false)
      expect(await store.getProof(input)).toMatchObject({ revision: 4 })
      const reverse = { chainID, did: 'did:key:reverse' }
      await store.recordProof({ ...reverse, nodeID: rotation.chain.child.nodeID })
      await store.recordProof({ ...reverse, nodeID: root.nodeID })
      await store.recordProof({ ...reverse, nodeID: rotation.chain.child.nodeID })
      expect(await store.getProof(reverse)).toEqual({
        ...reverse,
        epochProven: true,
        rendezvous: false,
        revision: 2,
      })
    })

    test('witnesses use history before the incoming proof', async () => {
      const { store, chain, root, rotation, proof, node } = await setup()
      await store.publish(rotation)
      const childID = rotation.chain.child.nodeID
      await store.recordProof({ ...proof, nodeID: childID })
      expect(await node(root.nodeID)).toMatchObject({ state: 'live', adoptedChild: null })
      const did = 'did:key:child-first'
      await store.recordProof({ ...proof, did, nodeID: childID })
      expect(await node(root.nodeID)).toMatchObject({ state: 'live', adoptedChild: null })
      await store.recordProof({ ...proof, did })
      const before = await store.getProof({ chainID: chain.chainID, did })
      const version = await store.getChainVersion({ chainID: chain.chainID })
      await store.recordProof({ ...proof, did, nodeID: childID })
      expect(await node(root.nodeID)).toMatchObject({ state: 'superseded', adoptedChild: childID })
      expect(await node(childID)).toMatchObject({ state: 'live' })
      expect(await store.getProof({ chainID: chain.chainID, did })).toEqual(before)
      expect(await store.getChainVersion({ chainID: chain.chainID })).toBe((version ?? 0) + 1)
    })

    test('fetchTopic projects each child’s transition onto its own rotation frame', async () => {
      const { store, chain, root, rotation, makeReader } = await readSetup()
      const first = await store.publish(rotation)
      const sibling = rotationFixture({
        chain,
        parent: root,
        seed: 21,
        expectedHead: first.sequenceID,
      })
      await store.publish(sibling)
      const child = rotationFixture({
        chain,
        parent: { ...rotation.chain.child, acceptedSeq: first.sequenceID },
        seed: 22,
        delegationNonce: crypto.randomUUID(),
      })
      await store.publish(child)
      await store.recordProof({
        chainID: chain.chainID,
        did: DID,
        nodeID: rotation.chain.child.nodeID,
      })
      const params = { ...(await makeReader()), topicID: chain.commitTopicID }
      const frames = (await store.fetchTopic(params)).messages
      expect(frames.map((frame) => frame.transition)).toEqual(
        [rotation, sibling, child].map((frame) => ({
          rotation: frame.chain.child.rotation,
          handover: frame.chain.child.handover,
          delegation: frame.chain.child.delegation,
        })),
      )
      expect(frames[0]?.transition?.rotation).not.toEqual(frames[1]?.transition?.rotation)
      expect(frames[2]?.transition?.rotation).not.toEqual(frames[0]?.transition?.rotation)
      const bound = await store.fetchTopic({
        topicID: chain.commitTopicID,
        ...(await makeReader(child.chain.child.nodeID)),
      })
      expect(bound.messages.map((frame) => frame.transition?.rotation)).toEqual([
        rotation.chain.child.rotation,
        sibling.chain.child.rotation,
        child.chain.child.rotation,
      ])
    })

    test('transition survives supersession', async () => {
      const { store, chain, root, rotation, proof } = await setup()
      const recipientDID = 'did:key:bob'
      await store.recordProof({ ...proof, did: recipientDID })
      await store.subscribe({
        subscriberDID: recipientDID,
        topicID: chain.commitTopicID,
        chain: { chainID: chain.chainID, kind: 'commit' },
      })
      const first = await store.publish(rotation)
      const sibling = rotationFixture({
        chain,
        parent: root,
        seed: 21,
        expectedHead: first.sequenceID,
      })
      const second = await store.publish(sibling)
      await store.recordProof({ ...proof, did: recipientDID, nodeID: rotation.chain.child.nodeID })
      const result = await store.fetchPending({
        recipientDID,
        chainID: chain.chainID,
        expect: await expectation({ store, chainID: chain.chainID, did: recipientDID }),
        limit: 10,
      })
      expect(
        result.messages.find((frame) => frame.sequenceID === second.sequenceID)?.transition,
      ).toEqual({
        rotation: sibling.chain.child.rotation,
        handover: null,
        delegation: null,
      })
    })

    test.each(['fetch', 'fetchPending', 'fetchTopic', 'bound fetchTopic'] as const)(
      '%s returns transition buffers as copies',
      async (method) => {
        const { store, chain, root, makeReader } = await readSetup()
        const rotation = rotationFixture({
          chain,
          parent: root,
          delegationNonce: crypto.randomUUID(),
          handoverKey: hubKeyPairFromSeed(new Uint8Array(32).fill(40)).publicKey,
        })
        await store.recordProof({ chainID: chain.chainID, did: 'did:key:bob', nodeID: root.nodeID })
        await store.subscribe({
          subscriberDID: 'did:key:bob',
          topicID: chain.commitTopicID,
          chain: { chainID: chain.chainID, kind: 'commit' },
        })
        await store.publish(rotation)
        const read = async () => {
          if (method === 'fetch') return await store.fetch({ recipientDID: 'did:key:bob' })
          if (method === 'fetchPending')
            return await store.fetchPending({
              recipientDID: 'did:key:bob',
              chainID: chain.chainID,
              expect: await expectation({ store, chainID: chain.chainID, did: 'did:key:bob' }),
              limit: 10,
            })
          return await store.fetchTopic({
            topicID: chain.commitTopicID,
            ...(await makeReader()),
          })
        }
        const expected = {
          rotation: rotation.chain.child.rotation,
          handover: rotation.chain.child.handover,
          delegation: rotation.chain.child.delegation,
        }
        const result = await read()
        expect(result.messages[0]?.transition).toEqual(expected)
        const transition = result.messages[0]?.transition
        if (transition == null) throw new Error('Missing transition')
        transition.rotation.fill(0)
        transition.handover?.fill(0)
        transition.delegation?.fill(0)
        expect((await read()).messages[0]?.transition).toEqual(expected)
      },
    )

    test('member, inbox, rendezvous frames, removal maxima and an empty liveHead carry no transition', async () => {
      const { store, chain, root, rotation, topicID, publish, makeReader } = await readSetup()
      await store.publish(rotation)
      await store.recordProof({
        chainID: chain.chainID,
        did: DID,
        nodeID: rotation.chain.child.nodeID,
      })
      await publish(rotation.chain.child.nodeID)
      await store.recordProof({
        chainID: chain.chainID,
        did: 'did:key:bob',
        nodeID: rotation.chain.child.nodeID,
      })
      for (const topic of ['inbox-transition-test', chain.rendezvousTopicID]) {
        const bound = topic === chain.rendezvousTopicID
        await store.subscribe({
          subscriberDID: DID,
          topicID: topic,
          ...(bound ? { chain: { chainID: chain.chainID, kind: 'rendezvous' as const } } : {}),
        })
        await store.publish({
          senderDID: 'did:key:bob',
          topicID: topic,
          payload: new Uint8Array([1]),
          ...(bound ? { chain: { chainID: chain.chainID, kind: 'rendezvous' as const } } : {}),
        })
      }
      const pending = await store.fetch({ recipientDID: DID })
      const ordinary = pending.messages.filter((frame) => frame.topicID !== chain.commitTopicID)
      expect(ordinary).toHaveLength(3)
      for (const frame of ordinary) expect(frame).not.toHaveProperty('transition')
      const member = await store.fetchTopic({
        topicID,
        ...(await makeReader(rotation.chain.child.nodeID)),
      })
      expect(member.messages).toHaveLength(1)
      expect(member.messages[0]).not.toHaveProperty('transition')
      const reader = await makeReader(root.nodeID)
      const empty = await store.fetchTopic({
        subscriberDID: DID,
        topicID: chain.commitTopicID,
        liveHead: { ...reader.read, node: root.nodeID },
      })
      expect(empty.messages).toEqual([])
      expect(empty).not.toHaveProperty('transition')
      await store.trim({ topicID: chain.commitTopicID, before: '999999999999' })
      const removed = await store.fetchTopic({ topicID: chain.commitTopicID, ...reader })
      expect(removed.messages).toEqual([])
      expect(removed.gap).toBe(true)
      expect(removed).not.toHaveProperty('transition')
    })

    test('getChain reports node status in request order', async () => {
      const { store, chain, root, rotation, proof } = await setup()
      const first = await store.publish(rotation)
      const sibling = rotationFixture({
        chain,
        parent: root,
        seed: 21,
        expectedHead: first.sequenceID,
      })
      const second = await store.publish(sibling)
      await store.recordProof({ ...proof, did: 'did:key:bob' })
      await store.recordProof({ ...proof, did: 'did:key:bob', nodeID: rotation.chain.child.nodeID })
      const nodes = [
        rotation.chain.child.nodeID,
        root.nodeID,
        sibling.chain.child.nodeID,
        'unknown-node',
        root.nodeID,
      ]
      expect((await store.getChain({ chainID: chain.chainID, nodes }))?.nodes).toEqual([
        {
          nodeID: rotation.chain.child.nodeID,
          state: 'live',
          adoptedChild: null,
          head: first.sequenceID,
        },
        {
          nodeID: root.nodeID,
          state: 'superseded',
          adoptedChild: rotation.chain.child.nodeID,
          head: second.sequenceID,
        },
        {
          nodeID: sibling.chain.child.nodeID,
          state: 'dead',
          adoptedChild: null,
          head: second.sequenceID,
        },
        { nodeID: 'unknown-node', state: null, adoptedChild: null, head: null },
        {
          nodeID: root.nodeID,
          state: 'superseded',
          adoptedChild: rotation.chain.child.nodeID,
          head: second.sequenceID,
        },
      ])
      expect((await store.getChain({ chainID: chain.chainID, nodes: [] }))?.nodes).toEqual([])
    })

    test('getChain reports the commit head publication compares', async () => {
      const { store, chain, root, rotation, makeReader } = await readSetup()
      const statuses = async (nodes: Array<string>) => {
        return (await store.getChain({ chainID: chain.chainID, nodes }))?.nodes
      }

      expect(await statuses([root.nodeID])).toEqual([
        { nodeID: root.nodeID, state: 'live', adoptedChild: null, head: null },
      ])

      const first = await store.publish(rotation)
      expect(await statuses([root.nodeID, rotation.chain.child.nodeID])).toEqual([
        { nodeID: root.nodeID, state: 'live', adoptedChild: null, head: first.sequenceID },
        {
          nodeID: rotation.chain.child.nodeID,
          state: 'live',
          adoptedChild: null,
          head: first.sequenceID,
        },
      ])

      const child = await store.getNode({
        chainID: chain.chainID,
        nodeID: rotation.chain.child.nodeID,
      })
      if (child == null) throw new Error('Missing accepted child')
      await store.recordProof({ chainID: chain.chainID, did: DID, nodeID: child.nodeID })
      const grandchild = await store.publish(rotationFixture({ chain, parent: child, seed: 22 }))
      expect(await statuses([child.nodeID, root.nodeID])).toEqual([
        { nodeID: child.nodeID, state: 'live', adoptedChild: null, head: grandchild.sequenceID },
        { nodeID: root.nodeID, state: 'live', adoptedChild: null, head: first.sequenceID },
      ])
      const reader = await makeReader()
      const live = await store.fetchTopic({
        topicID: chain.commitTopicID,
        subscriberDID: reader.subscriberDID,
        liveHead: { chainID: chain.chainID, node: root.nodeID, expect: reader.read.expect },
      })
      expect(grandchild.sequenceID).not.toBe(live.head)

      const sibling = await store.publish(
        rotationFixture({
          chain,
          parent: root,
          seed: 23,
          expectedHead: first.sequenceID,
        }),
      )
      expect(await statuses([root.nodeID, 'unknown-node'])).toEqual([
        { nodeID: root.nodeID, state: 'live', adoptedChild: null, head: sibling.sequenceID },
        { nodeID: 'unknown-node', state: null, adoptedChild: null, head: null },
      ])
    })

    test('node statuses change only with the chain version and match the chain view', async () => {
      const { store, chain, root, rotation, proof, adopt, topicID, publish } = await readSetup({
        maxDepth: 1,
      })
      const { chainID } = chain
      const childID = rotation.chain.child.nodeID
      const read = async () => {
        const nodes = [root.nodeID, childID]
        const info = await store.getChain({ chainID, nodes })
        const view = await store.getChainView({ chainID })
        if (info == null || view == null) throw new Error('Missing chain')
        expect(view.chain).toEqual(info.chain)
        expect(
          nodes.map((nodeID) => {
            const node = view.nodes.get(nodeID)
            return {
              nodeID,
              state: node?.state ?? null,
              adoptedChild: node?.adoptedChild ?? null,
              head: node == null ? null : pathHead(view, nodeID),
            }
          }),
        ).toEqual(info.nodes)
        return info
      }
      const unchanged = async (operation: () => Promise<unknown>) => {
        const before = await read()
        await operation()
        expect(await read()).toEqual(before)
      }
      const changed = async (operation: () => Promise<unknown>) => {
        const before = await read()
        await operation()
        const after = await read()
        expect(after.chain.version).toBe(before.chain.version + 1)
        expect(after.nodes).not.toEqual(before.nodes)
      }
      const unrelated = async () => {
        await unchanged(() => publish(root.nodeID))
        await unchanged(() =>
          store.publish({
            senderDID: DID,
            topicID: chain.rendezvousTopicID,
            payload: new Uint8Array([1]),
            retain: 'log',
            chain: { chainID, kind: 'rendezvous' },
          }),
        )
        await unchanged(() => store.recordProof({ ...proof, did: 'did:key:bystander' }))
        await unchanged(() => store.recordRendezvousProof({ chainID, did: 'did:key:rendezvous' }))
      }
      await unrelated()
      await changed(() => store.publish(rotation))
      await unchanged(() => store.publish(rotation))
      await unrelated()
      const first = (await read()).nodes?.[0]?.head ?? null
      await changed(() =>
        store.publish(rotationFixture({ chain, parent: root, seed: 21, expectedHead: first })),
      )
      await unchanged(() => store.trim({ topicID: chain.commitTopicID, before: '999999999999' }))
      await unchanged(() => store.purge({ olderThan: 0 }))
      await unchanged(() => store.unsubscribe({ subscriberDID: DID, topicID }))
      await changed(() => adopt())
      await unchanged(() => adopt())
    })

    test('getChain without nodes omits nodes', async () => {
      const { store, chain } = await setup()
      expect(await store.getChain({ chainID: chain.chainID })).not.toHaveProperty('nodes')
    })

    test.each(['fetch', 'fetchPending'] as const)('%s reports bindings', async (method) => {
      const { store, chain, root, topicIDs } = await setup()
      const memberTopic = topicIDs[2]
      const unboundTopic = 'unbound-binding-topic'
      await store.bindTopics({ chainID: chain.chainID, did: DID, topicIDs: [memberTopic] })
      await store.recordProof({
        chainID: chain.chainID,
        did: 'did:key:binding-writer',
        nodeID: root.nodeID,
      })
      const bindings = [
        { topicID: memberTopic, binding: { chainID: chain.chainID, kind: 'member' as const } },
        {
          topicID: chain.rendezvousTopicID,
          binding: { chainID: chain.chainID, kind: 'rendezvous' as const },
        },
        { topicID: unboundTopic, binding: null },
      ]
      for (const { topicID, binding } of bindings) {
        await store.subscribe({
          subscriberDID: DID,
          topicID,
          ...(binding ? { chain: binding } : {}),
        })
        await store.publish({
          senderDID: 'did:key:binding-writer',
          topicID,
          payload: new Uint8Array([1]),
          ...(binding
            ? { chain: binding.kind === 'member' ? { ...binding, nodeID: root.nodeID } : binding }
            : {}),
        })
      }
      const result =
        method === 'fetch'
          ? await store.fetch({ recipientDID: DID })
          : await store.fetchPending({
              recipientDID: DID,
              chainID: chain.chainID,
              expect: await expectation({ store, chainID: chain.chainID, did: DID }),
              limit: 50,
            })
      expect(
        result.messages.map(({ topicID, binding, nodeID }) => ({ topicID, binding, nodeID })),
      ).toEqual(
        bindings
          .filter(({ binding }) => method === 'fetch' || binding !== null)
          .map(({ topicID, binding }) => ({
            topicID,
            binding,
            nodeID: binding?.kind === 'member' ? root.nodeID : null,
          })),
      )
    })

    test('registration sets version 1', async () => {
      const store = await createStore()
      const data = fixture()
      await store.registerChain({ ...data, chain: { ...data.chain, version: 99 } })
      const params = { chainID: data.chain.chainID }
      expect(await store.getChainVersion(params)).toBe(1)
      expect((await store.getChainView(params))?.chain.version).toBe(1)
      await store.registerChain(data)
      expect(await store.getChainVersion(params)).toBe(1)
    })

    test('accepted rotation bumps version', async () => {
      const { store, chain, rotation } = await setup()
      const params = { chainID: chain.chainID }
      expect(await store.getChainVersion(params)).toBe(1)
      await store.publish(rotation)
      expect(await store.getChainVersion(params)).toBe(2)
      expect((await store.getChainView(params))?.chain.version).toBe(2)
      await store.publish(rotation)
      expect(await store.getChainVersion(params)).toBe(2)
    })

    test.each(['controller', 'witness'] as const)(
      'adoption bumps version once (%s)',
      async (kind) => {
        const { store, chain, rotation, proof, adopt } = await setup()
        const params = { chainID: chain.chainID }
        await store.publish(rotation)
        await store.recordProof(proof)
        await store.recordProof({ ...proof, nodeID: rotation.chain.child.nodeID })
        expect(await store.getChainVersion(params)).toBe(2)
        if (kind === 'controller') {
          await adopt()
          expect(await store.getChainVersion(params)).toBe(3)
          await adopt({ seq: 99 })
        } else {
          const witness = { ...proof, did: 'did:key:bob' }
          await store.recordProof(witness)
          expect(await store.getChainVersion(params)).toBe(2)
          await store.recordProof({ ...witness, nodeID: rotation.chain.child.nodeID })
          expect(await store.getChainVersion(params)).toBe(3)
          await store.recordProof({ ...witness, nodeID: rotation.chain.child.nodeID })
        }
        expect(await store.getChainVersion(params)).toBe(3)
        expect((await store.getChainView(params))?.chain.version).toBe(3)
      },
    )

    test('unknown chain returns a null version', async () => {
      const store = await createStore()
      expect(await store.getChainVersion({ chainID: fixture().chain.chainID })).toBeNull()
    })

    test('fetch refuses an unbound expectation after a topic becomes bound', async () => {
      const { store, chain, root, topicIDs } = await setup()
      const topicID = topicIDs[2]
      await store.bindTopics({ chainID: chain.chainID, did: DID, topicIDs: [topicID] })
      await store.subscribe({
        subscriberDID: DID,
        topicID,
        chain: { chainID: chain.chainID, kind: 'member' },
      })
      await store.publish({
        senderDID: DID,
        topicID,
        payload: new Uint8Array([1]),
        retain: 'log',
        chain: { chainID: chain.chainID, kind: 'member', nodeID: root.nodeID },
      })
      await expect(
        store.fetchTopic({ subscriberDID: DID, topicID, expectedBinding: null }),
      ).rejects.toSatisfy(hasHubReason('STALE_VIEW'))
    })

    test('member replay refuses a different proved sender before and after payload deletion', async () => {
      const { store, chain, root, topicID } = await readSetup()
      const input = declaredMember({ chainID: chain.chainID, topicID, nodeID: root.nodeID })
      const accepted = await store.publish(input)
      const senderDID = 'did:key:other-member'
      await store.recordProof({ chainID: chain.chainID, did: senderDID, nodeID: root.nodeID })
      const conflicting = { ...input, senderDID }
      await expect(store.publish(conflicting)).rejects.toSatisfy(hasHubReason('INVALID_STATEMENT'))
      await store.trim({ topicID, before: '999999999999' })
      await expect(store.publish(conflicting)).rejects.toSatisfy(hasHubReason('INVALID_STATEMENT'))
      await expect(store.publish(input)).resolves.toMatchObject({
        sequenceID: accepted.sequenceID,
        nodeID: root.nodeID,
        deduped: true,
      })
    })

    test('unbound-only delivery pages filter bound rows before pagination', async () => {
      const { store, root, topicID, publish } = await readSetup()
      const did = DID
      const unbound = 'unbound-only-topic'
      await store.subscribe({ subscriberDID: did, topicID: unbound })
      const visible: Array<string> = []
      for (let index = 0; index < 4; index++) {
        await publish(root.nodeID)
        visible.push(
          (
            await store.publish({
              senderDID: 'did:key:unbound-writer',
              retain: 'log',
              topicID: unbound,
              payload: new Uint8Array([index]),
            })
          ).sequenceID,
        )
      }
      const first = await store.fetch({ recipientDID: did, unboundOnly: true, limit: 2 })
      expect(first.messages.map((message) => message.sequenceID)).toEqual(visible.slice(0, 2))
      expect(first).toMatchObject({ cursor: visible[1], hasMore: true })
      const second = await store.fetch({
        recipientDID: did,
        unboundOnly: true,
        after: first.cursor ?? undefined,
        limit: 2,
      })
      expect(second.messages.map((message) => message.sequenceID)).toEqual(visible.slice(2))
      expect(second.hasMore).toBeUndefined()
      expect(second.messages.every((message) => message.topicID !== topicID)).toBe(true)
      expect(
        (await store.fetchTopic({ subscriberDID: did, topicID: unbound })).messages[0],
      ).toHaveProperty('nodeID', null)
      expect(
        (await store.fetch({ recipientDID: did, unboundOnly: true, after: visible[3] })).hasMore,
      ).toBeUndefined()
    })

    test.each(['member', 'rendezvous'] as const)(
      'stale expectation precedes invalid %s liveHead shape',
      async (kind) => {
        const { store, chain, root, topicID } = await readSetup()
        const liveHead = {
          chainID: chain.chainID,
          node: root.nodeID,
          expect: await expectation({ store, chainID: chain.chainID, did: DID }),
        }
        const topic = kind === 'member' ? topicID : chain.rendezvousTopicID
        await expect(
          store.fetchTopic({ subscriberDID: DID, topicID: topic, liveHead }),
        ).rejects.toSatisfy(hasHubReason('INVALID_STATEMENT'))
        await expect(
          store.fetchTopic({
            subscriberDID: DID,
            topicID: topic,
            liveHead: {
              ...liveHead,
              expect: { ...liveHead.expect, version: liveHead.expect.version + 1 },
            },
          }),
        ).rejects.toSatisfy(hasHubReason('STALE_VIEW'))
      },
    )

    test('pending scan watermark advances through a held-only tail in the same snapshot', async () => {
      const { store, chain, root, topicID, publish } = await readSetup()
      const recipientDID = 'did:key:held-tail'
      await store.recordRendezvousProof({ chainID: chain.chainID, did: recipientDID })
      await store.subscribe({
        subscriberDID: recipientDID,
        topicID,
        chain: { chainID: chain.chainID, kind: 'member' },
      })
      const held = await publish(root.nodeID)
      const page = await store.fetchPending({
        recipientDID,
        chainID: chain.chainID,
        expect: await expectation({ store, chainID: chain.chainID, did: recipientDID }),
        limit: 2,
      })
      expect(page.messages).toEqual([])
      expect(page.cursor).toBeNull()
      expect(page.hasMore).toBeUndefined()
      expect(page.scannedThrough).toBeTypeOf('string')
      expect((page.scannedThrough ?? '') >= held.sequenceID).toBe(true)
      await store.recordProof({ chainID: chain.chainID, did: recipientDID, nodeID: root.nodeID })
      const released = await store.fetchPending({
        recipientDID,
        chainID: chain.chainID,
        expect: await expectation({ store, chainID: chain.chainID, did: recipientDID }),
        limit: 2,
      })
      expect(released.messages.map((message) => message.sequenceID)).toEqual([held.sequenceID])
    })

    test('publish dedup is bound to the topic before checking its head', async () => {
      const store = await createStore()
      const input = {
        senderDID: DID,
        topicID: 'first',
        payload: new Uint8Array([1]),
        publishID: 'same',
        retain: 'log' as const,
      }
      const first = await store.publish(input)
      await expect(
        store.publish({ ...input, topicID: 'second', expectedHead: first.sequenceID }),
      ).rejects.toSatisfy(hasHubReason('HEAD_MISMATCH'))
    })

    test('bound fetch refuses a stale chain version', async () => {
      const { store, rotation, topicID, makeReader } = await readSetup()
      const reader = await makeReader()
      await store.publish(rotation)
      await expect(store.fetchTopic({ topicID, ...reader })).rejects.toSatisfy(
        hasHubReason('STALE_VIEW'),
      )
    })

    test.each([false, true])(
      'a frame on a node created after the expectation is refused (removed %s)',
      async (removed) => {
        const { store, rotation, topicID, publish, makeReader } = await readSetup()
        const reader = await makeReader()
        await store.publish(rotation)
        await publish(rotation.chain.child.nodeID)
        if (removed) await store.trim({ topicID, before: '999999999999' })
        await expect(store.fetchTopic({ topicID, ...reader })).rejects.toSatisfy(
          hasHubReason('STALE_VIEW'),
        )
      },
    )

    test('a known sibling frame is filtered, not refused', async () => {
      const { store, chain, root, rotation, topicID, publish, makeReader } = await readSetup()
      const accepted = await store.publish(rotation)
      const sibling = rotationFixture({
        chain,
        parent: root,
        seed: 21,
        expectedHead: accepted.sequenceID,
      })
      await store.publish(sibling)
      await publish(sibling.chain.child.nodeID)
      expect(
        (await store.fetchTopic({ topicID, ...(await makeReader(rotation.chain.child.nodeID)) }))
          .messages,
      ).toEqual([])
    })

    test.each(['bound fetch', 'liveHead'] as const)('%s refuses a moved proof', async (kind) => {
      const { store, chain, rotation, topicID, makeReader } = await readSetup()
      await store.publish(rotation)
      const reader = await makeReader()
      await store.recordProof({
        chainID: chain.chainID,
        did: reader.subscriberDID,
        nodeID: rotation.chain.child.nodeID,
      })
      expect(await store.getChainVersion({ chainID: chain.chainID })).toBe(
        reader.read.expect.version,
      )
      await expect(
        store.fetchTopic({
          subscriberDID: reader.subscriberDID,
          topicID: kind === 'bound fetch' ? topicID : chain.commitTopicID,
          ...(kind === 'bound fetch'
            ? { read: reader.read }
            : {
                liveHead: {
                  chainID: chain.chainID,
                  node: fixture().root.nodeID,
                  expect: reader.read.expect,
                },
              }),
        }),
      ).rejects.toSatisfy(hasHubReason('STALE_VIEW'))
    })

    test('liveHead refuses a stale version', async () => {
      const { store, chain, rotation, makeReader } = await readSetup()
      const reader = await makeReader()
      await store.publish(rotation)
      await expect(
        store.fetchTopic({
          subscriberDID: reader.subscriberDID,
          topicID: chain.commitTopicID,
          liveHead: {
            chainID: chain.chainID,
            node: fixture().root.nodeID,
            expect: reader.read.expect,
          },
        }),
      ).rejects.toSatisfy(hasHubReason('STALE_VIEW'))
    })

    test('a reader starting at a child can exhaust the commit log below its head without a gap', async () => {
      const { store, chain, rotation, makeReader } = await readSetup()
      const earlier = await store.publish({
        senderDID: DID,
        topicID: 'padding',
        payload: new Uint8Array([1]),
        retain: 'log',
      })
      const accepted = await store.publish(rotation)
      const reader = await makeReader(rotation.chain.child.nodeID, rotation.chain.child.nodeID)
      const result = await store.fetchTopic({
        topicID: chain.commitTopicID,
        ...reader,
        after: earlier.sequenceID,
        limit: 2,
      })
      expect(result).toEqual({
        messages: [],
        head: null,
        oldest: null,
        gap: false,
      })
      expect(accepted.sequenceID > earlier.sequenceID).toBe(true)
    })

    test('bound fetch fills pages across sibling and late ancestor frames and keeps every explicitly proved node', async () => {
      const { store, chain, root, rotation, topicID, publish, makeReader } = await readSetup()
      const early = await publish(root.nodeID)
      const accepted = await store.publish(rotation)
      const child = rotation.chain.child.nodeID
      const sibling = rotationFixture({
        chain,
        parent: root,
        seed: 21,
        expectedHead: accepted.sequenceID,
      })
      await store.publish(sibling)
      await publish(sibling.chain.child.nodeID)
      const late1 = await publish(root.nodeID)
      const first = await publish(child)
      await publish(sibling.chain.child.nodeID)
      const second = await publish(child)
      const late2 = await publish(root.nodeID)
      const params = { topicID, ...(await makeReader(child)), limit: 2 }
      const result = await store.fetchTopic(params)
      expect(result.messages.map((message) => message.sequenceID)).toEqual([
        early.sequenceID,
        late1.sequenceID,
      ])
      expect(result).toMatchObject({
        head: late2.sequenceID,
        oldest: early.sequenceID,
        gap: false,
      })
      expect(
        (await store.fetchTopic({ ...params, after: early.sequenceID })).messages.map(
          (message) => message.sequenceID,
        ),
      ).toEqual([late1.sequenceID, first.sequenceID])
      const floored = await store.fetchTopic({ ...params, ...(await makeReader(child, child)) })
      expect(floored.messages.map((message) => message.sequenceID)).toEqual([
        first.sequenceID,
        second.sequenceID,
      ])
      expect(floored).toMatchObject({
        head: second.sequenceID,
        oldest: first.sequenceID,
        gap: false,
      })
      const hidden = await store.fetchTopic({
        ...params,
        ...(await makeReader(root.nodeID, child)),
      })
      expect(hidden.messages.map((message) => message.sequenceID)).toEqual([
        early.sequenceID,
        late1.sequenceID,
      ])
      expect(hidden).toMatchObject({ head: late2.sequenceID, oldest: early.sequenceID, gap: false })
    })

    test('bound fetch fills its limit across multiple internal pages of hidden frames', async () => {
      const { store, chain, root, rotation, topicID, publish, makeReader } = await readSetup()
      const accepted = await store.publish(rotation)
      const sibling = rotationFixture({
        chain,
        parent: root,
        seed: 21,
        expectedHead: accepted.sequenceID,
      })
      await store.publish(sibling)
      await publish(sibling.chain.child.nodeID)
      for (let index = 0; index < 260; index += 1) {
        await publish(sibling.chain.child.nodeID)
      }
      const first = await publish(rotation.chain.child.nodeID)
      await publish(sibling.chain.child.nodeID)
      const second = await publish(rotation.chain.child.nodeID)
      const result = await store.fetchTopic({
        topicID,
        ...(await makeReader(rotation.chain.child.nodeID)),
        limit: 2,
      })
      expect(result.messages.map((message) => message.sequenceID)).toEqual([
        first.sequenceID,
        second.sequenceID,
      ])
      expect(result).toMatchObject({
        head: second.sequenceID,
        oldest: first.sequenceID,
        gap: false,
      })
    }, 60_000)

    test('a removed proved parent frame at 120 creates a gap after 90 without an epoch cutoff', async () => {
      const { store, root, rotation, topicID, publish, makeReader } = await readSetup()
      for (let index = 1; index < 100; index += 1) {
        await store.publish({
          senderDID: DID,
          topicID: 'padding',
          payload: new Uint8Array([1]),
          retain: 'log',
        })
      }
      const accepted = await store.publish(rotation)
      expect(accepted.sequenceID).toBe('000000000100')
      for (let index = 101; index < 120; index += 1) {
        await store.publish({
          senderDID: DID,
          topicID: 'padding',
          payload: new Uint8Array([1]),
          retain: 'log',
        })
      }
      const removed = await publish(root.nodeID)
      expect(removed.sequenceID).toBe('000000000120')
      await store.trim({ topicID, before: '000000000121' })
      const result = await store.fetchTopic({
        topicID,
        ...(await makeReader(rotation.chain.child.nodeID)),
        after: '000000000090',
      })
      expect(result.gap).toBe(true)
      const floored = await store.fetchTopic({
        topicID,
        ...(await makeReader(rotation.chain.child.nodeID, rotation.chain.child.nodeID)),
        after: '000000000090',
      })
      expect(floored.gap).toBe(false)
    })

    test.each(['trim', 'eviction', 'purge'] as const)(
      '%s gaps and member heads follow authorised removal maxima, including without after',
      async (removal) => {
        const { store, chain, root, rotation, topicID, publish, makeReader } = await readSetup({
          maxDepth: 1,
        })
        const accepted = await store.publish(rotation)
        const sibling = rotationFixture({
          chain,
          parent: root,
          seed: 21,
          expectedHead: accepted.sequenceID,
        })
        await store.publish(sibling)
        const hidden = await publish(sibling.chain.child.nodeID)
        const childScope = await makeReader(rotation.chain.child.nodeID)
        if (removal === 'trim') await store.trim({ topicID, before: '999999999999' })
        if (removal === 'purge') await store.purge({ olderThan: 0 })
        expect(await store.fetchTopic({ topicID, ...childScope })).toEqual({
          messages: [],
          head: null,
          oldest: null,
          gap: false,
        })
        const visible = await publish(rotation.chain.child.nodeID)
        const params = {
          topicID,
          ...(await makeReader(rotation.chain.child.nodeID)),
        }
        expect(await store.fetchTopic(params)).toMatchObject({
          gap: false,
          head: visible.sequenceID,
          oldest: visible.sequenceID,
        })
        if (removal === 'trim') await store.trim({ topicID, before: '999999999999' })
        if (removal === 'eviction') await publish(sibling.chain.child.nodeID)
        if (removal === 'purge') await store.purge({ olderThan: 0 })
        expect(await store.fetchTopic(params)).toEqual({
          messages: [],
          head: visible.sequenceID,
          oldest: null,
          gap: true,
        })
        expect((await store.fetchTopic({ ...params, after: hidden.sequenceID })).gap).toBe(true)
        expect((await store.fetchTopic({ ...params, after: visible.sequenceID })).gap).toBe(false)
        expect(
          (await store.fetchTopic({ ...params, ...(await makeReader(root.nodeID)) })).gap,
        ).toBe(true)
      },
    )

    test('removal maximum updates are atomic and monotone', async () => {
      const { store, root, topicID, publish, read } = await readSetup()
      const first = await publish(root.nodeID)
      const middle = await publish(root.nodeID)
      const last = await publish(root.nodeID)
      await Promise.all([
        store.trim({ topicID, before: middle.sequenceID }),
        store.trim({ topicID, before: '999999999999' }),
      ])
      const params = { subscriberDID: DID, topicID, read: await read({ did: DID }) }
      expect(await store.fetchTopic(params)).toEqual({
        messages: [],
        head: last.sequenceID,
        oldest: null,
        gap: true,
      })
      expect((await store.fetchTopic({ ...params, after: first.sequenceID })).gap).toBe(true)
      expect((await store.fetchTopic({ ...params, after: last.sequenceID })).gap).toBe(false)
    })

    test.each(['ack', 'unsubscribe'] as const)(
      'mailbox %s removes a pending frame without changing log loss metadata',
      async (operation) => {
        const { store, chain, root, topicID, publish, read } = await readSetup()
        const log = await publish(root.nodeID)
        const params = { subscriberDID: DID, topicID, read: await read({ did: DID }) }
        const before = await store.fetchTopic(params)
        expect(before).toMatchObject({ head: log.sequenceID, oldest: log.sequenceID, gap: false })
        const senderDID = 'did:key:mailbox-sender'
        await store.recordProof({ chainID: chain.chainID, did: senderDID, nodeID: root.nodeID })
        const mailbox = await store.publish({
          senderDID,
          topicID,
          payload: new Uint8Array([2]),
          retain: 'mailbox',
          chain: { chainID: chain.chainID, kind: 'member', nodeID: root.nodeID },
        })
        const pending = () => store.fetch({ recipientDID: DID })
        expect((await pending()).messages).toContainEqual(
          expect.objectContaining({ sequenceID: mailbox.sequenceID }),
        )
        if (operation === 'ack')
          await store.ack({ recipientDID: DID, sequenceIDs: [mailbox.sequenceID] })
        else {
          await store.unsubscribe({ subscriberDID: DID, topicID })
          await store.subscribe({
            subscriberDID: DID,
            topicID,
            chain: { chainID: chain.chainID, kind: 'member' },
          })
        }
        expect((await pending()).messages).not.toContainEqual(
          expect.objectContaining({ sequenceID: mailbox.sequenceID }),
        )
        expect(await store.fetchTopic(params)).toEqual(before)
        expect(await store.fetchTopic({ ...params, after: log.sequenceID })).toEqual({
          messages: [],
          head: log.sequenceID,
          oldest: log.sequenceID,
          gap: false,
        })
      },
    )

    test('full commit trim preserves the bound durable head and rotation CAS', async () => {
      const { store, chain, rotation, makeReader } = await readSetup()
      const accepted = await store.publish(rotation)
      const root = fixture().root
      const sibling = await store.publish(
        rotationFixture({ chain, parent: root, seed: 21, expectedHead: accepted.sequenceID }),
      )
      await store.trim({ topicID: chain.commitTopicID, before: '999999999999' })
      const result = await store.fetchTopic({
        topicID: chain.commitTopicID,
        ...(await makeReader(rotation.chain.child.nodeID)),
      })
      expect(result).toEqual({ messages: [], head: sibling.sequenceID, oldest: null, gap: true })
      const parent = await store.getNode({
        chainID: chain.chainID,
        nodeID: rotation.chain.child.nodeID,
      })
      if (parent == null) throw new Error('Missing child')
      await store.recordProof({ chainID: chain.chainID, did: DID, nodeID: parent.nodeID })
      await expect(
        store.publish(rotationFixture({ chain, parent, seed: 23, expectedHead: result.head })),
      ).rejects.toSatisfy(hasHubReason('HEAD_MISMATCH'))
      await expect(
        store.publish(
          rotationFixture({ chain, parent, seed: 23, expectedHead: accepted.sequenceID }),
        ),
      ).resolves.toMatchObject({ outcome: 'inserted' })
    })

    test('live head follows adoption without requiring a subscription', async () => {
      const { store, chain, root, rotation, adopt } = await setup()
      const first = await store.publish(rotation)
      const sibling = rotationFixture({
        chain,
        parent: root,
        seed: 21,
        expectedHead: first.sequenceID,
      })
      await store.publish(sibling)
      await adopt()
      await store.trim({ topicID: chain.commitTopicID, before: '999999999999' })
      const did = 'did:key:unsubscribed'
      await store.recordProof({ chainID: chain.chainID, did, nodeID: root.nodeID })
      const version = await store.getChainVersion({ chainID: chain.chainID })
      const proof = await store.getProof({ chainID: chain.chainID, did })
      if (version == null || proof == null) throw new Error('Missing reader state')
      expect(
        await store.fetchTopic({
          subscriberDID: did,
          topicID: chain.commitTopicID,
          liveHead: {
            chainID: chain.chainID,
            node: rotation.chain.child.nodeID,
            expect: {
              version,
              proof: { did, revision: proof.revision },
            },
          },
        }),
      ).toEqual({ messages: [], head: first.sequenceID, oldest: null, gap: false })
    })

    test.each(['trim', 'depth', 'purge'] as const)(
      'loss maxima survive the former horizon (%s)',
      async (removal) => {
        let now = 1_800_000_000_000
        const { store, chain, root, rotation, topicID, publish, read } = await readSetup({
          now: () => now,
          maxDepth: removal === 'depth' ? 1 : 1000,
        })
        await store.publish(rotation)
        const pRemoved = await publish(root.nodeID)
        const unproved = await publish(rotation.chain.child.nodeID)
        if (removal === 'trim') await store.trim({ topicID, before: unproved.sequenceID })
        if (removal === 'purge') await store.purge({ olderThan: 0 })
        const params = { subscriberDID: DID, topicID, read: await read({ did: DID }) }
        const expected = { messages: [], head: pRemoved.sequenceID, oldest: null, gap: true }
        expect(await store.fetchTopic(params)).toEqual(expected)
        now += 31 * 24 * 60 * 60 * 1000
        await store.purge({ olderThan: 0 })
        expect(await store.fetchTopic(params)).toEqual(expected)
        expect((await store.fetchTopic({ ...params, after: pRemoved.sequenceID })).gap).toBe(false)
        expect((await store.fetchTopic({ ...params, after: '000000000000' })).gap).toBe(true)
        expect((await store.getProof({ chainID: chain.chainID, did: DID }))?.revision).toBe(1)
      },
    )

    test('loss maxima survive the former horizon', async () => {
      let now = 1_800_000_000_000
      const { store, root, rotation, topicID, publish, makeReader } = await readSetup({
        now: () => now,
      })
      const before = await publish(root.nodeID)
      await store.publish(rotation)
      const floor = await publish(root.nodeID)
      await store.trim({ topicID, before: '999999999999' })
      now += 31 * 24 * 60 * 60 * 1000
      await store.purge({ olderThan: 0 })
      const params = {
        topicID,
        ...(await makeReader(rotation.chain.child.nodeID, rotation.chain.child.nodeID)),
      }
      expect((await store.fetchTopic(params)).gap).toBe(false)
      expect((await store.fetchTopic({ ...params, after: before.sequenceID })).gap).toBe(false)
      expect((await store.fetchTopic({ ...params, after: floor.sequenceID })).gap).toBe(false)
      const rootReader = { topicID, ...(await makeReader(root.nodeID)) }
      expect((await store.fetchTopic(rootReader)).gap).toBe(true)
      expect((await store.fetchTopic({ ...rootReader, after: floor.sequenceID })).gap).toBe(false)
      const hidden = await publish(root.nodeID)
      await store.trim({ topicID, before: '999999999999' })
      expect((await store.fetchTopic({ ...params, after: floor.sequenceID })).gap).toBe(false)
      expect((await store.fetchTopic({ ...params, after: hidden.sequenceID })).gap).toBe(false)
      const visible = await publish(rotation.chain.child.nodeID)
      await store.trim({ topicID, before: '999999999999' })
      expect((await store.fetchTopic({ ...params, after: floor.sequenceID })).gap).toBe(true)
      expect((await store.fetchTopic({ ...params, after: hidden.sequenceID })).gap).toBe(true)
      expect((await store.fetchTopic({ ...params, after: visible.sequenceID })).gap).toBe(false)
    })

    test('reads a complete chain view after rotation without changing it', async () => {
      const { store, chain, root, rotation, node } = await setup()
      expect(await store.getChainView({ chainID: fixture(10).chain.chainID })).toBeNull()
      const accepted = await store.publish(rotation)
      const info = await store.getChain({ chainID: chain.chainID })
      const expected = {
        chain: info?.chain,
        nodes: new Map([
          [root.nodeID, await node(root.nodeID)],
          [rotation.chain.child.nodeID, await node(rotation.chain.child.nodeID)],
        ]),
        commitHeadByNode: new Map([[root.nodeID, accepted.sequenceID]]),
      }
      expect(await store.getChainView({ chainID: chain.chainID })).toEqual(expected)
      expect(await store.getChainView({ chainID: chain.chainID })).toEqual(expected)
    })

    test('returns the stored publish tag for members, rotations and rendezvous frames', async () => {
      const { store, chain, root, rotation, topicIDs, proof } = await setup()
      await store.bindTopics({ chainID: chain.chainID, did: DID, topicIDs: [topicIDs[2]] })
      const member = {
        senderDID: DID,
        topicID: topicIDs[2],
        payload: new Uint8Array([1]),
        retain: 'log' as const,
        publishID: crypto.randomUUID(),
        chain: { kind: 'member' as const, chainID: chain.chainID, nodeID: root.nodeID },
      }
      const first = await store.publish(member)
      expect(first.nodeID).toBe(root.nodeID)
      const accepted = await store.publish(rotation)
      expect(accepted.nodeID).toBe(root.nodeID)
      await store.recordProof({ ...proof, nodeID: rotation.chain.child.nodeID })
      expect((await store.publish(member)).nodeID).toBe(root.nodeID)
      expect(
        (
          await store.publish({
            ...member,
            publishID: crypto.randomUUID(),
            chain: { ...member.chain, nodeID: rotation.chain.child.nodeID },
          })
        ).nodeID,
      ).toBe(rotation.chain.child.nodeID)
      expect((await store.publish(rotation)).nodeID).toBe(root.nodeID)
      expect(
        (
          await store.publish({
            ...member,
            topicID: chain.rendezvousTopicID,
            publishID: crypto.randomUUID(),
            chain: { kind: 'rendezvous', chainID: chain.chainID },
          })
        ).nodeID,
      ).toBeNull()
      expect(
        (
          await store.publish({
            senderDID: DID,
            topicID: 'unbound',
            payload: new Uint8Array([2]),
          })
        ).nodeID,
      ).toBeNull()
    })

    test.each(['final mailbox acknowledgement', 'log trim', 'log purge'] as const)(
      'preserves the original member publish tag after %s',
      async (removal) => {
        const { store, chain, root, rotation, topicIDs, proof } = await setup()
        const topicID = topicIDs[2]
        const recipientDID = 'did:key:bob'
        await store.bindTopics({ chainID: chain.chainID, did: DID, topicIDs: [topicID] })
        await store.subscribe({
          subscriberDID: recipientDID,
          topicID,
          chain: { chainID: chain.chainID, kind: 'member' },
        })
        const member = {
          senderDID: DID,
          topicID,
          payload: new Uint8Array([1]),
          retain:
            removal === 'final mailbox acknowledgement' ? ('mailbox' as const) : ('log' as const),
          publishID: crypto.randomUUID(),
          chain: { kind: 'member' as const, chainID: chain.chainID, nodeID: root.nodeID },
        }
        const first = await store.publish(member)
        expect(first.nodeID).toBe(root.nodeID)
        expect((await store.fetch({ recipientDID })).messages).toHaveLength(1)
        if (removal === 'final mailbox acknowledgement') {
          await store.ack({ recipientDID, sequenceIDs: [first.sequenceID] })
        } else if (removal === 'log trim') {
          await store.trim({ topicID, before: '999999999999' })
        } else {
          await store.purge({ olderThan: 0 })
        }
        expect((await store.fetch({ recipientDID })).messages).toEqual([])
        await store.recordProof({ chainID: chain.chainID, did: recipientDID, nodeID: root.nodeID })
        expect(
          (
            await store.fetchTopic({
              topicID,
              subscriberDID: recipientDID,
              read: {
                chainID: chain.chainID,
                expect: await expectation({ store, chainID: chain.chainID, did: recipientDID }),
              },
            })
          ).messages,
        ).toEqual([])
        const replay = {
          sequenceID: first.sequenceID,
          nodeID: root.nodeID,
          deduped: true,
          outcome: 'deduplicated',
          storedBytes: 0,
        }
        expect(await store.publish(member)).toEqual(replay)
        await store.publish(rotation)
        await store.recordProof({ ...proof, nodeID: rotation.chain.child.nodeID })
        expect(await store.publish(member)).toEqual(replay)
        expect((await store.fetch({ recipientDID })).messages).toEqual([])
      },
    )

    test('pages pending chain deliveries inclusively and lists only chains with unacked rows', async () => {
      const { store, chain, root, topicIDs, rotation } = await setup()
      const recipientDID = 'did:key:bob'
      const other = fixture(10)
      await store.registerChain(other)
      await store.recordProof({ chainID: other.chain.chainID, did: DID, nodeID: other.root.nodeID })
      await store.bindTopics({ chainID: chain.chainID, did: DID, topicIDs: [topicIDs[2]] })
      for (const topicID of [
        chain.commitTopicID,
        chain.rendezvousTopicID,
        topicIDs[2],
        other.chain.rendezvousTopicID,
        'unbound',
      ]) {
        await store.subscribe({
          subscriberDID: recipientDID,
          topicID,
          chain: (await store.getTopicBinding({ topicID })) ?? undefined,
        })
      }
      const publish = (topicID: string) => {
        return store.publish({
          senderDID: DID,
          topicID,
          payload: new Uint8Array([3]),
          chain:
            topicID === 'unbound'
              ? undefined
              : topicID === topicIDs[2]
                ? { kind: 'member', chainID: chain.chainID, nodeID: root.nodeID }
                : {
                    kind: 'rendezvous',
                    chainID:
                      topicID === other.chain.rendezvousTopicID
                        ? other.chain.chainID
                        : chain.chainID,
                  },
        })
      }

      const acked = await publish(topicIDs[2])
      const first = await publish(topicIDs[2])
      await publish('unbound')
      const otherFrame = await publish(other.chain.rendezvousTopicID)
      const second = await publish(chain.rendezvousTopicID)
      const third = await store.publish(rotation)
      await store.ack({ recipientDID, sequenceIDs: [acked.sequenceID] })
      await store.recordProof({ chainID: chain.chainID, did: recipientDID, nodeID: root.nodeID })
      const params = {
        recipientDID,
        chainID: chain.chainID,
        expect: await expectation({ store, chainID: chain.chainID, did: recipientDID }),
        limit: 2,
      }
      const page = await store.fetchPending(params)
      expect(page.messages.map((message) => [message.sequenceID, message.nodeID])).toEqual([
        [first.sequenceID, root.nodeID],
        [second.sequenceID, null],
      ])
      expect(page.cursor).toBe(second.sequenceID)
      expect(page.hasMore).toBe(true)
      const inclusive = await store.fetchPending({ ...params, from: second.sequenceID })
      expect(inclusive.messages.map((message) => message.sequenceID)).toEqual([
        second.sequenceID,
        third.sequenceID,
      ])
      expect(inclusive.cursor).toBe(third.sequenceID)
      expect(inclusive.hasMore ?? false).toBe(false)
      expect(
        (await store.fetch({ recipientDID })).messages.find(
          (message) => message.sequenceID === first.sequenceID,
        )?.nodeID,
      ).toBe(root.nodeID)
      expect(await store.listPendingChains({ recipientDID })).toEqual(
        expect.arrayContaining([chain.chainID, other.chain.chainID]),
      )
      expect(await store.listPendingChains({ recipientDID })).toHaveLength(2)
      expect(await store.listPendingChains({ recipientDID: DID })).toEqual([])
      expect(
        (
          await store.fetchPending({
            ...params,
            recipientDID: DID,
            expect: await expectation({ store, chainID: chain.chainID, did: DID }),
          })
        ).messages,
      ).toEqual([])
      await expect(
        store.fetchPending({ ...params, chainID: fixture(30).chain.chainID }),
      ).rejects.toSatisfy(hasHubReason('STALE_VIEW'))
      await store.ack({
        recipientDID,
        sequenceIDs: [first.sequenceID, second.sequenceID, third.sequenceID, otherFrame.sequenceID],
      })
      expect(await store.listPendingChains({ recipientDID })).toEqual([])
      expect(await store.fetchPending(params)).toMatchObject({ messages: [], cursor: null })
    })

    test('accepts a rotation at the path head and creates a live child', async () => {
      const { store, rotation, node } = await setup()
      const result = await store.publish(rotation)
      expect(await node(rotation.chain.child.nodeID)).toEqual({
        ...rotation.chain.child,
        acceptedSeq: result.sequenceID,
      })
      expect(
        await store.findAcceptedRotation({
          chainID: rotation.chain.chainID,
          publishID: rotation.publishID as string,
        }),
      ).toEqual(await node(rotation.chain.child.nodeID))
    })

    test('replay survives trim and purge', async () => {
      const { store, chain, rotation, node } = await setup()
      const accepted = await store.publish(rotation)
      const storedNode = await node(rotation.chain.child.nodeID)
      await store.trim({ topicID: chain.commitTopicID, before: '999999999999' })
      await store.purge({ olderThan: Date.now() + 3600000 })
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
              expect: await expectation({ store, chainID: chain.chainID, did: DID }),
            },
          })
        ).messages,
      ).toEqual([])
      expect(await store.publish(rotation)).toMatchObject({
        sequenceID: accepted.sequenceID,
        deduped: true,
      })
      expect(await node(rotation.chain.child.nodeID)).toEqual(storedNode)
      expect(
        (
          await store.fetchTopic({
            subscriberDID: DID,
            topicID: chain.commitTopicID,
            read: {
              chainID: chain.chainID,
              expect: await expectation({ store, chainID: chain.chainID, did: DID }),
            },
          })
        ).messages,
      ).toEqual([])
    })

    test('refuses a rotation with a stale expected head', async () => {
      const { store, rotation } = await setup()
      await store.publish(rotation)
      await expect(
        store.publish(
          rotationFixture({ chain: fixture().chain, parent: fixture().root, seed: 21 }),
        ),
      ).rejects.toSatisfy(hasHubReason('HEAD_MISMATCH'))
    })

    test("refuses a rotation without the publisher's proof at the parent", async () => {
      const store = await createStore()
      const { chain, root } = fixture()
      await store.registerChain({ chain, root })
      await expect(store.publish(rotationFixture({ chain, parent: root }))).rejects.toSatisfy(
        hasHubReason('PROOF_REQUIRED'),
      )
    })

    test('accepts a rotation from a parent the publisher proved before a later proof elsewhere', async () => {
      const { store, chain, root, rotation, proof } = await setup()
      const first = await store.publish(rotation)
      await store.recordProof({ ...proof, nodeID: rotation.chain.child.nodeID })
      await expect(
        store.publish(
          rotationFixture({ chain, parent: root, seed: 21, expectedHead: first.sequenceID }),
        ),
      ).resolves.toMatchObject({ deduped: false })
    })

    test('accepts a delegated rotation without a publisher proof', async () => {
      const store = await createStore()
      const { chain, root } = fixture()
      await store.registerChain({ chain, root })
      const rotation = rotationFixture({
        chain,
        parent: root,
        delegationNonce: crypto.randomUUID(),
      })
      await expect(store.publish(rotation)).resolves.toMatchObject({ deduped: false })
      expect(rotation.chain.child.delegation).toBeInstanceOf(Uint8Array)
      expect(
        (await store.getNode({ chainID: chain.chainID, nodeID: rotation.chain.child.nodeID }))
          ?.delegation,
      ).toEqual(rotation.chain.child.delegation)
    })

    test('refuses a duplicate child key without changing the existing node', async () => {
      const { store, chain, root, rotation, node } = await setup()
      const accepted = await store.publish(rotation)
      const before = await node(rotation.chain.child.nodeID)
      await expect(
        store.publish(rotationFixture({ chain, parent: root, expectedHead: accepted.sequenceID })),
      ).rejects.toSatisfy(hasHubReason('INVALID_STATEMENT'))
      expect(await node(rotation.chain.child.nodeID)).toEqual(before)
    })

    test('replays an accepted rotation through publish after supersession and nonce spend', async () => {
      const { store, rotation, adopt } = await setup()
      rotation.chain.delegationNonce = crypto.randomUUID()
      const accepted = await store.publish(rotation)
      await adopt()
      await store.trim({ topicID: rotation.topicID, before: '999999999999' })
      expect(await store.publish(rotation)).toEqual({
        sequenceID: accepted.sequenceID,
        deduped: true,
        outcome: 'deduplicated',
        storedBytes: 0,
        nodeID: rotation.chain.parentID,
      })
    })

    test('refuses a publishID replay with different rotation bytes', async () => {
      const { store, rotation } = await setup()
      await store.publish(rotation)
      rotation.chain.child.rotation = fixture(10).chain.genesis
      await expect(store.publish(rotation)).rejects.toSatisfy(hasHubReason('INVALID_STATEMENT'))
    })

    test('refuses a publishID replay from a different committer', async () => {
      const { store, rotation } = await setup()
      await store.publish(rotation)
      await expect(store.publish({ ...rotation, senderDID: 'did:key:bob' })).rejects.toSatisfy(
        hasHubReason('INVALID_STATEMENT'),
      )
    })

    test('refuses rotation from a superseded parent', async () => {
      const { store, chain, root, rotation, adopt } = await setup()
      await store.publish(rotation)
      await adopt()
      await expect(
        store.publish(rotationFixture({ chain, parent: root, seed: 21 })),
      ).rejects.toSatisfy(hasHubReason('SUPERSEDED'))
    })

    test('refuses a spent delegation nonce and writes nothing', async () => {
      const { store, chain, root, rotation, node } = await setup()
      rotation.chain.delegationNonce = crypto.randomUUID()
      const first = await store.publish(rotation)
      const next = rotationFixture({
        chain,
        parent: root,
        seed: 21,
        expectedHead: first.sequenceID,
        delegationNonce: rotation.chain.delegationNonce,
      })
      await expect(store.publish(next)).rejects.toSatisfy(hasHubReason('INVALID_STATEMENT'))
      expect(await node(next.chain.child.nodeID)).toBeNull()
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
              expect: await expectation({ store, chainID: chain.chainID, did: DID }),
            },
          })
        ).head,
      ).toBe(first.sequenceID)
    })

    for (const state of ['superseded', 'dead'] as const) {
      test(`publish at a ${state} node returns ${state === 'dead' ? 'superseded' : 'stale epoch'}`, async () => {
        const { store, chain, root, rotation, adopt, proof, topicIDs } = await setup()
        await store.bindTopics({ chainID: chain.chainID, did: DID, topicIDs: [topicIDs[2]] })
        const first = await store.publish(rotation)
        const sibling = rotationFixture({
          chain,
          parent: root,
          seed: 21,
          expectedHead: first.sequenceID,
        })
        await store.publish(sibling)
        await store.recordProof({
          ...proof,
          nodeID: state === 'dead' ? sibling.chain.child.nodeID : root.nodeID,
        })
        await adopt()
        await expect(
          store.publish({
            senderDID: DID,
            topicID: topicIDs[2],
            payload: new Uint8Array([1]),
            chain: {
              kind: 'member',
              chainID: chain.chainID,
              nodeID: state === 'dead' ? sibling.chain.child.nodeID : root.nodeID,
            },
          }),
        ).rejects.toSatisfy(hasHubReason(state === 'dead' ? 'SUPERSEDED' : 'STALE_EPOCH'))
      })
    }

    test('a witness proof adopts the child and kills sibling subtrees', async () => {
      const { store, chain, root, rotation, proof, node } = await setup()
      const first = await store.publish(rotation)
      const sibling = rotationFixture({
        chain,
        parent: root,
        seed: 21,
        expectedHead: first.sequenceID,
      })
      const second = await store.publish(sibling)
      const grandchild = rotationFixture({
        chain,
        parent: { ...sibling.chain.child, acceptedSeq: second.sequenceID },
        seed: 22,
        delegationNonce: crypto.randomUUID(),
      })
      await store.publish(grandchild)
      await store.recordProof({ ...proof, did: 'did:key:bob' })
      expect(
        await store.recordProof({
          ...proof,
          did: 'did:key:bob',
          nodeID: rotation.chain.child.nodeID,
        }),
      ).toMatchObject({ adoptedChild: rotation.chain.child.nodeID })
      expect((await node(root.nodeID))?.state).toBe('superseded')
      expect((await node(sibling.chain.child.nodeID))?.state).toBe('dead')
      expect((await node(grandchild.chain.child.nodeID))?.state).toBe('dead')
    })

    test('a historical proof at the parent still makes a witness', async () => {
      const { store, chain, root, rotation, proof, node } = await setup()
      rotation.chain.delegationNonce = crypto.randomUUID()
      const first = await store.publish(rotation)
      const sibling = rotationFixture({
        chain,
        parent: root,
        seed: 21,
        delegationNonce: crypto.randomUUID(),
        expectedHead: first.sequenceID,
      })
      const second = await store.publish(sibling)
      const elsewhere = rotationFixture({
        chain,
        parent: { ...sibling.chain.child, acceptedSeq: second.sequenceID },
        seed: 22,
        delegationNonce: crypto.randomUUID(),
      })
      await store.publish(elsewhere)
      const witness = { ...proof, did: 'did:key:bob' }
      await store.recordProof(witness)
      await store.recordProof({ ...witness, nodeID: elsewhere.chain.child.nodeID })
      expect(await store.getProof(witness)).toMatchObject({
        epochProven: true,
        revision: 2,
      })
      await store.recordProof({ ...witness, nodeID: rotation.chain.child.nodeID })
      expect((await node(root.nodeID))?.adoptedChild).toBe(rotation.chain.child.nodeID)
      expect((await node(sibling.chain.child.nodeID))?.state).toBe('dead')
    })

    test('a second witness proving the adopted child succeeds', async () => {
      const { store, rotation, proof, adopt } = await setup()
      await store.publish(rotation)
      await store.recordProof({ ...proof, did: 'did:key:bob' })
      await adopt()
      await expect(
        store.recordProof({ ...proof, did: 'did:key:bob', nodeID: rotation.chain.child.nodeID }),
      ).resolves.toMatchObject({ live: true, adoptedChild: rotation.chain.child.nodeID })
    })

    test("the committer's own proof does not adopt", async () => {
      const { store, rotation, proof, root, node } = await setup()
      await store.publish(rotation)
      await store.recordProof({ ...proof, nodeID: rotation.chain.child.nodeID })
      expect((await node(root.nodeID))?.state).toBe('live')
    })

    test('a proof returns the unadopted parent edge despite an adopted descendant', async () => {
      const { store, chain, root, rotation, proof, adopt, node } = await setup()
      const first = await store.publish(rotation)
      await store.recordProof({ ...proof, nodeID: rotation.chain.child.nodeID })
      const second = rotationFixture({
        chain,
        parent: { ...rotation.chain.child, acceptedSeq: first.sequenceID },
        seed: 21,
      })
      await store.publish(second)
      await adopt({ parentID: rotation.chain.child.nodeID, childID: second.chain.child.nodeID })
      expect(await node(rotation.chain.child.nodeID)).toMatchObject({
        adoptedChild: second.chain.child.nodeID,
        state: 'superseded',
      })
      expect(await node(root.nodeID)).toEqual(root)

      const result = await store.recordProof({ ...proof, nodeID: rotation.chain.child.nodeID })
      expect(await node(root.nodeID)).toEqual(root)
      expect(result.adoptedChild).toBeNull()
    })

    test('a root proof returns no adopted child after the root adopts a child', async () => {
      const { store, root, rotation, proof, adopt, node } = await setup()
      await store.publish(rotation)
      await adopt()
      expect(await node(root.nodeID)).toMatchObject({
        adoptedChild: rotation.chain.child.nodeID,
        state: 'superseded',
      })
      expect((await store.recordProof(proof)).adoptedChild).toBeNull()
    })

    test('controller adoption requires the next sequence', async () => {
      const { store, rotation, adopt, chain } = await setup()
      await store.publish(rotation)
      await expect(adopt({ childID: rotation.chain.child.nodeID, seq: 2 })).rejects.toSatisfy(
        hasHubReason('CONTROLLER_STALE'),
      )
      await adopt()
      expect((await store.getChain({ chainID: chain.chainID }))?.chain.controllerSeq).toBe(1)
    })

    test('controller adoption with a superseded controller key is stale', async () => {
      const { store, rotation, adopt } = await setup()
      await store.publish(rotation)
      await expect(
        adopt({
          childID: rotation.chain.child.nodeID,
          seq: 1,
          controllerKey: fixture(10).chain.controllerKey,
        }),
      ).rejects.toSatisfy(hasHubReason('CONTROLLER_STALE'))
    })

    test('controller adoption of an adopted child is a no-op', async () => {
      const { store, rotation, adopt, chain } = await setup()
      await store.publish(rotation)
      await adopt()
      await adopt({ childID: rotation.chain.child.nodeID, seq: 99 })
      expect((await store.getChain({ chainID: chain.chainID }))?.chain.controllerSeq).toBe(1)
    })

    test('controller adoption after a sibling won returns superseded', async () => {
      const { store, rotation, adopt, chain, root } = await setup()
      const first = await store.publish(rotation)
      const sibling = rotationFixture({
        chain,
        parent: root,
        seed: 21,
        expectedHead: first.sequenceID,
      })
      await store.publish(sibling)
      await adopt()
      await expect(adopt({ childID: sibling.chain.child.nodeID, seq: 2 })).rejects.toSatisfy(
        hasHubReason('SUPERSEDED'),
      )
    })

    test('a handover swaps the controller key only on adoption', async () => {
      const { store, chain, root, adopt } = await setup()
      const nextKey = fixture(10).chain.controllerKey
      const rotation = rotationFixture({ chain, parent: root, handoverKey: nextKey })
      await store.publish(rotation)
      expect((await store.getChain({ chainID: chain.chainID }))?.controllerKey).toEqual(
        chain.controllerKey,
      )
      await adopt({ childID: rotation.chain.child.nodeID })
      expect(await store.getChain({ chainID: chain.chainID })).toMatchObject({
        controllerKey: nextKey,
        chain: { handoverCount: 1 },
        handovers: [rotation.chain.child.handover],
      })
    })

    test('adopting a handover below an unadopted ancestor swaps the current controller', async () => {
      const { store, chain, rotation, adopt, proof } = await setup()
      const first = await store.publish(rotation)
      await store.recordProof({ ...proof, nodeID: rotation.chain.child.nodeID })
      const nextKey = fixture(10).chain.controllerKey
      const second = rotationFixture({
        chain,
        parent: { ...rotation.chain.child, acceptedSeq: first.sequenceID },
        seed: 21,
        handoverKey: nextKey,
      })
      const accepted = await store.publish(second)
      await adopt({
        childID: second.chain.child.nodeID,
        seq: 1,
        controllerKey: chain.controllerKey,
        parentID: rotation.chain.child.nodeID,
      })
      expect((await store.getChain({ chainID: chain.chainID }))?.controllerKey).toEqual(nextKey)
      const third = rotationFixture({
        chain,
        parent: { ...second.chain.child, acceptedSeq: accepted.sequenceID },
        seed: 22,
        delegationNonce: crypto.randomUUID(),
      })
      await store.publish(third)
      await expect(
        adopt({
          childID: third.chain.child.nodeID,
          seq: 2,
          controllerKey: chain.controllerKey,
          parentID: second.chain.child.nodeID,
        }),
      ).rejects.toSatisfy(hasHubReason('CONTROLLER_STALE'))
      await adopt({
        childID: third.chain.child.nodeID,
        seq: 2,
        controllerKey: nextKey,
        parentID: second.chain.child.nodeID,
      })
    })

    for (const operation of ['publish', 'subscribe'] as const) {
      test(`${operation} rechecks a newly bound topic without chain authority`, async () => {
        const { store, chain, topicIDs } = await setup()
        const topicID = topicIDs[2]
        expect(await store.getTopicBinding({ topicID })).toBeNull()
        await store.bindTopics({ chainID: chain.chainID, did: DID, topicIDs: [topicID] })
        const result =
          operation === 'publish'
            ? store.publish({
                senderDID: DID,
                topicID,
                payload: new Uint8Array([1]),
                retain: 'log',
              })
            : store.subscribe({ subscriberDID: DID, topicID })
        await expect(result).rejects.toSatisfy(hasHubReason('PROOF_REQUIRED'))
        expect(await store.getSubscribers({ topicID })).toEqual([])
      })

      test(`${operation} requires matching binding chain and kind`, async () => {
        const { store, chain } = await setup()
        for (const authority of [
          { chainID: chain.chainID, kind: 'member' as const, nodeID: chain.rootID },
          { chainID: fixture(10).chain.chainID, kind: 'rendezvous' as const },
        ]) {
          const topicID = chain.rendezvousTopicID
          const result =
            operation === 'publish'
              ? store.publish({
                  senderDID: DID,
                  topicID,
                  payload: new Uint8Array([1]),
                  chain: authority,
                })
              : store.subscribe({ subscriberDID: DID, topicID, chain: authority })
          await expect(result).rejects.toSatisfy(hasHubReason('INVALID_STATEMENT'))
        }
      })
    }

    test('rotation requires a commit binding', async () => {
      const { store, chain, rotation } = await setup()
      await expect(
        store.publish({ ...rotation, topicID: chain.rendezvousTopicID }),
      ).rejects.toSatisfy(hasHubReason('INVALID_STATEMENT'))
    })

    test('controller adoption of a missing chain reports an unknown node', async () => {
      const { store, chain, root, rotation } = await setup()
      await expect(
        store.adoptByController({
          chainID: fixture(10).chain.chainID,
          parentID: root.nodeID,
          childID: rotation.chain.child.nodeID,
          seq: 1,
          controllerKey: chain.controllerKey,
        }),
      ).rejects.toSatisfy(hasHubReason('NODE_UNKNOWN'))
    })

    test('historical proofs at a rejected child are recorded regardless of parent proof history', async () => {
      const { store, chain, root, rotation, adopt } = await setup()
      const accepted = await store.publish(rotation)
      const sibling = rotationFixture({
        chain,
        parent: root,
        seed: 21,
        expectedHead: accepted.sequenceID,
      })
      await store.publish(sibling)
      await store.recordProof({
        chainID: chain.chainID,
        did: 'did:key:witness',
        nodeID: root.nodeID,
      })
      await adopt()
      for (const did of ['did:key:witness', 'did:key:newcomer']) {
        await expect(
          store.recordProof({ chainID: chain.chainID, did, nodeID: sibling.chain.child.nodeID }),
        ).resolves.toMatchObject({ live: false })
        expect(await store.getProof({ chainID: chain.chainID, did })).toMatchObject({
          epochProven: true,
        })
      }
    })

    test('adopting a sibling without handovers restores the initial controller', async () => {
      const { store, chain, root, adopt } = await setup()
      const firstKey = fixture(10).chain.controllerKey
      const first = rotationFixture({ chain, parent: root, handoverKey: firstKey })
      const accepted = await store.publish(first)
      const sibling = rotationFixture({
        chain,
        parent: root,
        seed: 21,
        expectedHead: accepted.sequenceID,
      })
      const siblingAccepted = await store.publish(sibling)
      const grandchild = rotationFixture({
        chain,
        parent: { ...first.chain.child, acceptedSeq: accepted.sequenceID },
        seed: 22,
        delegationNonce: crypto.randomUUID(),
      })
      await store.publish(grandchild)
      await adopt({ childID: grandchild.chain.child.nodeID, parentID: first.chain.child.nodeID })
      expect((await store.getChain({ chainID: chain.chainID }))?.controllerKey).toEqual(firstKey)
      await adopt({ childID: sibling.chain.child.nodeID, seq: 2, controllerKey: firstKey })
      expect(await store.getChain({ chainID: chain.chainID })).toMatchObject({
        controllerKey: chain.initialControllerKey,
        chain: { handoverCount: 0 },
        handovers: [],
      })
      expect(
        (await store.getNode({ chainID: chain.chainID, nodeID: grandchild.chain.child.nodeID }))
          ?.state,
      ).toBe('dead')
      const next = rotationFixture({
        chain,
        parent: { ...sibling.chain.child, acceptedSeq: siblingAccepted.sequenceID },
        seed: 23,
        delegationNonce: crypto.randomUUID(),
      })
      await store.publish(next)
      const target = {
        childID: next.chain.child.nodeID,
        parentID: sibling.chain.child.nodeID,
        seq: 3,
      }
      await expect(adopt({ ...target, controllerKey: firstKey })).rejects.toSatisfy(
        hasHubReason('CONTROLLER_STALE'),
      )
      await adopt({ ...target, controllerKey: chain.controllerKey })
    })

    async function memberState(store: HubStore, data: ChainFixture) {
      return {
        view: await store.getChainView({ chainID: data.chain.chainID }),
        pending: await store.fetch({ recipientDID: 'did:key:bob' }),
        frames: await Promise.all(
          data.topicIDs.map(async (topicID) => ({
            binding: await store.getTopicBinding({ topicID }),
            frame: (await store.getSubscribers({ topicID })).includes('did:key:bob')
              ? await store
                  .fetchTopic({
                    subscriberDID: 'did:key:bob',
                    topicID,
                    read: {
                      chainID: data.chain.chainID,
                      expect: {
                        version:
                          (await store.getChainVersion({ chainID: data.chain.chainID })) ?? 0,
                        proof: {
                          did: 'did:key:bob',
                          revision:
                            (
                              await store.getProof({
                                chainID: data.chain.chainID,
                                did: 'did:key:bob',
                              })
                            )?.revision ?? 0,
                        },
                      },
                    },
                  })
                  .catch((error: unknown) => {
                    if (hasHubReason('STALE_VIEW')(error)) return 'STALE_VIEW'
                    if (hasHubReason('PROOF_REQUIRED')(error)) return 'PROOF_REQUIRED'
                    throw error
                  })
              : null,
          })),
        ),
        occupancy: await store.occupancy?.(),
      }
    }

    function declaredMember(params: { chainID: string; topicID: string; nodeID: string }) {
      return {
        senderDID: DID,
        topicID: params.topicID,
        payload: new Uint8Array([1, 2]),
        retain: 'log' as const,
        publishID: crypto.randomUUID(),
        attribution: { account: DID, actor: DID, via: 'direct' as const },
        chain: { kind: 'member' as const, chainID: params.chainID, nodeID: params.nodeID },
      }
    }

    test('shared DID inserts at its declared sealing node', async () => {
      const data = await setup()
      const { store, chain, root, rotation, topicIDs, proof } = data
      const topicID = topicIDs[2]
      await store.bindTopics({ chainID: chain.chainID, did: DID, topicIDs: [topicID] })
      await store.subscribe({
        subscriberDID: 'did:key:bob',
        topicID,
        chain: { chainID: chain.chainID, kind: 'member' },
      })
      await store.publish(rotation)
      const P = root.nodeID
      const C = rotation.chain.child.nodeID
      await store.recordProof({ ...proof, nodeID: C })
      const input = declaredMember({ chainID: chain.chainID, topicID, nodeID: P })
      const pResult = await store.publish(input)
      await store.recordProof(proof)
      const cResult = await store.publish({
        ...input,
        publishID: crypto.randomUUID(),
        chain: { ...input.chain, nodeID: C },
      })
      const frames = (await store.fetch({ recipientDID: 'did:key:bob' })).messages
      const fetchedP = frames.find((frame) => frame.sequenceID === pResult.sequenceID)
      const fetchedC = frames.find((frame) => frame.sequenceID === cResult.sequenceID)
      expect([pResult.nodeID, cResult.nodeID, fetchedP?.nodeID, fetchedC?.nodeID]).toEqual([
        P,
        C,
        P,
        C,
      ])
      const parent = await store.getNode({ chainID: chain.chainID, nodeID: C })
      if (parent == null) throw new Error('Missing child')
      const next = rotationFixture({ chain, parent, seed: 21 })
      await store.publish(next)
      await data.adopt({ parentID: C, childID: next.chain.child.nodeID })
      expect((await store.publish({ ...input, publishID: crypto.randomUUID() })).nodeID).toBe(P)
      await expect(
        store.bindTopics({ chainID: chain.chainID, did: DID, topicIDs: [topicIDs[3]] }),
      ).resolves.toBeUndefined()
    })

    test.each([
      { deadLast: false, lateP: false },
      { deadLast: false, lateP: true },
      { deadLast: true, lateP: false },
      { deadLast: true, lateP: true },
    ])(
      'binding finds any live proof (deadLast $deadLast, lateP $lateP)',
      async ({ deadLast, lateP }) => {
        const { store, chain, root, rotation, proof, topicIDs, adopt } = await setup()
        await store.publish(rotation)
        const C = rotation.chain.child
        await store.recordProof({ ...proof, nodeID: C.nodeID })
        if (deadLast) {
          const sibling = rotationFixture({
            chain,
            parent: root,
            seed: 22,
            expectedHead: (
              await store.getChainView({ chainID: chain.chainID })
            )?.commitHeadByNode.get(root.nodeID),
          })
          await store.publish(sibling)
          await store.recordProof({ ...proof, nodeID: sibling.chain.child.nodeID })
          await adopt({ childID: C.nodeID })
          await store.recordProof({ ...proof, nodeID: C.nodeID })
          const did = 'did:key:live-child'
          await store.recordProof({ ...proof, did, nodeID: C.nodeID })
          await store.recordProof({ ...proof, did, nodeID: sibling.chain.child.nodeID })
          if (lateP) await store.recordProof({ ...proof, did, nodeID: C.nodeID })
          await expect(
            store.bindTopics({ chainID: chain.chainID, did, topicIDs: [topicIDs[2]] }),
          ).resolves.toBeUndefined()
        } else {
          const parent = await store.getNode({ chainID: chain.chainID, nodeID: C.nodeID })
          if (parent == null) throw new Error('Missing child')
          const next = rotationFixture({ chain, parent, seed: 21 })
          await store.publish(next)
          await adopt({ parentID: C.nodeID, childID: next.chain.child.nodeID })
          if (lateP) await store.recordProof(proof)
          await expect(
            store.bindTopics({ chainID: chain.chainID, did: DID, topicIDs: [topicIDs[2]] }),
          ).resolves.toBeUndefined()
        }
      },
    )

    test('member refusals leave no state', async () => {
      const data = await setup()
      const { store, chain, root, rotation, topicIDs, proof, adopt } = data
      const topicID = topicIDs[2]
      await store.bindTopics({ chainID: chain.chainID, did: DID, topicIDs: [topicID] })
      await store.subscribe({
        subscriberDID: 'did:key:bob',
        topicID,
        chain: { chainID: chain.chainID, kind: 'member' },
      })
      const first = await store.publish(rotation)
      const sibling = rotationFixture({
        chain,
        parent: root,
        seed: 22,
        expectedHead: first.sequenceID,
      })
      await store.publish(sibling)
      await store.recordProof({ ...proof, nodeID: sibling.chain.child.nodeID })
      await adopt()
      const input = declaredMember({ chainID: chain.chainID, topicID, nodeID: root.nodeID })
      for (const [nodeID, error] of [
        ['unknown', 'NODE_UNKNOWN'],
        [rotation.chain.child.nodeID, 'PROOF_REQUIRED'],
        [root.nodeID, 'STALE_EPOCH'],
        [sibling.chain.child.nodeID, 'SUPERSEDED'],
      ] as const) {
        for (const publishID of [input.publishID, undefined]) {
          const beforeRejectedAttempt = await memberState(store, data)
          await expect(
            store.publish({ ...input, publishID, chain: { ...input.chain, nodeID } }),
          ).rejects.toSatisfy(hasHubReason(error))
          const afterRejectedAttempt = await memberState(store, data)
          expect(afterRejectedAttempt).toEqual(beforeRejectedAttempt)
        }
      }
      for (const [did, nodes, rendezvous, error] of [
        ['did:key:none', [], false, 'PROOF_REQUIRED'],
        ['did:key:r-only', [], true, 'PROOF_REQUIRED'],
        ['did:key:dead', [sibling.chain.child.nodeID], false, 'SUPERSEDED'],
        ['did:key:mixed', [root.nodeID, sibling.chain.child.nodeID], false, 'STALE_EPOCH'],
      ] as const) {
        for (const nodeID of nodes) await store.recordProof({ ...proof, did, nodeID })
        if (rendezvous) await store.recordRendezvousProof({ chainID: chain.chainID, did })
        const beforeRejectedAttempt = await memberState(store, data)
        await expect(
          store.bindTopics({ chainID: chain.chainID, did, topicIDs: [topicIDs[3]] }),
        ).rejects.toSatisfy(hasHubReason(error))
        await expect(
          store.publish({
            ...input,
            senderDID: did,
            chain: { ...input.chain, nodeID: nodes[0] ?? root.nodeID },
          }),
        ).rejects.toSatisfy(
          hasHubReason(
            nodes.length === 0
              ? 'PROOF_REQUIRED'
              : nodes[0] === root.nodeID
                ? 'STALE_EPOCH'
                : 'SUPERSEDED',
          ),
        )
        expect(await store.getTopicBinding({ topicID: topicIDs[3] })).toBeNull()
        expect(await memberState(store, data)).toEqual(beforeRejectedAttempt)
      }
      await store.recordProof({ ...proof, nodeID: rotation.chain.child.nodeID })
      await expect(
        store.publish({ ...input, chain: { ...input.chain, nodeID: rotation.chain.child.nodeID } }),
      ).resolves.toMatchObject({ deduped: false })
    })

    test('member retry survives epoch advance', async () => {
      const data = await setup()
      const { store, chain, root, rotation, topicIDs, proof, adopt } = data
      const topicID = topicIDs[2]
      await store.bindTopics({ chainID: chain.chainID, did: DID, topicIDs: [topicID] })
      await store.subscribe({
        subscriberDID: 'did:key:bob',
        topicID,
        chain: { chainID: chain.chainID, kind: 'member' },
      })
      const input = declaredMember({ chainID: chain.chainID, topicID, nodeID: root.nodeID })
      const first = await store.publish(input)
      const accepted = await store.publish(rotation)
      const sibling = rotationFixture({
        chain,
        parent: root,
        seed: 22,
        expectedHead: accepted.sequenceID,
      })
      await store.publish(sibling)
      await store.recordProof({ ...proof, nodeID: sibling.chain.child.nodeID })
      const deadInput = {
        ...input,
        publishID: crypto.randomUUID(),
        chain: { ...input.chain, nodeID: sibling.chain.child.nodeID },
      }
      const deadFirst = await store.publish(deadInput)
      await adopt()
      const C = rotation.chain.child.nodeID
      await expect(
        store.publish({ ...input, payload: new Uint8Array([9]) }),
      ).resolves.toMatchObject({
        sequenceID: first.sequenceID,
        nodeID: root.nodeID,
        deduped: true,
        storedBytes: 0,
      })
      await expect(
        store.publish({ ...input, chain: { ...input.chain, nodeID: C } }),
      ).rejects.toSatisfy(hasHubReason('PROOF_REQUIRED'))
      await store.recordProof({ ...proof, nodeID: C })
      const beforeRetry = await memberState(store, data)
      for (const nodeID of [root.nodeID, C]) {
        const retry = await store.publish({
          ...input,
          payload: new Uint8Array([9]),
          chain: { ...input.chain, nodeID },
        })
        expect(retry).toMatchObject({
          sequenceID: first.sequenceID,
          nodeID: root.nodeID,
          deduped: true,
          storedBytes: 0,
        })
        expect(await memberState(store, data)).toEqual(beforeRetry)
      }
      expect(
        beforeRetry.pending.messages.find((frame) => frame.sequenceID === first.sequenceID)
          ?.payload,
      ).toEqual(input.payload)
      await expect(
        store.publish({ ...input, chain: { ...input.chain, nodeID: 'unknown' } }),
      ).rejects.toSatisfy(hasHubReason('NODE_UNKNOWN'))
      await expect(store.publish({ ...input, senderDID: 'did:key:bob' })).rejects.toSatisfy(
        hasHubReason('PROOF_REQUIRED'),
      )
      await store.recordProof({ ...proof, did: 'did:key:bob', nodeID: C })
      const afterBobProof = await memberState(store, data)
      await expect(
        store.publish({ ...input, senderDID: 'did:key:bob', chain: { ...input.chain, nodeID: C } }),
      ).rejects.toSatisfy(hasHubReason('INVALID_STATEMENT'))
      await expect(store.publish({ ...input, publishID: crypto.randomUUID() })).rejects.toSatisfy(
        hasHubReason('STALE_EPOCH'),
      )
      expect(await memberState(store, data)).toEqual(afterBobProof)
      const parent = await store.getNode({ chainID: chain.chainID, nodeID: C })
      if (parent == null) throw new Error('Missing child')
      const recovery = rotationFixture({ chain, parent, seed: 23 })
      await store.publish(recovery)
      await adopt({ parentID: C, childID: recovery.chain.child.nodeID, seq: 2 })
      await store.recordProof({ ...proof, nodeID: recovery.chain.child.nodeID })
      const beforeRecoveryRetry = await memberState(store, data)
      await expect(store.publish(input)).resolves.toMatchObject({
        sequenceID: first.sequenceID,
        nodeID: root.nodeID,
        deduped: true,
        storedBytes: 0,
      })
      await expect(store.publish({ ...input, publishID: crypto.randomUUID() })).rejects.toSatisfy(
        hasHubReason('STALE_EPOCH'),
      )
      await expect(
        store.publish({ ...deadInput, payload: new Uint8Array([9]) }),
      ).resolves.toMatchObject({
        sequenceID: deadFirst.sequenceID,
        nodeID: sibling.chain.child.nodeID,
        deduped: true,
        storedBytes: 0,
      })
      await expect(
        store.publish({ ...deadInput, publishID: crypto.randomUUID() }),
      ).rejects.toSatisfy(hasHubReason('SUPERSEDED'))
      expect(await memberState(store, data)).toEqual(beforeRecoveryRetry)
    })

    test('adoption and member insert have a serial outcome', async () => {
      const { store, chain, root, rotation, topicIDs, adopt } = await setup()
      const topics = topicIDs.slice(2)
      await store.bindTopics({ chainID: chain.chainID, did: DID, topicIDs: topics })
      for (const topicID of topics) {
        await store.subscribe({
          subscriberDID: 'did:key:bob',
          topicID,
          chain: { chainID: chain.chainID, kind: 'member' },
        })
      }
      await store.publish(rotation)
      const inputs = topics.map((topicID) =>
        declaredMember({ chainID: chain.chainID, topicID, nodeID: root.nodeID }),
      )
      const results = await Promise.allSettled([
        ...inputs.map((input) => store.publish(input)),
        adopt(),
      ])
      expect(results.at(-1)?.status).toBe('fulfilled')
      const frames = (await store.fetch({ recipientDID: 'did:key:bob' })).messages
      const inserts = results.slice(0, -1)
      expect(frames).toHaveLength(inserts.filter((insert) => insert.status === 'fulfilled').length)
      for (const [index, insert] of inserts.entries()) {
        const input = inputs[index]
        if (input == null) throw new Error('Missing member input')
        if (insert.status === 'fulfilled') {
          expect(insert.value).toMatchObject({ nodeID: root.nodeID })
          expect(frames.find((frame) => frame.topicID === input.topicID)).toMatchObject({
            nodeID: root.nodeID,
            payload: input.payload,
          })
        } else {
          expect(insert.reason).toSatisfy(hasHubReason('STALE_EPOCH'))
          expect(frames.some((frame) => frame.topicID === input.topicID)).toBe(false)
        }
        await expect(store.publish({ ...input, publishID: crypto.randomUUID() })).rejects.toSatisfy(
          hasHubReason('STALE_EPOCH'),
        )
      }
    })

    test('member publish requires a live epoch proof', async () => {
      const store = await createStore()
      const { chain, root, topicIDs } = fixture()
      await store.registerChain({ chain, root })
      await store.recordProof({
        chainID: chain.chainID,
        did: 'did:key:binder',
        nodeID: root.nodeID,
      })
      await store.bindTopics({
        chainID: chain.chainID,
        did: 'did:key:binder',
        topicIDs: [topicIDs[2]],
      })
      const input: PublishParams = {
        senderDID: DID,
        topicID: topicIDs[2],
        payload: new Uint8Array([1]),
        retain: 'log',
        chain: { kind: 'member', chainID: chain.chainID, nodeID: root.nodeID },
      }
      await expect(store.publish(input)).rejects.toSatisfy(hasHubReason('PROOF_REQUIRED'))
      await store.recordRendezvousProof({ chainID: chain.chainID, did: DID })
      await expect(store.publish(input)).rejects.toSatisfy(hasHubReason('PROOF_REQUIRED'))
      await store.recordProof({ chainID: chain.chainID, did: DID, nodeID: root.nodeID })
      await store.publish(input)
      await expect(
        store.publish(rotationFixture({ chain, parent: root, expectedHead: null })),
      ).resolves.toMatchObject({ deduped: false })
    })

    test('rendezvous publish accepts rendezvous or epoch proof', async () => {
      const store = await createStore()
      const { chain, root } = fixture()
      await store.registerChain({ chain, root })
      const input: PublishParams = {
        senderDID: DID,
        topicID: chain.rendezvousTopicID,
        payload: new Uint8Array([1]),
        retain: 'log',
        chain: { kind: 'rendezvous', chainID: chain.chainID },
      }
      await expect(store.publish(input)).rejects.toSatisfy(hasHubReason('PROOF_REQUIRED'))
      await store.recordRendezvousProof({ chainID: chain.chainID, did: DID })
      await expect(store.publish(input)).resolves.toMatchObject({ outcome: 'inserted' })
      await store.recordProof({ chainID: chain.chainID, did: 'did:key:bob', nodeID: root.nodeID })
      await expect(store.publish({ ...input, senderDID: 'did:key:bob' })).resolves.toMatchObject({
        outcome: 'inserted',
      })
    })

    test('a member mailbox publish without recipients leaves no retained frame', async () => {
      const { store, chain, root, topicIDs } = await setup()
      await store.bindTopics({ chainID: chain.chainID, did: DID, topicIDs: [topicIDs[2]] })
      await expect(
        store.publish({
          senderDID: DID,
          topicID: topicIDs[2],
          payload: new Uint8Array([1]),
          chain: { kind: 'member', chainID: chain.chainID, nodeID: root.nodeID },
        }),
      ).resolves.toMatchObject({ outcome: 'no-recipients' })
      await store.subscribe({
        subscriberDID: DID,
        topicID: topicIDs[2],
        chain: { kind: 'member', chainID: chain.chainID },
      })
      await expect(
        store.fetchTopic({
          subscriberDID: DID,
          topicID: topicIDs[2],
          read: {
            chainID: chain.chainID,
            expect: await expectation({ store, chainID: chain.chainID, did: DID }),
          },
        }),
      ).resolves.toMatchObject({ messages: [], head: null })
    })

    test('path heads are independent across branches and survive trim', async () => {
      const { store, chain, root, rotation } = await setup()
      const first = await store.publish(rotation)
      await store.publish(
        rotationFixture({ chain, parent: root, seed: 21, expectedHead: first.sequenceID }),
      )
      const parent = { ...rotation.chain.child, acceptedSeq: first.sequenceID }
      await store.recordProof({ chainID: chain.chainID, did: DID, nodeID: parent.nodeID })
      const member = await store.publish(rotationFixture({ chain, parent, seed: 24 }))
      await store.trim({ topicID: chain.commitTopicID, before: '999999999999' })
      await expect(store.publish(rotationFixture({ chain, parent, seed: 22 }))).rejects.toSatisfy(
        hasHubReason('HEAD_MISMATCH'),
      )
      await expect(
        store.publish(
          rotationFixture({ chain, parent, seed: 22, expectedHead: member.sequenceID }),
        ),
      ).resolves.toMatchObject({ outcome: 'inserted' })
      await expect(
        store.publish(
          rotationFixture({
            chain,
            parent: { ...root, acceptedSeq: first.sequenceID },
            seed: 23,
            delegationNonce: crypto.randomUUID(),
            expectedHead: (
              await store.findAcceptedRotation({
                chainID: chain.chainID,
                publishID: rotation.publishID as string,
              })
            )?.acceptedSeq,
          }),
        ),
      ).rejects.toSatisfy(hasHubReason('HEAD_MISMATCH'))
    })

    test('a witness handover swaps the controller without advancing its sequence', async () => {
      const { store, chain, root, proof } = await setup()
      const nextKey = fixture(10).chain.controllerKey
      const rotation = rotationFixture({ chain, parent: root, handoverKey: nextKey })
      await store.publish(rotation)
      await store.recordProof({ ...proof, did: 'did:key:bob' })
      await store.recordProof({ ...proof, did: 'did:key:bob', nodeID: rotation.chain.child.nodeID })
      expect(await store.getChain({ chainID: chain.chainID })).toMatchObject({
        controllerKey: nextKey,
        chain: { controllerSeq: 0, handoverCount: 1 },
      })
    })

    test('adopting a sibling handover replaces an equally long controller path', async () => {
      const { store, chain, root, adopt } = await setup()
      const firstKey = fixture(10).chain.controllerKey
      const secondKey = fixture(30).chain.controllerKey
      const first = rotationFixture({ chain, parent: root, handoverKey: firstKey })
      const accepted = await store.publish(first)
      const sibling = rotationFixture({
        chain,
        parent: root,
        seed: 21,
        expectedHead: accepted.sequenceID,
        handoverKey: secondKey,
      })
      await store.publish(sibling)
      const grandchild = rotationFixture({
        chain,
        parent: { ...first.chain.child, acceptedSeq: accepted.sequenceID },
        seed: 22,
        delegationNonce: crypto.randomUUID(),
      })
      await store.publish(grandchild)
      await adopt({
        childID: grandchild.chain.child.nodeID,
        seq: 1,
        controllerKey: chain.controllerKey,
        parentID: first.chain.child.nodeID,
      })
      expect((await store.getChain({ chainID: chain.chainID }))?.controllerKey).toEqual(firstKey)
      await adopt({ childID: sibling.chain.child.nodeID, seq: 2, controllerKey: firstKey })
      expect(await store.getChain({ chainID: chain.chainID })).toMatchObject({
        controllerKey: secondKey,
        chain: { handoverCount: 1 },
        handovers: [sibling.chain.child.handover],
      })
    })

    test('adopting an ancestor preserves the deepest adopted handover', async () => {
      const { store, chain, root, adopt } = await setup()
      const firstKey = fixture(10).chain.controllerKey
      const secondKey = fixture(30).chain.controllerKey
      const first = rotationFixture({ chain, parent: root, handoverKey: firstKey })
      const accepted = await store.publish(first)
      const second = rotationFixture({
        chain,
        parent: { ...first.chain.child, acceptedSeq: accepted.sequenceID },
        seed: 21,
        handoverKey: secondKey,
        delegationNonce: crypto.randomUUID(),
      })
      await store.publish(second)
      await adopt({
        childID: second.chain.child.nodeID,
        seq: 1,
        controllerKey: chain.controllerKey,
        parentID: first.chain.child.nodeID,
      })
      await adopt({ childID: first.chain.child.nodeID, seq: 2, controllerKey: secondKey })
      expect(await store.getChain({ chainID: chain.chainID })).toMatchObject({
        controllerKey: secondKey,
        chain: { controllerSeq: 2, handoverCount: 2 },
        handovers: [first.chain.child.handover, second.chain.child.handover],
      })
    })

    test('unbound publish dedup is unchanged', async () => {
      const store = await createStore()
      const input = {
        senderDID: DID,
        topicID: fixture().topicIDs[2],
        payload: new Uint8Array([1]),
        publishID: crypto.randomUUID(),
        retain: 'log' as const,
      }
      const first = await store.publish(input)
      expect(await store.publish(input)).toMatchObject({
        sequenceID: first.sequenceID,
        deduped: true,
      })
    })

    test('registers once and is idempotent', async () => {
      const store = await createStore()
      const { chain, root } = fixture()
      expect(await store.getChain({ chainID: chain.chainID })).toBeNull()
      expect(await store.registerChain({ chain, root })).toBe('registered')
      expect(await store.registerChain({ chain: structuredClone(chain), root })).toBe('existing')
      expect(await store.getChain({ chainID: chain.chainID })).toEqual({
        chain,
        handovers: [],
        controllerKey: chain.controllerKey,
      })
      expect(await store.getNode({ chainID: chain.chainID, nodeID: root.nodeID })).toEqual(root)
      for (const [topicID, kind] of [
        [chain.commitTopicID, 'commit'],
        [chain.rendezvousTopicID, 'rendezvous'],
      ] as const) {
        expect(await store.getTopicBinding({ topicID })).toEqual({ chainID: chain.chainID, kind })
      }
    })

    test('refuses a different genesis for an existing chain', async () => {
      const store = await createStore()
      const { chain, root } = fixture()
      await store.registerChain({ chain, root })
      await expect(
        store.registerChain({ chain: { ...chain, genesis: fixture(10).chain.genesis }, root }),
      ).rejects.toSatisfy(hasHubReason('CHAIN_EXISTS'))
      expect((await store.getChain({ chainID: chain.chainID }))?.chain).toEqual(chain)
    })

    for (const occupied of ['messages', 'subscribers', 'binding'] as const) {
      test(`refuses a topic that already ${occupied === 'messages' ? 'holds messages' : occupied === 'subscribers' ? 'has subscribers' : 'has a binding'}`, async () => {
        const store = await createStore()
        const { chain, root } = fixture()
        if (occupied === 'messages')
          await store.publish({
            senderDID: DID,
            topicID: chain.commitTopicID,
            payload: new Uint8Array([1]),
            retain: 'log',
          })
        if (occupied === 'subscribers')
          await store.subscribe({ subscriberDID: DID, topicID: chain.commitTopicID })
        if (occupied === 'binding') {
          const other = fixture(10)
          await store.registerChain({
            ...other,
            chain: { ...other.chain, commitTopicID: chain.commitTopicID },
          })
        }
        await expect(store.registerChain({ chain, root })).rejects.toSatisfy(
          hasHubReason('TOPIC_IN_USE'),
        )
        expect(await store.getChain({ chainID: chain.chainID })).toBeNull()
        expect(await store.getNode({ chainID: chain.chainID, nodeID: root.nodeID })).toBeNull()
        expect(await store.getTopicBinding({ topicID: chain.rendezvousTopicID })).toBeNull()
      })
    }

    test('a conflict on the second genesis topic binds neither', async () => {
      const store = await createStore()
      const { chain, root } = fixture()
      await store.subscribe({ subscriberDID: DID, topicID: chain.rendezvousTopicID })
      await expect(store.registerChain({ chain, root })).rejects.toSatisfy(
        hasHubReason('TOPIC_IN_USE'),
      )
      expect(await store.getTopicBinding({ topicID: chain.commitTopicID })).toBeNull()
      expect(await store.getChain({ chainID: chain.chainID })).toBeNull()
      expect(await store.getNode({ chainID: chain.chainID, nodeID: root.nodeID })).toBeNull()
    })

    test('binds only for a live proof', async () => {
      const store = await createStore()
      const { chain, root, topicIDs } = fixture()
      await store.registerChain({ chain, root })
      const input = { chainID: chain.chainID, did: DID, topicIDs: topicIDs.slice(2) }
      await expect(store.bindTopics(input)).rejects.toSatisfy(hasHubReason('PROOF_REQUIRED'))
      await store.recordRendezvousProof({ chainID: chain.chainID, did: DID })
      await expect(store.bindTopics(input)).rejects.toSatisfy(hasHubReason('PROOF_REQUIRED'))
      expect(
        await store.recordProof({ chainID: chain.chainID, did: DID, nodeID: root.nodeID }),
      ).toEqual({ node: root.nodeID, live: true, adoptedChild: null })
      await store.bindTopics(input)
      await store.bindTopics(input)
      await store.bindTopics({ ...input, topicIDs: [chain.commitTopicID] })
      expect(await store.getTopicBinding({ topicID: chain.commitTopicID })).toEqual({
        chainID: chain.chainID,
        kind: 'commit',
      })
      for (const topicID of input.topicIDs)
        expect(await store.getTopicBinding({ topicID })).toEqual({
          chainID: chain.chainID,
          kind: 'member',
        })
    })

    for (const state of ['superseded', 'dead'] as const) {
      test(`binding names the first of multiple ${state} proof nodes in JavaScript order`, async () => {
        const { store, chain, root, topicIDs, adopt } = await setup()
        const did = 'did:key:binding-reader'
        const nodeIDs: Array<string> = []
        let parent = root
        let expectedHead: string | null = null
        for (const [index, seed] of [34, 36, 20].entries()) {
          const rotation = rotationFixture({ chain, parent, seed, expectedHead })
          const result = await store.publish(rotation)
          const childID = rotation.chain.child.nodeID
          if (index < 2) nodeIDs.push(childID)
          if (state === 'superseded' || index === 2) {
            await adopt({
              parentID: parent.nodeID,
              childID,
              seq: state === 'superseded' ? index + 1 : 1,
            })
          }
          if (state === 'superseded') {
            const child = await store.getNode({ chainID: chain.chainID, nodeID: childID })
            if (child == null) throw new Error('Missing child')
            parent = child
            await store.recordProof({ chainID: chain.chainID, did: DID, nodeID: childID })
          }
          expectedHead = result.sequenceID
        }
        expect(nodeIDs.map((nodeID) => nodeID[0])).toEqual(['V', 'a'])
        for (const nodeID of [...nodeIDs].reverse()) {
          await store.recordProof({ chainID: chain.chainID, did, nodeID })
          expect((await store.getNode({ chainID: chain.chainID, nodeID }))?.state).toBe(state)
        }
        const input = { chainID: chain.chainID, did, topicIDs: topicIDs.slice(2) }
        const reason = state === 'dead' ? 'SUPERSEDED' : 'STALE_EPOCH'
        const binding = store.bindTopics(input)
        await expect(binding).rejects.toSatisfy(hasHubReason(reason))
        await expect(binding).rejects.toHaveProperty('message', nodeIDs[0])
        if (state === 'dead') {
          await store.recordProof({ chainID: chain.chainID, did, nodeID: root.nodeID })
          await expect(store.bindTopics(input)).rejects.toSatisfy(
            hasHubReason('STALE_EPOCH', root.nodeID),
          )
        }
        expect(await store.getTopicBinding({ topicID: topicIDs[2] })).toBeNull()
        expect(await store.getTopicBinding({ topicID: topicIDs[3] })).toBeNull()
      })
    }

    for (const state of ['superseded', 'dead'] as const) {
      test(`refuses binding at a ${state} proof node`, async () => {
        const store = await createStore()
        const { chain, root, topicIDs } = fixture()
        await store.registerChain({ chain, root: { ...root, state } })
        expect(
          (await store.recordProof({ chainID: chain.chainID, did: DID, nodeID: root.nodeID })).live,
        ).toBe(false)
        await expect(
          store.bindTopics({ chainID: chain.chainID, did: DID, topicIDs: topicIDs.slice(2) }),
        ).rejects.toSatisfy(
          hasHubReason(state === 'dead' ? 'SUPERSEDED' : 'STALE_EPOCH', root.nodeID),
        )
        expect(await store.getTopicBinding({ topicID: topicIDs[2] })).toBeNull()
      })
    }

    for (const occupied of ['messages', 'subscribers'] as const) {
      test(`a batch bind with one conflicting topic binds none (${occupied})`, async () => {
        const store = await createStore()
        const { chain, root, topicIDs } = fixture()
        await store.registerChain({ chain, root })
        await store.recordProof({ chainID: chain.chainID, did: DID, nodeID: root.nodeID })
        if (occupied === 'messages')
          await store.publish({
            senderDID: DID,
            topicID: topicIDs[3],
            payload: new Uint8Array([1]),
            retain: 'log',
          })
        else await store.subscribe({ subscriberDID: DID, topicID: topicIDs[3] })
        await expect(
          store.bindTopics({ chainID: chain.chainID, did: DID, topicIDs: topicIDs.slice(2) }),
        ).rejects.toSatisfy(hasHubReason('TOPIC_IN_USE'))
        expect(await store.getTopicBinding({ topicID: topicIDs[2] })).toBeNull()
      })
    }

    test('refuses binding a topic of another chain', async () => {
      const store = await createStore()
      const first = fixture()
      const second = fixture(10)
      await store.registerChain(first)
      await store.registerChain(second)
      await store.recordProof({ chainID: first.chain.chainID, did: DID, nodeID: first.root.nodeID })
      await expect(
        store.bindTopics({
          chainID: first.chain.chainID,
          did: DID,
          topicIDs: [first.topicIDs[2], second.chain.commitTopicID],
        }),
      ).rejects.toSatisfy(hasHubReason('TOPIC_IN_USE'))
      expect(await store.getTopicBinding({ topicID: first.topicIDs[2] })).toBeNull()
    })

    test('records rendezvous and historical epoch authority without duplicate revisions', async () => {
      const store = await createStore()
      const { chain, root } = fixture()
      const input = { chainID: chain.chainID, did: DID }
      await store.registerChain({ chain, root })
      expect(await store.getProof(input)).toBeNull()
      await store.recordRendezvousProof(input)
      expect(await store.getProof(input)).toEqual({
        ...input,
        epochProven: false,
        revision: 1,
        rendezvous: true,
      })
      await store.recordProof({ ...input, nodeID: root.nodeID })
      await store.recordProof({ ...input, nodeID: root.nodeID })
      await store.recordRendezvousProof(input)
      expect(await store.getProof(input)).toEqual({
        ...input,
        epochProven: true,
        revision: 2,
        rendezvous: true,
      })
      expect(await store.getProof({ ...input, did: 'did:key:bob' })).toBeNull()
    })

    test('rejects a proof for an unknown node', async () => {
      const store = await createStore()
      const { chain, root } = fixture()
      await store.registerChain({ chain, root })
      const input = { chainID: chain.chainID, did: DID }
      await expect(
        store.recordProof({ ...input, nodeID: fixture(10).root.nodeID }),
      ).rejects.toSatisfy(hasHubReason('NODE_UNKNOWN'))
      expect(await store.getProof(input)).toBeNull()
      expect(
        await store.getNode({ chainID: fixture(10).chain.chainID, nodeID: root.nodeID }),
      ).toBeNull()
    })
  })
}
