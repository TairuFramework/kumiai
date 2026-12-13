import {
  deriveBoundTopicID,
  deriveChainID,
  deriveRendezvousKeyPair,
  encodeSignedHubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
} from '@kumiai/hub-chain'
import { removeMember, restoreGroupState, serializeGroupState } from '@kumiai/mls'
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
  encodeCommitFrame,
  encodeHandshakeFrame,
  encodeRecoveryAttempt,
  type GroupMLS,
  HANDSHAKE_KIND,
  openRecoveryRecord,
  recoveryIdentity,
  rendezvousTopic,
  type SubscribeFailure,
  sealCommitCompanion,
} from '@kumiai/rpc'
import { controlRecoveryClock, createMemoryRecoveryJournal } from '@kumiai/rpc-testing'
import { toB64, toB64U } from '@sozai/codec'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import {
  chat,
  createMemoryAnchorStore,
  createMemoryAppCursorStore,
  createMemoryAppOutbox,
  createMemoryCommitJournal,
  encodeJournal,
  type Protocols,
} from './app-lane-e2e.js'
import { type Connection, mapCommitTopic, wireFixture } from './fixtures/delegated-recovery.js'
import { drainUntil } from './fixtures/drain.js'

let pendingWork = 0

async function trackWork<T>(work: () => Promise<T>): Promise<T> {
  pendingWork++
  try {
    return await work()
  } finally {
    pendingWork--
  }
}

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await finish(close())
  vi.restoreAllMocks()
  vi.useRealTimers()
})

