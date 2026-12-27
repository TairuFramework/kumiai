import type { SignedEvent } from '@kokuin/controller'
import type { MultiKeyIdentity } from '@kokuin/token'
import {
  deriveChainID,
  deriveRendezvousKeyPair,
  encodeSignedHubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
  verifyHubStatement,
} from '@kumiai/hub-chain'
import type { AuthorizeHook } from '@kumiai/hub-server'
import {
  type ControllerBinding,
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  type GroupHandle,
  processWelcome,
} from '@kumiai/mls'
import * as adapter from '@kumiai/mls-rpc'
import { createGroupMLS, createLedgerEntrySlot, simpleHandleAccess } from '@kumiai/mls-rpc'
import { commitTopic, type PendingCommit, rendezvousTopic, type SignedRotation } from '@kumiai/rpc'
import {
  testCommitJournalConformance,
  testCommitReadmissionConformance,
} from '@kumiai/rpc-conformance'
import { afterEach, expect, test, vi } from 'vitest'

import {
  createMemoryCommitJournal,
  encodeJournal,
  type Member,
  makeMember,
} from './app-lane-e2e.js'
import { createActivationPeerStores } from './fixtures/activation-host.js'
import { fixtureOptions } from './fixtures/capability-tokens.js'
import { revokeChain } from './fixtures/controller-chain.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { createWireHub } from './log-hub-over-wire.js'

const fixture = (await import('./fixtures/lifecycle.js')) as {
  agent(byte: number): Promise<MultiKeyIdentity>
  inception: SignedEvent
  timedBinding(params: {
    identity: MultiKeyIdentity
    iat: number
    exp: number
  }): Promise<ControllerBinding>
}
const controller = (await import('./fixtures/lifecycle.js')) as {
  controllerSeed: Uint8Array
  controllerID: string
}

afterEach(() => vi.restoreAllMocks())

async function setup(anchored = false, authorize?: AuthorizeHook) {
  vi.spyOn(Date, 'now').mockReturnValue(150_000)
  const identity = await fixture.agent(41)
  const subjectIdentity = await fixture.agent(61)
  const subject = subjectIdentity.id
  const entrySlot = createLedgerEntrySlot()
  let group = (
    await createGroup(
      fixtureOptions({
        now: Date.now,
        identity,
        groupID: 'proven-revoke',
        ...(anchored
          ? {
              hub: {
                genesisKey: hubKeyPairFromSeed(new Uint8Array(32).fill(7)).publicKey,
                initialControllerKey: null,
              },
            }
          : {}),
        controllerLog: { chain: [fixture.inception], events: [] },
        controller: await fixture.timedBinding({ identity: identity, iat: 100, exp: 200 }),
        resolveLedgerEntries: entrySlot.resolve,
      }),
    )
  ).group
  const subjectBundle = await createKeyPackageBundle(
    fixtureOptions({
      now: Date.now,
      identity: subjectIdentity,
      controller: await fixture.timedBinding({ identity: subjectIdentity, iat: 100, exp: 200 }),
    }),
  )
  const subjectInvite = await createInvite({ group, identity, recipientDID: subject })
  group = (
    await commitInvite({
      identity,
      now: Date.now,
      group,
      keyPackage: subjectBundle.publicPackage,
      invite: subjectInvite.invite,
    })
  ).newGroup
  const carol = await fixture.agent(81)
  const bundle = await createKeyPackageBundle(
    fixtureOptions({
      now: Date.now,
      identity: carol,
      controller: await fixture.timedBinding({ identity: carol, iat: 100, exp: 200 }),
    }),
  )
  const { invite } = await createInvite({ group, identity, recipientDID: carol.id })
  const added = await commitInvite({
    identity,
    now: Date.now,
    group,
    keyPackage: bundle.publicPackage,
    invite,
  })
  group = added.newGroup
  const carolSlot = createLedgerEntrySlot()
  const joined = await processWelcome({
    identity: carol,
    invite,
    welcome: added.welcomeMessage,
    keyPackageBundle: bundle,
    options: {
      resolveControllerChain: fixtureResolveControllerChain,
      resolveLedgerEntries: carolSlot.resolve,
    },
  })
  const revoke = await revokeChain({
    seed: controller.controllerSeed,
    profile: 0,
    did: controller.controllerID,
    chain: [fixture.inception],
    subject: subject,
  })
  const hub = createWireHub({ authenticated: anchored, authorize })
  const stores = createActivationPeerStores()
  const otherStores = createActivationPeerStores()
  const metadata = anchored ? hub.connect(identity) : undefined
  const info = await metadata?.info?.()
  await metadata?.disconnect()
  const logSource = info == null ? 'loopback:proven-revoke' : `hub:${info.storeID}`
  if (anchored) {
    const recoverySecret = await createGroupMLS({
      access: simpleHandleAccess({ handle: () => group, adopt: () => {} }),
      identity,
      entrySlot,
    }).exportRecoverySecret()
    const genesis = hubKeyPairFromSeed(new Uint8Array(32).fill(7))
    const root = await adapter.readHubEpochKey(group)
    await stores.source({ groupID: group.groupID, anchored, requested: { logSource } })
    await otherStores.source({ groupID: group.groupID, anchored, requested: { logSource } })
    await stores.registrationStore.put(
      encodeSignedHubStatement(
        signHubStatement({
          secretKey: genesis.secretKey,
          statement: {
            kind: 'genesis',
            chainID: deriveChainID(genesis.publicKey),
            rootEpoch: root.epoch,
            rootKey: root.publicKey,
            initialControllerKey: null,
            rendezvousKey: deriveRendezvousKeyPair(recoverySecret).publicKey,
            commitTag: commitTopic(recoverySecret),
            rendezvousTag: rendezvousTopic(recoverySecret),
          },
        }),
      ),
    )
  }
  const member = makeMember({
    hub,
    identity,
    group,
    entrySlot,
    ...(anchored
      ? {
          logSource,
          registrationStore: stores.registrationStore,
          adoptionObligations: stores.adoptionObligations,
        }
      : {}),
  })
  if (anchored) await member.peer.resync()
  const other = makeMember({
    hub,
    identity: carol,
    group: joined.group,
    entrySlot: carolSlot,
    ...(anchored ? { logSource, adoptionObligations: otherStores.adoptionObligations } : {}),
  })
  if (anchored) await other.peer.resync()
  return { hub, member, other, mls: member.mls, subject, log: [fixture.inception, revoke] }
}

