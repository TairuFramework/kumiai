import {
  deriveBoundTopicID,
  deriveChainID,
  deriveNodeID,
  deriveRendezvousKeyPair,
  encodeSignedHubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
} from '@kumiai/hub-chain'
import {
  commitLedgerEntries,
  ledgerEntryDigest,
  ROLE_ENTRY_TYPE,
  removeMember,
  restoreGroupState,
  serializeGroupState,
  signLedgerEntry,
} from '@kumiai/mls'
import {
  createGroupCrypto,
  createGroupMLS,
  createLedgerEntrySlot,
  guardedReplace,
  readHubEpochKey,
  simpleHandleAccess,
  withRotationSigner,
} from '@kumiai/mls-rpc'
import { createRealGroupFactory, type RealMember } from '@kumiai/mls-rpc-testing'
import {
  commitTopic,
  createGroupPeer,
  encodeRecoveryAttempt,
  type GroupMLS,
  openRecoveryRecord,
  recoveryIdentity,
  rendezvousTopic,
  type SubscribeFailure,
} from '@kumiai/rpc'
import { controlRecoveryClock, createMemoryRecoveryJournal } from '@kumiai/rpc-testing'
import { toB64U } from '@sozai/codec'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import {
  chat,
  createMemoryAppOutbox,
  createMemoryCommitJournal,
  encodeJournal,
} from './app-lane-e2e.js'
import { createActivationPeerStores } from './fixtures/activation-host.js'
import {
  type Connection,
  observeCommitTraffic,
  wireFixture,
} from './fixtures/delegated-recovery.js'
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