async function setup(skew = 0, unadopted = false) {
  controlRecoveryClock(0)
  const wire = wireFixture(cleanup)
  const genesis = hubKeyPairFromSeed(new Uint8Array(32).fill(101))
  const chainID = deriveChainID(genesis.publicKey)
  const real = await createRealGroupFactory(createLedgerEntrySlot, {
    hub: { genesisKey: genesis.publicKey, initialControllerKey: null },
  })(unadopted ? 2 : 1, 'delegated-recovery')
  const alice = real.committer
  const bob = real.members[0]
  if (bob == null) throw new Error('Missing rejoiner')
  const access = (member: RealMember) =>
    simpleHandleAccess({
      handle: () => member.handle,
      adopt: (next) => {
        member.handle = next
      },
    })
  const port = (member: RealMember, offset = 0): GroupMLS => {
    const mls = createGroupMLS({
      access: access(member),
      identity: member.identity,
      entrySlot: member.slot,
      runtime: createRuntime({ now: () => (wire.now() + offset) * 1000 }),
    })
    return {
      ...mls,
      createRecoveryRequest: (params) => trackWork(() => mls.createRecoveryRequest(params)),
      sealGroupInfo: (request) => trackWork(() => mls.sealGroupInfo(request)),
      applyRecovery: (params) => trackWork(() => mls.applyRecovery(params)),
      processCommit: (params) => trackWork(() => mls.processCommit(params)),
    }
  }
  const aliceMLS = port(alice, skew)
  const bobMLS = port(bob)
  const secret = await bobMLS.exportRecoverySecret()
  const localTopic = commitTopic(secret)
  const topicID = deriveBoundTopicID({ chainID, tag: localTopic })
  const rendezvous = rendezvousTopic(secret)
  const rendezvousKey = deriveRendezvousKeyPair(secret)
  const root = await readHubEpochKey(alice.handle)
  const a = wire.connect(alice.identity)
  const b = wire.connect(bob.identity)
  const signed = signHubStatement({
    secretKey: genesis.secretKey,
    statement: {
      kind: 'genesis',
      chainID,
      rootEpoch: root.epoch,
      rootKey: root.publicKey,
      rendezvousKey: rendezvousKey.publicKey,
      initialControllerKey: null,
      commitTag: localTopic,
      rendezvousTag: rendezvous,
    },
  })
  await a.raw.registerChain({
    genesisKey: toB64(genesis.publicKey),
    genesis: toB64(encodeSignedHubStatement(signed)),
  })
  const prove = async (member: RealMember, connection: Connection) => {
    const proof = await signHubProofForHandle({
      handle: member.handle,
      audience: wire.identity.id,
      requesterDID: member.identity.id,
      chainID,
      issuedAt: wire.now(),
    })
    await connection.raw.proveChain({ proof: toB64(encodeSignedHubStatement(proof.signed)) })
  }
  await prove(alice, a)
  await b.raw.proveChain({
    proof: toB64(
      encodeSignedHubStatement(
        signHubStatement({
          secretKey: rendezvousKey.secretKey,
          statement: {
            kind: 'rendezvousProof',
            audience: wire.identity.id,
            requesterDID: bob.identity.id,
            chainID,
            issuedAt: wire.now(),
          },
        }),
      ),
    ),
  })
  let delivery = true
  const withheld = new Set<string>()
  const make = (
    member: RealMember,
    connection: Connection,
    realMLS = port(member),
    journal = createMemoryRecoveryJournal(),
  ) => {
    const mapped = mapCommitTopic({
      adapter: connection.adapter,
      realMLS,
      localTopic,
      boundTopic: topicID,
      deliverCommit: (message) =>
        member !== alice || (delivery && !withheld.has(message.sequenceID)),
    })
    const publish = mapped.hub.publish
    mapped.hub.publish = (params) => trackWork(() => publish(params))
    const fetchTopic = mapped.hub.fetchTopic
    mapped.hub.fetchTopic = (params) => trackWork(() => fetchTopic(params))
    const chain = mapped.hub.chain
    if (chain != null) {
      mapped.hub.chain = { ...chain, info: (params) => trackWork(() => chain.info(params)) }
    }
    const subscriptionFailures: Array<SubscribeFailure> = []
    const peer = createGroupPeer<Protocols>({
      logSource: 'loopback:test',
      runtime: createRuntime({ monotonicNow: () => Date.now() }),
      hub: mapped.hub,
      mls: mapped.mls,
      crypto: createGroupCrypto({ access: access(member) }),
      localDID: member.identity.id,
      recoveryJournal: journal,
      journal: createMemoryCommitJournal(),
      appOutbox: createMemoryAppOutbox(),
      appOutboxLimit: 128,
      anchorStore: createMemoryAnchorStore(),
      appCursorStore: createMemoryAppCursorStore(),
      protocols: { chat },
      handlers: {
        chat: { 'chat/changed': () => {}, 'chat/posted': () => {}, 'chat/double': () => ({}) },
      },
      adoptJournalled: async () => {},
      recovery: { timeoutMs: 120, deadlineMs: 600, getDelayMs: () => 5 },
      onSubscribeFailed: (failure) => subscriptionFailures.push(failure),
    })
    cleanup.push(async () => {
      await peer.dispose()
      if (member === alice) {
        expect(subscriptionFailures).toEqual([])
      } else {
        for (const failure of subscriptionFailures) {
          expect(failure).toMatchObject({
            topicID: localTopic,
            permanent: false,
            error: { code: 'HUB_PROOF_REQUIRED' },
          })
        }
      }
    })
    return { ...mapped, peer, journal, subscriptionFailures }
  }
  if (unadopted) {
    const carol = real.members[1]
    if (carol == null) throw new Error('Missing removed member')
    const parent = alice.handle
    const leafIndex = parent.findMemberLeafIndex(carol.identity.id)
    if (leafIndex == null) throw new Error('Missing removed leaf')
    const removed = await removeMember({ group: parent, leafIndex })
    const pending = withRotationSigner({
      parent,
      child: removed.newGroup,
      pending: {
        commit: removed.commitMessage,
        tokens: removed.carriedTokens,
        bodies: [],
        kind: 'remove',
        journal: encodeJournal(removed.newGroup),
        onDiscarded: () => {},
        onAccepted: async () => {
          alice.handle = removed.newGroup
        },
      },
    })
    if (pending.signRotation == null) throw new Error('Missing signer')
    const signed = await pending.signRotation({
      chainID,
      committerDID: alice.identity.id,
      commitTopic: topicID,
      expectedHead: null,
      publishID: 'unadopted-parent',
    })
    const companion = await sealCommitCompanion({
      sealEntries: createGroupCrypto({ access: access(alice) }).sealEntries,
      entries: [],
      tokens: pending.tokens,
    })
    await a.adapter.publish({
      senderDID: alice.identity.id,
      topicID,
      payload: encodeHandshakeFrame({
        kind: HANDSHAKE_KIND.commit,
        payload: encodeCommitFrame({ commit: pending.commit, sealedEntries: companion.sealed }),
      }),
      retain: 'log',
      publishID: 'unadopted-parent',
      expectedHead: null,
      transition: {
        rotation: encodeSignedHubStatement(signed.signed),
        delegation: null,
        handover: null,
      },
    })
    await pending.onAccepted()
    await prove(alice, a)
    const info = await a.adapter.chain?.info({
      chainID: toB64U(chainID),
      nodes: [toB64U(signed.parent), toB64U(signed.child)],
    })
    expect(info?.nodes?.map(({ state }) => state)).toEqual(['live', 'live'])
  }
  const responder = make(alice, a, aliceMLS)
  await responder.peer.resync()
  const requester = make(bob, b, bobMLS)
  async function acceptedWithoutAdoption() {
    delivery = false
    requester.journal.crashAt({ method: 'markPublished', applied: false })
    await expect(finish(requester.peer.recover())).rejects.toThrow('Recovery journal crashed')
    const stored = requester.journal.record()
    if (stored == null) throw new Error('Missing accepted attempt')
    expect(stored.position).toBeNull()
    const record = openRecoveryRecord(stored)
    const publication = requester.delegatedPublications.at(-1)
    if (publication == null) throw new Error('Missing publication')
    await finish(requester.peer.dispose())
    await finish(b.adapter.dispose())
    requester.journal.revive()
    return { stored, record, publication, position: publication.sequenceID }
  }

  const seedAttempt = async () => {
    const requestID = crypto.randomUUID()
    const request = await bobMLS.createRecoveryRequest({ purpose: 'rejoin', requestID })
    const pending = await bobMLS.applyRecovery({
      requestID,
      sealed: await aliceMLS.sealGroupInfo(request),
    })
    if (pending == null || 'renewalRequired' in pending || pending.delegated == null)
      throw new Error('Missing delegated candidate')
    const delegated = pending.delegated
    const publishID = crypto.randomUUID()
    const signed = await pending.signRotation({
      chainID,
      committerDID: bob.identity.id,
      commitTopic: topicID,
      expectedHead: null,
      publishID,
    })
    await requester.journal.put({
      publishID,
      identity: recoveryIdentity(pending.commit),
      content: encodeRecoveryAttempt({
        expectedHead: null,
        commit: pending.commit,
        epoch: pending.epoch,
        requestID,
        request,
        freshIn: null,
        delegated: {
          chainID: toB64U(chainID),
          parent: toB64U(delegated.parent),
          child: toB64U(delegated.child),
          notAfter: delegated.notAfter,
          delegation: delegated.delegation,
          rotation: encodeSignedHubStatement(signed.signed),
        },
      }),
    })
    pending.onDiscarded()
    const stored = requester.journal.record()
    if (stored == null) throw new Error('Missing seeded attempt')
    return openRecoveryRecord(stored)
  }
  return {
    seedAttempt,
    withhold: (position: string) => {
      withheld.add(position)
    },
    acceptedWithoutAdoption,
    setDelivery: (value: boolean) => {
      delivery = value
      if (value) {
        for (const publication of requester.delegatedPublications)
          withheld.add(publication.sequenceID)
      }
    },
    wire,
    alice,
    bob,
    a,
    b,
    chainID,
    root,
    topicID,
    localTopic,
    prove,
    make,
    responder,
    requester,
  }
}