test('publisher lands one proof commit and a duplicate is already revoked', async () => {
  expect(adapter).toHaveProperty('publishRevokeProof')
  const s = await setup(false, () => true)
  try {
    const epoch = Number(s.member.handle().epoch)
    const result = await adapter.publishRevokeProof({
      identity: s.member.identity,
      peer: s.member.peer,
      mls: s.mls,
      input: { deny: [s.subject], log: { chain: s.log, events: [] } },
      options: { serializeJournal: encodeJournal },
    })
    expect(result).toEqual({
      status: 'committed',
      epoch: epoch + 1,
      effects: [{ kind: 'deny', did: s.subject, ref: { chainIndex: 1 } }],
    })
    expect(s.member.handle().registry.devices.get(s.subject)?.status).toBe('revoked')
    expect(s.member.handle().findMemberLeafIndex(s.subject)).toBeUndefined()
    expect(
      await adapter.publishRevokeProof({
        identity: s.member.identity,
        peer: s.member.peer,
        mls: s.mls,
        input: { deny: [s.subject], log: { chain: s.log, events: [] } },
        options: { serializeJournal: encodeJournal },
      }),
    ).toEqual({ status: 'already-revoked' })
    expect(Number(s.member.handle().epoch)).toBe(epoch + 1)
  } finally {
    await s.member.peer.dispose()
    await s.member.peer.drained()
    await s.other.peer.dispose()
    await s.other.peer.drained()
    await s.hub.dispose()
  }
})

test('restart adopts the journalled derived state with its proof ledger entries', async () => {
  expect(adapter).toHaveProperty('publishRevokeProof')
  const s = await setup(false, () => true)
  let replacement: Member | undefined
  try {
    const before = [...s.member.handle().ledgerTokens]
    await s.member.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'after revoke' } })
    const { promise: delivery, resolve: delivered } = Promise.withResolvers<void>()
    const remove = s.member.appOutbox.remove
    s.member.appOutbox.remove = async (seq) => {
      await remove(seq)
      delivered()
    }
    const access = simpleHandleAccess({
      handle: s.member.handle,
      adopt: async () => {
        throw new Error('crash before adoption')
      },
    })
    const mls = createGroupMLS({
      access,
      identity: s.member.identity,
      entrySlot: s.member.entrySlot,
    })
    await expect(
      adapter.publishRevokeProof({
        identity: s.member.identity,
        peer: s.member.peer,
        mls: mls,
        input: { deny: [s.subject], log: { chain: s.log, events: [] } },
        options: { serializeJournal: encodeJournal },
      }),
    ).rejects.toThrow('crash before adoption')
    expect(s.member.journal.slot()?.holdsLogSends).toBe(true)
    await s.member.peer.dispose()
    await s.member.peer.drained()
    replacement = makeMember({
      hub: s.hub,
      identity: s.member.identity,
      group: s.member.handle(),
      entrySlot: s.member.entrySlot,
      restartOf: s.member,
    })
    await replacement.peer.replay()
    expect(replacement.handle().ledgerTokens.length).toBeGreaterThan(before.length)
    expect(replacement.handle().registry.devices.get(s.subject)?.status).toBe('revoked')
    expect(await replacement.handle().isLedgerComplete()).toBe(true)
    await delivery
    expect(await replacement.appOutbox.list()).toEqual([])
  } finally {
    if (replacement != null) {
      await replacement.peer.dispose()
      await replacement.peer.drained()
    }
    await s.member.peer.dispose()
    await s.member.peer.drained()
    await s.other.peer.dispose()
    await s.other.peer.drained()
    await s.hub.dispose()
  }
})