async function setup({
  skew = 0,
  unadopted = false,
  rendezvousOnly = false,
}: {
  skew?: number
  unadopted?: boolean
  rendezvousOnly?: boolean
} = {}) {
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
  const handles = new Map<RealMember, ReturnType<typeof simpleHandleAccess>>()
  const access = (member: RealMember) => {
    const prior = handles.get(member)
    if (prior != null) return prior
    const next = simpleHandleAccess({
      handle: () => member.handle,
      adopt: (next) => {
        member.handle = next
      },
    })
    handles.set(member, next)
    return next
  }
  let responding = true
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
      sealGroupInfo: (request) =>
        responding
          ? trackWork(() => mls.sealGroupInfo(request))
          : Promise.reject(new Error('Recovery responder is offline')),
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
  const stores = new Map<RealMember, ReturnType<typeof createActivationPeerStores>>()
  const logSource = `hub:${await wire.store.storeID()}`
  for (const member of [alice, ...real.members]) {
    const saved = createActivationPeerStores()
    await saved.source({ groupID: member.handle.groupID, anchored: true, requested: { logSource } })
    stores.set(member, saved)
  }
  const creatorStores = stores.get(alice)
  if (creatorStores == null) throw new Error('Missing creator stores')
  await creatorStores.registrationStore.put(encodeSignedHubStatement(signed))
  const prove = async (member: RealMember, _connection: Connection) => {
    await finish((member === alice ? responder : requester).peer.resync())
  }
  let delivery = true
  const withheld = new Set<string>()
  const make = (
    member: RealMember,
    connection: Connection,
    realMLS = port(member),
    journal = createMemoryRecoveryJournal(),
  ) => {
    const saved = stores.get(member)
    if (saved == null) throw new Error('Missing host stores')
    const mapped = observeCommitTraffic({
      adapter: connection.adapter,
      realMLS,
      boundTopic: topicID,
      deliverCommit: (message) =>
        member !== alice || (delivery && !withheld.has(message.sequenceID)),
    })
    const subscribe = mapped.hub.subscribe
    mapped.hub.subscribe = (params) => trackWork(async () => subscribe(params))
    const publish = mapped.hub.publish
    mapped.hub.publish = (params) => trackWork(() => publish(params))
    const fetchTopic = mapped.hub.fetchTopic
    mapped.hub.fetchTopic = (params) => trackWork(() => fetchTopic(params))
    const chain = mapped.hub.chain
    if (chain != null) {
      mapped.hub.chain = {
        get audience() {
          return chain.audience
        },
        register: (params) => trackWork(() => chain.register(params)),
        bind: (params) => trackWork(() => chain.bind(params)),
        prove: (params) => trackWork(() => chain.prove(params)),
        control: (params) => trackWork(() => chain.control(params)),
        info: (params) => trackWork(() => chain.info(params)),
      }
    }
    const activationErrors: Array<unknown> = []
    const subscriptionFailures: Array<SubscribeFailure> = []
    const peer = createGroupPeer<Record<string, typeof chat>>({
      logSource,
      ...saved,
      runtime: createRuntime({ monotonicNow: () => Date.now() }),
      hub: mapped.hub,
      mls: mapped.mls,
      crypto: createGroupCrypto({ access: access(member) }),
      localDID: member.identity.id,
      recoveryJournal: journal,
      journal: createMemoryCommitJournal(),
      appOutbox: createMemoryAppOutbox(),
      appOutboxLimit: 128,
      protocols: { chat },
      handlers: {
        chat: { 'chat/changed': () => {}, 'chat/posted': () => {}, 'chat/double': () => ({}) },
      },
      adoptJournalled: async () => {},
      recovery: { timeoutMs: 120, deadlineMs: 600, getDelayMs: () => 5 },
      onError: ({ error }) => activationErrors.push(error),
      onSubscribeFailed: (failure) => subscriptionFailures.push(failure),
    })
    cleanup.push(async () => {
      await peer.dispose()
      if (member === alice) {
        expect(subscriptionFailures).toEqual([])
      } else {
        for (const failure of subscriptionFailures) {
          expect(failure).toMatchObject({
            topicID,
            permanent: false,
            error: { code: 'KM02', data: { reason: 'PROOF_REQUIRED' } },
          })
        }
      }
    })
    return { ...mapped, peer, journal, subscriptionFailures, activationErrors }
  }
  const responder = make(alice, a, aliceMLS)
  await finish(responder.peer.resync())
  if (unadopted) {
    const carol = real.members[1]
    if (carol == null) throw new Error('Missing removed member')
    const parent = alice.handle
    const leafIndex = parent.findMemberLeafIndex(carol.identity.id)
    if (leafIndex == null) throw new Error('Missing removed leaf')
    const removed = await removeMember({ identity: alice.identity, group: parent, leafIndex })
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
          await guardedReplace({ access: access(alice), next: removed.newGroup })
        },
      },
    })
    expect(await finish(responder.peer.commit({ build: async () => pending }))).toBeDefined()
    const childKey = await readHubEpochKey(alice.handle)
    const signed = {
      parent: deriveNodeID({ chainID, publicKey: root.publicKey }),
      child: deriveNodeID({ chainID, publicKey: childKey.publicKey }),
    }
    const info = await a.adapter.chain?.info({
      chainID: toB64U(chainID),
      nodes: [toB64U(signed.parent), toB64U(signed.child)],
    })
    expect(info?.nodes?.map(({ state }) => state)).toEqual(['live', 'live'])
    await access(bob).mutate(async (handle) =>
      handle.processMessage({
        message: pending.commit,
        resolveCarriedTokens: async () => pending.tokens,
      }),
    )
  }
  const installUnpublishedBranch = async () => {
    const offlineRole = await signLedgerEntry({
      identity: alice.identity,
      entry: {
        type: ROLE_ENTRY_TYPE,
        groupID: bob.handle.groupID,
        subject: bob.identity.id,
        value: 'admin',
      },
    })
    real.bodies.set(ledgerEntryDigest(offlineRole), offlineRole)
    const offlineCommit = await commitLedgerEntries({
      identity: alice.identity,
      group: alice.handle,
      tokens: [offlineRole],
      yield: false,
    })
    await access(bob).mutate(async (handle) =>
      handle.processMessage({
        message: offlineCommit.commitMessage,
        resolveCarriedTokens: async () => offlineCommit.carriedTokens,
      }),
    )
  }
  if (rendezvousOnly || unadopted) await installUnpublishedBranch()
  const requester = make(bob, b, bobMLS)
  if (rendezvousOnly || unadopted)
    await expect(finish(requester.peer.resync())).rejects.toMatchObject({
      code: 'KM05',
      data: { reason: 'NODE_UNKNOWN' },
    })
  else await finish(requester.peer.resync())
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
    access,
    setResponding: (value: boolean) => {
      responding = value
    },
    adoptAccepted: async ({ commit, position }: { commit: Uint8Array; position: string }) => {
      delivery = true
      withheld.delete(position)
      const before = alice.handle.epoch
      await finish(responder.peer.resync())
      expect(alice.handle.epoch).toBe(before + 1n)
      expect(responder.processed).toContainEqual(
        expect.objectContaining({ commit, transition: expect.objectContaining({ topicID }) }),
      )
      delivery = false
    },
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
  const s = await setup({ rendezvousOnly: true })
  await expect(
    s.b.adapter.fetchTopic({ subscriberDID: s.bob.identity.id, topicID: s.topicID, bound: true }),
  ).rejects.toMatchObject({ code: 'KM02', data: { reason: 'PROOF_REQUIRED' } })
  expect(await finish(s.requester.peer.recover())).toMatchObject({ advanced: true })
  expect(s.bob.handle.epoch).toBe(s.alice.handle.epoch)
  expect(s.requester.delegatedPublications[0]?.params.topicID).toBe(s.topicID)
  expect(s.requester.subscriptionFailures).toHaveLength(0)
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
  const s = await setup({ skew })
  expect(await finish(s.requester.peer.recover())).toMatchObject({ advanced: true })
})