async function finish(work: Promise<unknown>) {
  let settled = false
  const completion = work.finally(() => {
    settled = true
  })
  void completion.catch(() => {})
  await drainUntil({
    done: async () => {
      await vi.advanceTimersByTimeAsync(pendingWork === 0 ? 5 : 0)
      return settled
    },
    description: 'delegated recovery settlement',
  })
  return completion
}

test('a rejoiner with only rendezvous authority recovers', async () => {
  const s = await setup()
  await expect(
    s.b.adapter.fetchTopic({ subscriberDID: s.bob.identity.id, topicID: s.topicID, bound: true }),
  ).rejects.toMatchObject({ code: 'HUB_PROOF_REQUIRED' })
  expect(await finish(s.requester.peer.recover())).toMatchObject({ advanced: true })
  expect(s.bob.handle.epoch).toBe(s.alice.handle.epoch)
  expect(s.requester.delegatedPublications[0]?.params.topicID).toBe(s.topicID)
  expect(s.requester.subscriptionFailures).toHaveLength(1)
})

test('the rejoiner receives the next commit after it proves and reauthorises', async () => {
  const s = await setup()
  expect(await finish(s.requester.peer.recover())).toMatchObject({ advanced: true })
  await s.prove(s.bob, s.b)
  s.requester.peer.reauthorize()
  await s.prove(s.alice, s.a)
  const before = s.bob.handle.epoch
  expect(await finish(s.responder.peer.recover())).toMatchObject({ advanced: true })
  await drainUntil({ done: () => s.bob.handle.epoch > before, description: 'next commit delivery' })
})

