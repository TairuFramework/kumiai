import { RequestError } from '@enkaku/client'
import {
  deriveBoundTopicID,
  deriveChainID,
  deriveNodeID,
  encodeSignedHubStatement,
  type HubKeyPair,
  hubKeyPairFromSeed,
  signHubStatement,
} from '@kumiai/hub-chain'
import { type HubErrorReason, HubErrors } from '@kumiai/hub-protocol'
import type { HubChainCapability, HubPublishParams, LogHub } from '@kumiai/hub-tunnel'
import { toB64, toB64U } from '@sozai/codec'
import { describe, expect, test } from 'vitest'

export type CommitCASMember = { did: string; hub: LogHub }

export type CommitCASHub = {
  connect: () => CommitCASMember
  trim: (params: { topicID: string; before: string }) => Promise<void>
}

export type CommitCASConformanceParams = {
  label: string
  remote: boolean
  createHub: (params: { genesisKey: Uint8Array }) => CommitCASHub
}

type ChainPoint = { key: HubKeyPair; epoch: number }

type RotationParams = {
  committer: CommitCASMember
  parent: ChainPoint
  child: ChainPoint
  expectedHead: string | null
  publishID?: string
  delegation?: { seed: number }
}

const LAST_POSITION = '999999999999'
const keyPair = (seed: number) => hubKeyPairFromSeed(new Uint8Array(32).fill(seed))
const now = () => Math.floor(Date.now() / 1000)