test.each([301, -601])('a responder clock %s is refused and backs off', async (skew) => {
  const s = await setup({ skew })
  const epoch = s.bob.handle.epoch
  expect(await finish(s.requester.peer.recover())).toMatchObject({ advanced: false })
  expect(s.bob.handle.epoch).toBe(epoch)
  expect(s.requester.errors).toHaveLength(3)
  expect(s.requester.errors).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ code: 'KM02', data: { reason: 'INVALID_STATEMENT' } }),
    ]),
  )
})

for (const adopted of [false, true]) {
  test(
    adopted
      ? 'a rejoiner recovers again after another member adopted its abandoned child'
      : 'a rejoiner recovers from a live unadopted parent that has an abandoned child',
    async () => {
      const s = await setup({ unadopted: !adopted })
      const accepted = await s.acceptedWithoutAdoption()
      if (adopted)
        await s.adoptAccepted({
          commit: accepted.record.attempt.commit,
          position: accepted.position,
        })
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
  const s = await setup({ skew: 301 })
  expect(await finish(s.requester.peer.recover())).toMatchObject({ advanced: false })
  const parent = s.alice.handle
  const leafIndex = parent.findMemberLeafIndex(s.bob.identity.id)
  if (leafIndex == null) throw new Error('Missing removed leaf')
  const removed = await removeMember({ identity: s.alice.identity, group: parent, leafIndex })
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
        await guardedReplace({ access: s.access(s.alice), next: removed.newGroup })
      },
    },
  })
  await expect(
    finish(s.responder.peer.commit({ build: async () => pending })),
  ).resolves.toBeDefined()
  expect(s.responder.published.at(-1)).toHaveProperty('sequenceID')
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
      if (adopted) s.setResponding(false)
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
        expect.arrayContaining([
          expect.objectContaining({ code: 'KM02', data: { reason: 'INVALID_STATEMENT' } }),
        ]),
      )
      release.resolve()
      await finish(landed.promise)
      const position = await landed.promise
      s.withhold(position)
      const delegated = record.attempt.delegated
      if (delegated == null) throw new Error('Missing transition')
      if (adopted) {
        await s.adoptAccepted({ commit: record.attempt.commit, position })
        await expect(finish(restarted.peer.recover())).resolves.toMatchObject({ advanced: false })
        s.setResponding(true)
      }
      s.setDelivery(true)
      const recovered = await finish(restarted.peer.recover())
      expect(recovered).toMatchObject({ advanced: true })
      expect(restarted.delegatedPublications.at(-1)?.params.expectedHead).toBe(position)
      expect(s.bob.handle.epoch).toBe(s.alice.handle.epoch)
    },
  )
}