test.each([300, -600])('a responder clock %s is accepted', async (skew) => {
  const s = await setup(skew)
  expect(await finish(s.requester.peer.recover())).toMatchObject({ advanced: true })
})

test.each([301, -601])('a responder clock %s is refused and backs off', async (skew) => {
  const s = await setup(skew)
  const epoch = s.bob.handle.epoch
  expect(await finish(s.requester.peer.recover())).toMatchObject({ advanced: false })
  expect(s.bob.handle.epoch).toBe(epoch)
  expect(s.requester.errors).toHaveLength(3)
  expect(s.requester.errors).toEqual(
    expect.arrayContaining([expect.objectContaining({ code: 'HUB_INVALID_STATEMENT' })]),
  )
})

for (const adopted of [false, true]) {
  test(
    adopted
      ? 'a rejoiner recovers again after another member adopted its abandoned child'
      : 'a rejoiner recovers from a live unadopted parent that has an abandoned child',
    async () => {
      const s = await setup(0, !adopted)
      const accepted = await s.acceptedWithoutAdoption()
      if (adopted) {
        const delegated = accepted.record.attempt.delegated
        if (delegated == null) throw new Error('Missing delegated transition')
        expect(
          await s.responder.mls.processCommit({
            commit: accepted.record.attempt.commit,
            context: { senderDID: s.bob.identity.id },
            transition: {
              rotation: delegated.rotation,
              delegation: delegated.delegation,
              handover: null,
              topicID: s.localTopic,
            },
          }),
        ).toMatchObject({ advanced: true })
        await s.prove(s.alice, s.a)
      }
      const restarted = s.make(
        s.bob,
        s.wire.connect(s.bob.identity),
        undefined,
        s.requester.journal,
      )
      await finish(restarted.peer.replay())
      expect(restarted.delegatedPublications.map(({ sequenceID }) => sequenceID)).toEqual([
        accepted.position,
      ])
      expect(restarted.journal.record()).toMatchObject({
        abandoned: true,
        position: accepted.position,
      })
      expect(await restarted.journal.abandoned()).toContainEqual({
        identity: accepted.stored.identity,
        position: accepted.position,
      })
      s.setDelivery(true)
      const outcome = await finish(restarted.peer.recover())
      expect(restarted.delegatedPublications.at(-1)?.params.expectedHead).toBe(accepted.position)
      expect(restarted.delegatedAttempts[1]?.expectedHead).toBe(accepted.position)
      expect(outcome).toMatchObject({ advanced: true })
      expect(s.bob.handle.epoch).toBe(s.alice.handle.epoch)
      expect(restarted.delegatedPublications).toHaveLength(2)
      expect(restarted.delegatedPublications[1]?.params.expectedHead).toBe(accepted.position)
    },
  )
}