test('a lost epoch race rebuilds and serialises the proof against the winning recorded log', async () => {
  const s = await setup(false, () => true)
  const target = (await fixture.agent(71)).id
  const prior = s.log[1]
  if (prior == null) throw new Error('Missing revoke event')
  const nextRev = await revokeChain({
    seed: controller.controllerSeed,
    profile: 0,
    did: controller.controllerID,
    chain: s.log,
    subject: target,
  })
  const derived: Array<GroupHandle> = []
  try {
    const epoch = Number(s.member.handle().epoch)
    const result = await adapter.publishRevokeProof({
      identity: s.member.identity,
      peer: s.member.peer,
      mls: s.mls,
      input: { deny: [target], log: { chain: [...s.log, nextRev], events: [] } },
      options: {
        serializeJournal: async (candidate) => {
          derived.push(candidate)
          if (derived.length === 1) {
            await adapter.publishRevokeProof({
              identity: s.other.identity,
              peer: s.other.peer,
              mls: s.other.mls,
              input: { deny: [s.subject], log: { chain: s.log, events: [] } },
              options: { serializeJournal: encodeJournal },
            })
          }
          return encodeJournal(candidate)
        },
      },
    })
    expect(result).toEqual({
      status: 'committed',
      epoch: epoch + 2,
      effects: [{ kind: 'deny', did: target, ref: { chainIndex: 2 } }],
    })
    expect(derived).toHaveLength(2)
    expect(derived[0]?.registry.devices.get(s.subject)?.status).toBe('revoked')
    expect(derived[1]?.registry.devices.get(s.subject)?.status).toBe('revoked')
    expect(derived[1]?.registry.devices.get(target)?.status).toBe('revoked')
    const topic = commitTopic(await s.mls.exportRecoverySecret())
    const frames = await s.hub
      .connect(s.member.identity)
      .fetchTopic({ topicID: topic, subscriberDID: s.member.identity.id })
    expect(frames.messages).toHaveLength(2)
  } finally {
    await s.member.peer.dispose()
    await s.member.peer.drained()
    await s.other.peer.dispose()
    await s.other.peer.drained()
    await s.hub.dispose()
  }
})

test('a winning duplicate proof returns already revoked after the race', async () => {
  const s = await setup(false, () => true)
  let builds = 0
  try {
    expect(
      await adapter.publishRevokeProof({
        identity: s.member.identity,
        peer: s.member.peer,
        mls: s.mls,
        input: { deny: [s.subject], log: { chain: s.log, events: [] } },
        options: {
          serializeJournal: async (candidate) => {
            builds++
            await adapter.publishRevokeProof({
              identity: s.other.identity,
              peer: s.other.peer,
              mls: s.other.mls,
              input: { deny: [s.subject], log: { chain: s.log, events: [] } },
              options: { serializeJournal: encodeJournal },
            })
            return encodeJournal(candidate)
          },
        },
      }),
    ).toEqual({ status: 'already-revoked' })
    expect(builds).toBe(1)
  } finally {
    await s.member.peer.dispose()
    await s.member.peer.drained()
    await s.other.peer.dispose()
    await s.other.peer.drained()
    await s.hub.dispose()
  }
})

testCommitJournalConformance({
  label: 'integration host journal',
  createJournal: createMemoryCommitJournal,
})

testCommitReadmissionConformance({
  label: 'integration host journal',
  createHarness: ({ decide }) => ({
    journal: createMemoryCommitJournal({ readmit: decide }),
    createEntry: ({ publishID }) => ({
      publishID,
      expectedHead: null,
      epoch: 1,
      commit: new Uint8Array([1]),
      tokens: [],
      bodies: [],
      kind: 'ledger',
      journal: new Uint8Array([2]),
    }),
  }),
  createUndecidedError: () => new Error('The host could not decide'),
})