export function testCommitCASConformance(params: CommitCASConformanceParams): void {
  const refusal = (reason: HubErrorReason) => (error: unknown) =>
    HubErrors.isDirect(error, reason) &&
    (params.remote ? error instanceof RequestError : error instanceof Error)
  const setup = async () => {
    const genesis = keyPair(101)
    const rendezvous = keyPair(102)
    const chainID = deriveChainID(genesis.publicKey)
    const commitTag = toB64U(keyPair(103).publicKey)
    const rendezvousTag = toB64U(keyPair(106).publicKey)
    const topicID = deriveBoundTopicID({ chainID, tag: commitTag })
    const root: ChainPoint = { key: keyPair(104), epoch: 7 }
    const point = (seed: number, parent = root): ChainPoint => ({
      key: keyPair(seed),
      epoch: parent.epoch + 1,
    })
    const nodeOf = ({ key }: ChainPoint) => deriveNodeID({ chainID, publicKey: key.publicKey })
    const hub = params.createHub({ genesisKey: genesis.publicKey })
    const chainOf = (member: CommitCASMember): HubChainCapability => {
      const chain = member.hub.chain
      if (chain == null) throw new Error('Missing chain capability')
      return chain
    }
    const prove = async (member: CommitCASMember, at: ChainPoint): Promise<void> => {
      const chain = chainOf(member)
      await chain.prove({
        proof: encodeSignedHubStatement(
          signHubStatement({
            secretKey: at.key.secretKey,
            statement: {
              kind: 'proof',
              audience: chain.audience,
              requesterDID: member.did,
              chainID,
              node: nodeOf(at),
              issuedAt: now(),
            },
          }),
        ),
      })
    }
    const publicationFor = (request: RotationParams): HubPublishParams => {
      const { committer, parent, child, expectedHead, delegation } = request
      const publishID = request.publishID ?? `rotation-${toB64U(child.key.publicKey)}`
      const delegate = delegation == null ? null : keyPair(105)
      const rotation = encodeSignedHubStatement(
        signHubStatement({
          secretKey: (delegate ?? parent.key).secretKey,
          statement: {
            kind: 'rotation',
            chainID,
            parent: nodeOf(parent),
            childKey: child.key.publicKey,
            epoch: child.epoch,
            committerDID: committer.did,
            commitTopic: topicID,
            expectedHead,
            publishID,
            handover: null,
          },
        }),
      )
      return {
        senderDID: committer.did,
        topicID,
        payload: child.key.publicKey.slice(),
        retain: 'log',
        expectedHead,
        publishID,
        transition: {
          rotation,
          handover: null,
          delegation:
            delegation == null || delegate == null
              ? null
              : encodeSignedHubStatement(
                  signHubStatement({
                    secretKey: parent.key.secretKey,
                    statement: {
                      kind: 'delegation',
                      chainID,
                      parent: nodeOf(parent),
                      requesterDID: committer.did,
                      delegateKey: delegate.publicKey,
                      notAfter: now() + 600,
                      nonce: new Uint8Array(32).fill(delegation.seed),
                    },
                  }),
                ),
        },
      }
    }
    const commit = async (request: RotationParams): Promise<string> =>
      (await request.committer.hub.publish(publicationFor(request))).sequenceID
    const connectWithRendezvous = async (): Promise<CommitCASMember> => {
      const member = hub.connect()
      await member.hub.subscribe({
        subscriberDID: member.did,
        topicID: deriveBoundTopicID({ chainID, tag: rendezvousTag }),
        proof: async () =>
          toB64(
            encodeSignedHubStatement(
              signHubStatement({
                secretKey: rendezvous.secretKey,
                statement: {
                  kind: 'rendezvousProof',
                  audience: chainOf(member).audience,
                  requesterDID: member.did,
                  chainID,
                  issuedAt: now(),
                },
              }),
            ),
          ),
      })
      return member
    }
    const alice = hub.connect()
    await chainOf(alice).register({
      genesisKey: genesis.publicKey,
      genesis: encodeSignedHubStatement(
        signHubStatement({
          secretKey: genesis.secretKey,
          statement: {
            kind: 'genesis',
            chainID,
            rootEpoch: root.epoch,
            rootKey: root.key.publicKey,
            rendezvousKey: rendezvous.publicKey,
            initialControllerKey: null,
            commitTag,
            rendezvousTag,
          },
        }),
      ),
    })
    await prove(alice, root)
    const statusFor = async (member: CommitCASMember, at: ChainPoint) => {
      const info = await chainOf(member).info({
        chainID: toB64U(chainID),
        nodes: [toB64U(nodeOf(at))],
      })
      const status = info.nodes?.[0]
      if (status == null) throw new Error('Missing node status')
      return { state: status.state, head: status.head }
    }
    const reader = hub.connect()
    await prove(reader, root)
    await reader.hub.subscribe({
      subscriberDID: reader.did,
      topicID,
      requireBound: toB64U(chainID),
    })
    const commitsAt = async (at: ChainPoint): Promise<Array<string>> => {
      const page = await reader.hub.fetchTopic({
        subscriberDID: reader.did,
        topicID,
        node: toB64U(nodeOf(at)),
        requireBound: toB64U(chainID),
        bound: true,
      })
      return page.messages.map((message) => message.sequenceID)
    }
    const adopt = async (child: ChainPoint): Promise<void> => {
      const witness = hub.connect()
      await prove(witness, root)
      await prove(witness, child)
    }
    return {
      hub,
      topicID,
      root,
      point,
      alice,
      prove,
      publicationFor,
      commit,
      connectWithRendezvous,
      status: (at: ChainPoint) => statusFor(alice, at),
      statusFor,
      commitsAt,
      adopt,
    }
  }

  describe(`Commit compare-and-swap conformance: ${params.label}`, () => {
    test('accepts a rotation at the path head and creates a live child', async () => {
      const f = await setup()
      const child = f.point(1)
      expect(await f.status(f.root)).toEqual({ state: 'live', head: null })
      const accepted = await f.commit({
        committer: f.alice,
        parent: f.root,
        child,
        expectedHead: null,
      })
      expect(await f.status(f.root)).toEqual({ state: 'live', head: accepted })
      expect(await f.status(child)).toEqual({ state: 'live', head: accepted })
      expect(await f.commitsAt(f.root)).toEqual([accepted])
    })

    test('refuses a stale expected head without disclosing the head or writing', async () => {
      const f = await setup()
      const accepted = await f.commit({
        committer: f.alice,
        parent: f.root,
        child: f.point(1),
        expectedHead: null,
      })
      const refused = f.point(2)
      for (const expectedHead of [null, LAST_POSITION]) {
        const error = await f
          .commit({ committer: f.alice, parent: f.root, child: refused, expectedHead })
          .then(
            () => null,
            (error: unknown) => error,
          )
        expect(error).toSatisfy(refusal('HEAD_MISMATCH'))
        expect((error as Error).message).toBe('Head mismatch')
      }
      expect(await f.status(refused)).toEqual({ state: null, head: null })
      expect(await f.status(f.root)).toEqual({ state: 'live', head: accepted })
      expect(await f.commitsAt(f.root)).toEqual([accepted])
    })

    test('withholds the commit head from a requester without a proof', async () => {
      const f = await setup()
      const accepted = await f.commit({
        committer: f.alice,
        parent: f.root,
        child: f.point(1),
        expectedHead: null,
      })
      const stranger = f.hub.connect()
      expect(await f.statusFor(stranger, f.root)).toEqual({ state: 'live', head: null })
      await f.prove(stranger, f.root)
      expect(await f.statusFor(stranger, f.root)).toEqual({ state: 'live', head: accepted })
    })

    test('accepts exactly one of two concurrent rotations at the same head', async () => {
      const f = await setup()
      const bob = f.hub.connect()
      await f.prove(bob, f.root)
      const results = await Promise.allSettled([
        f.commit({ committer: f.alice, parent: f.root, child: f.point(1), expectedHead: null }),
        f.commit({ committer: bob, parent: f.root, child: f.point(2), expectedHead: null }),
      ])
      const accepted = results.flatMap((result) =>
        result.status === 'fulfilled' ? [result.value] : [],
      )
      const refused = results.flatMap((result) =>
        result.status === 'rejected' ? [result.reason] : [],
      )
      expect(accepted).toHaveLength(1)
      expect(refused).toHaveLength(1)
      expect(refused[0]).toSatisfy(refusal('HEAD_MISMATCH'))
      expect(await f.status(f.root)).toEqual({ state: 'live', head: accepted[0] })
      expect(await f.commitsAt(f.root)).toEqual(accepted)
    })

    test.each([false, true])(
      'compares each branch with its own head (full trim %s)',
      async (trimmed) => {
        const f = await setup()
        const left = f.point(1)
        const right = f.point(2)
        const first = await f.commit({
          committer: f.alice,
          parent: f.root,
          child: left,
          expectedHead: null,
        })
        const second = await f.commit({
          committer: f.alice,
          parent: f.root,
          child: right,
          expectedHead: first,
        })
        if (trimmed) await f.hub.trim({ topicID: f.topicID, before: LAST_POSITION })
        await f.prove(f.alice, left)
        await expect(
          f.commit({
            committer: f.alice,
            parent: left,
            child: f.point(3, left),
            expectedHead: second,
          }),
        ).rejects.toSatisfy(refusal('HEAD_MISMATCH'))
        const third = await f.commit({
          committer: f.alice,
          parent: left,
          child: f.point(3, left),
          expectedHead: first,
        })
        expect(await f.status(f.root)).toEqual({ state: 'live', head: second })
        expect(await f.status(left)).toEqual({ state: 'live', head: third })
        expect(await f.status(right)).toEqual({ state: 'live', head: second })
        await expect(
          f.commit({
            committer: f.alice,
            parent: f.root,
            child: f.point(4),
            expectedHead: third,
          }),
        ).rejects.toSatisfy(refusal('HEAD_MISMATCH'))
        await expect(
          f.commit({
            committer: f.alice,
            parent: f.root,
            child: f.point(4),
            expectedHead: second,
          }),
        ).resolves.toEqual(expect.any(String))
      },
    )

    test("refuses a rotation without the committer's proof at the parent", async () => {
      const f = await setup()
      const child = f.point(1)
      const accepted = await f.commit({
        committer: f.alice,
        parent: f.root,
        child,
        expectedHead: null,
      })
      const bob = f.hub.connect()
      const request = {
        committer: bob,
        parent: f.root,
        child: f.point(2),
        expectedHead: accepted,
      }
      await expect(f.commit(request)).rejects.toSatisfy(refusal('PROOF_REQUIRED'))
      await f.prove(bob, child)
      await expect(f.commit(request)).rejects.toSatisfy(refusal('PROOF_REQUIRED'))
      await f.prove(bob, f.root)
      await expect(f.commit(request)).resolves.toEqual(expect.any(String))
    })

    test('accepts a rotation from a parent proved before a later proof elsewhere', async () => {
      const f = await setup()
      const child = f.point(1)
      const accepted = await f.commit({
        committer: f.alice,
        parent: f.root,
        child,
        expectedHead: null,
      })
      await f.prove(f.alice, child)
      await expect(
        f.commit({
          committer: f.alice,
          parent: f.root,
          child: f.point(2),
          expectedHead: accepted,
        }),
      ).resolves.toEqual(expect.any(String))
    })

    test('accepts a delegated rotation without an epoch proof and spends its nonce once', async () => {
      const f = await setup()
      const bob = await f.connectWithRendezvous()
      const accepted = await f.commit({
        committer: bob,
        parent: f.root,
        child: f.point(1),
        expectedHead: null,
        delegation: { seed: 1 },
      })
      const second = f.point(2)
      const request = { committer: bob, parent: f.root, child: second }
      await expect(
        f.commit({ ...request, expectedHead: null, delegation: { seed: 2 } }),
      ).rejects.toSatisfy(refusal('HEAD_MISMATCH'))
      await expect(
        f.commit({ ...request, expectedHead: accepted, delegation: { seed: 1 } }),
      ).rejects.toSatisfy(refusal('INVALID_STATEMENT'))
      expect(await f.status(second)).toEqual({ state: null, head: null })
      expect(await f.status(f.root)).toEqual({ state: 'live', head: accepted })
      await expect(
        f.commit({ ...request, expectedHead: accepted, delegation: { seed: 2 } }),
      ).resolves.toEqual(expect.any(String))
    })

    test('refuses a duplicate child key without changing the existing node', async () => {
      const f = await setup()
      const child = f.point(1)
      const accepted = await f.commit({
        committer: f.alice,
        parent: f.root,
        child,
        expectedHead: null,
      })
      await expect(
        f.commit({
          committer: f.alice,
          parent: f.root,
          child,
          expectedHead: accepted,
          publishID: 'duplicate-child',
        }),
      ).rejects.toSatisfy(refusal('INVALID_STATEMENT'))
      expect(await f.status(child)).toEqual({ state: 'live', head: accepted })
      expect(await f.status(f.root)).toEqual({ state: 'live', head: accepted })
      expect(await f.commitsAt(f.root)).toEqual([accepted])
    })

    test('replays an accepted rotation after the head moved, supersession and a full trim', async () => {
      const f = await setup()
      const bob = await f.connectWithRendezvous()
      const child = f.point(1)
      const request = f.publicationFor({
        committer: bob,
        parent: f.root,
        child,
        expectedHead: null,
        delegation: { seed: 1 },
      })
      const accepted = await bob.hub.publish(request)
      const sibling = await f.commit({
        committer: f.alice,
        parent: f.root,
        child: f.point(2),
        expectedHead: accepted.sequenceID,
      })
      expect((await bob.hub.publish(request)).sequenceID).toBe(accepted.sequenceID)
      await f.adopt(child)
      await f.hub.trim({ topicID: f.topicID, before: LAST_POSITION })
      expect((await bob.hub.publish(request)).sequenceID).toBe(accepted.sequenceID)
      expect(await f.status(f.root)).toEqual({ state: 'superseded', head: sibling })
      expect(await f.commitsAt(f.root)).toEqual([])
    })

    test('refuses a replay with different rotation bytes or from a different committer', async () => {
      const f = await setup()
      const request = {
        committer: f.alice,
        parent: f.root,
        child: f.point(1),
        expectedHead: null,
        publishID: 'replayed',
      }
      const accepted = await f.commit(request)
      await expect(f.commit({ ...request, child: f.point(2) })).rejects.toSatisfy(
        refusal('INVALID_STATEMENT'),
      )
      const bob = f.hub.connect()
      await f.prove(bob, f.root)
      await expect(
        bob.hub.publish({ ...f.publicationFor(request), senderDID: bob.did }),
      ).rejects.toSatisfy(refusal('INVALID_STATEMENT'))
      expect(await f.commitsAt(f.root)).toEqual([accepted])
    })

    test('refuses a rotation from a superseded parent or a dead branch', async () => {
      const f = await setup()
      const winner = f.point(1)
      const loser = f.point(2)
      const first = await f.commit({
        committer: f.alice,
        parent: f.root,
        child: winner,
        expectedHead: null,
      })
      const second = await f.commit({
        committer: f.alice,
        parent: f.root,
        child: loser,
        expectedHead: first,
      })
      await f.prove(f.alice, loser)
      await f.adopt(winner)
      expect(await f.status(f.root)).toEqual({ state: 'superseded', head: second })
      expect(await f.status(loser)).toEqual({ state: 'dead', head: second })
      await expect(
        f.commit({ committer: f.alice, parent: f.root, child: f.point(3), expectedHead: second }),
      ).rejects.toSatisfy(refusal('SUPERSEDED'))
      await expect(
        f.commit({
          committer: f.alice,
          parent: loser,
          child: f.point(4, loser),
          expectedHead: second,
        }),
      ).rejects.toSatisfy(refusal('SUPERSEDED'))
      expect(await f.commitsAt(f.root)).toEqual([first, second])
    })
  })
}