test('restored real handles replay an accepted attempt after notAfter', async () => {
  const s = await setup()
  const saved = serializeGroupState(s.bob.handle)
  const accepted = await s.acceptedWithoutAdoption()
  s.bob.handle = await restoreGroupState({
    serialized: saved,
    resolveLedgerEntries: s.bob.slot.resolve,
  })
  s.wire.advance()
  s.wire.advance()
  vi.setSystemTime(Date.now() + 602_000)
  const restarted = s.make(s.bob, s.wire.connect(s.bob.identity), undefined, s.requester.journal)
  await finish(restarted.peer.replay())
  expect(restarted.delegatedPublications.map(({ sequenceID }) => sequenceID)).toEqual([
    accepted.position,
  ])
  expect(restarted.journal.record()).toMatchObject({ abandoned: true, position: accepted.position })
  expect(restarted.delegatedPublications[0]?.params).toMatchObject({
    publishID: accepted.stored.publishID,
    expectedHead: accepted.record.attempt.expectedHead,
    transition: accepted.publication.params.transition,
  })
})

test('a malformed stored record blocks recovery while other commits apply', async () => {
  const s = await setup()
  await s.prove(s.bob, s.b)
  s.requester.peer.reauthorize()
  await s.requester.journal.put({
    publishID: 'malformed-record',
    identity: new Uint8Array(32),
    content: new Uint8Array([99]),
  })
  await finish(s.requester.peer.replay())
  await expect(finish(s.requester.peer.recover())).rejects.toMatchObject({
    name: 'RecoveryRecordError',
    publishID: 'malformed-record',
  })
  const before = s.bob.handle.epoch
  expect(await finish(s.responder.peer.recover())).toMatchObject({ advanced: true })
  await drainUntil({
    done: () => s.bob.handle.epoch > before,
    description: 'commit while recovery blocked',
  })
  expect(s.requester.journal.record()).toMatchObject({
    publishID: 'malformed-record',
    content: new Uint8Array([99]),
  })
})

test('an unconfirmed commit is replaced under the current parent head after its request key expires', async () => {
  const s = await setup()
  s.setDelivery(false)
  expect(await finish(s.requester.peer.recover())).toMatchObject({ advanced: false })
  const stored = s.requester.journal.record()
  if (stored == null || stored.position == null) throw new Error('Missing unconfirmed publication')
  expect(stored.abandoned).toBe(false)
  expect(s.requester.delegatedPublications).toHaveLength(1)
  vi.setSystemTime(Date.now() + 121_000)
  await finish(s.requester.peer.recover())
  expect(s.requester.journal.record()).toMatchObject({ abandoned: true, position: stored.position })
  s.setDelivery(true)
  expect(await finish(s.requester.peer.recover())).toMatchObject({ advanced: true })
  expect(s.requester.delegatedPublications).toHaveLength(2)
  expect(s.requester.delegatedPublications[1]?.params.expectedHead).toBe(stored.position)
})