test('non-building outcomes do not serialize or advance', async () => {
  const s = await setup(false, () => true)
  let serializations = 0
  const options = {
    serializeJournal: (group: GroupHandle) => {
      serializations++
      return encodeJournal(group)
    },
  }
  try {
    const epoch = s.member.handle().epoch
    expect(
      await adapter.publishRevokeProof({
        identity: s.member.identity,
        peer: s.member.peer,
        mls: s.mls,
        input: { deny: [s.subject], log: { chain: [fixture.inception], events: [] } },
        options: options,
      }),
    ).toMatchObject({ status: 'not-provable', reason: 'no-rev' })
    const selfRev = await revokeChain({
      seed: controller.controllerSeed,
      profile: 0,
      did: controller.controllerID,
      chain: [fixture.inception],
      subject: s.member.identity.id,
    })
    expect(
      await adapter.publishRevokeProof({
        identity: s.member.identity,
        peer: s.member.peer,
        mls: s.mls,
        input: {
          deny: [s.member.identity.id],
          log: { chain: [fixture.inception, selfRev], events: [] },
        },
        options: options,
      }),
    ).toEqual({ status: 'self-affected', subject: s.member.identity.id })
    expect(serializations).toBe(0)
    expect(s.member.handle().epoch).toBe(epoch)
    expect(s.member.journal.slot()).toBeNull()
    await expect(
      adapter.publishRevokeProof({
        identity: s.member.identity,
        peer: s.member.peer,
        mls: { ...s.mls },
        input: { deny: [s.subject], log: { chain: s.log, events: [] } },
        options: options,
      }),
    ).rejects.toThrow('adapter-created GroupMLS')
  } finally {
    await s.member.peer.dispose()
    await s.member.peer.drained()
    await s.other.peer.dispose()
    await s.other.peer.drained()
    await s.hub.dispose()
  }
})

test('a serializer failure publishes nothing and the caller can rerun', async () => {
  const s = await setup(false, () => true)
  try {
    const epoch = s.member.handle().epoch
    await expect(
      adapter.publishRevokeProof({
        identity: s.member.identity,
        peer: s.member.peer,
        mls: s.mls,
        input: { deny: [s.subject], log: { chain: s.log, events: [] } },
        options: {
          serializeJournal: () => {
            throw new Error('cannot persist journal')
          },
        },
      }),
    ).rejects.toThrow('cannot persist journal')
    expect(s.member.journal.slot()).toBeNull()
    expect(s.member.handle().epoch).toBe(epoch)
    expect(
      await adapter.publishRevokeProof({
        identity: s.member.identity,
        peer: s.member.peer,
        mls: s.mls,
        input: { deny: [s.subject], log: { chain: s.log, events: [] } },
        options: { serializeJournal: encodeJournal },
      }),
    ).toEqual({
      status: 'committed',
      epoch: Number(epoch) + 1,
      effects: [{ kind: 'deny', did: s.subject, ref: { chainIndex: 1 } }],
    })
  } finally {
    await s.member.peer.dispose()
    await s.member.peer.drained()
    await s.other.peer.dispose()
    await s.other.peer.drained()
    await s.hub.dispose()
  }
})

test('the revoke commit signs a rotation from the live epoch key to the adopted one', async () => {
  const s = await setup(true)
  try {
    const before = await adapter.readHubEpochKey(s.member.handle())
    const transcript = {
      chainID: deriveChainID(hubKeyPairFromSeed(new Uint8Array(32).fill(7)).publicKey),
      committerDID: s.member.identity.id,
      commitTopic: 'LiTQjqTW12dPAFIn-qCKZmdtAsWTVu4hKI6VeJ5-W6c',
      expectedHead: null,
      publishID: 'p-1',
    }
    let captured: PendingCommit | undefined
    let first: SignedRotation | undefined
    let second: SignedRotation | undefined
    const result = await adapter.publishRevokeProof({
      identity: s.member.identity,
      peer: {
        commit: async (params) =>
          await s.member.peer.commit({
            ...params,
            build: async () => {
              const pending = await params.build()
              if (pending == null) throw new Error('Expected a revoke commit')
              captured = pending
              if (pending.signRotation == null) throw new Error('Missing signRotation')
              first = await pending.signRotation(transcript)
              second = await pending.signRotation(transcript)
              return pending
            },
          }),
      },
      mls: s.mls,
      input: { deny: [s.subject], log: { chain: s.log, events: [] } },
      options: { serializeJournal: encodeJournal },
    })
    expect(result.status).toBe('committed')
    if (first == null || second == null || captured?.signRotation == null)
      throw new Error('Missing rotation')
    expect(first.signed).toEqual(second.signed)
    expect(
      verifyHubStatement({ signed: first.signed, publicKey: before.publicKey, kind: 'rotation' }),
    ).toBeDefined()
    const adopted = await adapter.readHubEpochKey(s.member.handle())
    expect(adopted.publicKey).toEqual(first.childKey)
    expect(adopted.epoch).toBe(first.epoch)
    await expect(captured.signRotation(transcript)).rejects.toThrow(
      'signRotation: the commit was discarded or accepted',
    )
  } finally {
    await s.member.peer.dispose()
    await s.member.peer.drained()
    await s.other.peer.dispose()
    await s.other.peer.drained()
    await s.hub.dispose()
  }
})