test('a refused rejoin leaves the other members able to commit', async () => {
  const s = await setup(301)
  expect(await finish(s.requester.peer.recover())).toMatchObject({ advanced: false })
  const parent = s.alice.handle
  const leafIndex = parent.findMemberLeafIndex(s.bob.identity.id)
  if (leafIndex == null) throw new Error('Missing removed leaf')
  const removed = await removeMember({ group: parent, leafIndex })
  const pending = withRotationSigner({
    parent,
    child: removed.newGroup,
    pending: {
      commit: removed.commitMessage,
      tokens: removed.carriedTokens,
      bodies: [],
      kind: 'remove',
      journal: encodeJournal(removed.newGroup),
      onDiscarded: () => {},
      onAccepted: async () => {
        s.alice.handle = removed.newGroup
      },
    },
  })
  if (pending.signRotation == null) throw new Error('Missing rotation signer')
  const signed = await pending.signRotation({
    chainID: s.chainID,
    committerDID: s.alice.identity.id,
    commitTopic: s.topicID,
    expectedHead: null,
    publishID: 'ordinary-removal',
  })
  await expect(
    s.a.adapter.publish({
      senderDID: s.alice.identity.id,
      topicID: s.topicID,
      payload: pending.commit,
      retain: 'log',
      publishID: 'ordinary-removal',
      expectedHead: null,
      transition: {
        rotation: encodeSignedHubStatement(signed.signed),
        delegation: null,
        handover: null,
      },
    }),
  ).resolves.toHaveProperty('sequenceID')
  await pending.onAccepted()
  expect(s.alice.handle.epoch).toBe(parent.epoch + 1n)
})

for (const adopted of [false, true]) {
  test(
    adopted
      ? 'a late landing another member adopted is followed by recovery from the new epoch'
      : 'a late landing nobody adopted is followed by a sibling',
    async () => {
      const s = await setup()
      s.setDelivery(false)
      await finish(s.requester.peer.dispose())
      await finish(s.b.adapter.dispose())
      const record = await s.seedAttempt()
      const release = Promise.withResolvers<void>()
      const landed = Promise.withResolvers<string>()
      const publish = s.wire.store.publish.bind(s.wire.store)
      let held = false
      vi.spyOn(s.wire.store, 'publish').mockImplementation(async (params) => {
        if (!held && params.chain?.kind === 'rotation') {
          held = true
          await release.promise
          const result = await publish(params)
          landed.resolve(result.sequenceID)
          return result
        }
        return publish(params)
      })
      const firstConnection = s.wire.connect(s.bob.identity)
      const first = s.make(s.bob, firstConnection, undefined, s.requester.journal)
      const original = first.peer.replay()
      void original.catch(() => {})
      await drainUntil({
        done: async () => {
          await vi.advanceTimersByTimeAsync(pendingWork === 0 ? 5 : 0)
          return held
        },
        description: 'publication before store transaction',
      })
      const disposing = first.peer.dispose()
      void disposing.catch(() => {})
      await finish(firstConnection.adapter.dispose())
      await finish(original.catch(() => {}))
      await finish(disposing)
      s.wire.advance()
      s.wire.advance()
      vi.setSystemTime(Date.now() + 602_000)
      const restarted = s.make(
        s.bob,
        s.wire.connect(s.bob.identity),
        undefined,
        s.requester.journal,
      )
      await finish(restarted.peer.replay())
      expect(restarted.journal.record()).toBeNull()
      expect(restarted.errors).toEqual(
        expect.arrayContaining([expect.objectContaining({ code: 'HUB_INVALID_STATEMENT' })]),
      )
      release.resolve()
      await finish(landed.promise)
      const position = await landed.promise
      s.withhold(position)
      const delegated = record.attempt.delegated
      if (delegated == null) throw new Error('Missing transition')
      if (adopted) {
        expect(
          await s.responder.mls.processCommit({
            commit: record.attempt.commit,
            context: { senderDID: s.bob.identity.id },
            transition: {
              rotation: delegated.rotation,
              delegation: delegated.delegation,
              handover: null,
              topicID: s.localTopic,
            },
          }),
        ).toMatchObject({ advanced: true })
        await s.prove(s.alice, s.a)
      }
      s.setDelivery(true)
      expect(await finish(restarted.peer.recover())).toMatchObject({ advanced: true })
      expect(restarted.delegatedPublications.at(-1)?.params.expectedHead).toBe(position)
      expect(s.bob.handle.epoch).toBe(s.alice.handle.epoch)
    },
  )
}
