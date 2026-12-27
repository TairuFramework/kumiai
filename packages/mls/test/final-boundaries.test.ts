import { expect, test, vi } from 'vitest'

import { decodeEnvelope, encodeEnvelope } from '../src/engine/codec.js'
import { createEngineCommit } from '../src/engine/commit.js'
import {
  type NativeContext as EngineContext,
  type NativeState as EngineState,
  nativeState,
} from '../src/engine/native-state.js'
import { zeroFreshSecrets } from '../src/engine/send.js'
import {
  commitInvite,
  commitLedgerEntries,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  processWelcome,
} from '../src/group.js'
import { deriveGroup } from '../src/group-handle.js'
import { restoreGroupState, serializeGroupState } from '../src/group-state.js'
import { ledgerEntryDigest, signLedgerEntry } from '../src/ledger.js'
import * as authentication from '../src/registry.js'
import type { Invite } from '../src/types.js'
import { fixtureLookup, fixtureOptions } from './fixtures/capability-tokens.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { identityForGroup, randomIdentity } from './fixtures/device.js'
import {
  engineCheckpoint,
  engineContext,
  engineState,
  type TestCheckpoint,
} from './fixtures/engine.js'

test('restore refuses a reservation without its own handshake leaf', async () => {
  const { group } = await createGroup(
    fixtureOptions({
      identity: await randomIdentity(),
      groupID: 'missing-handshake',
      now: Date.now,
    }),
  )
  const state = structuredClone(engineState(group))
  delete state.secretTree.leafNodes[state.privatePath.leafIndex * 2]
  const bytes = encodeEnvelope({
    recoveryReceipts: [],
    state: state as EngineState,
    reservation: { epoch: group.epoch, generation: 0, consumed: false },
  })
  expect(decodeEnvelope(bytes)).toBeUndefined()
})

test('derive requires an advanced epoch', async () => {
  const { group } = await createGroup(
    fixtureOptions({
      identity: await randomIdentity(),
      groupID: 'derive-epoch',
      now: Date.now,
    }),
  )
  await expect(
    deriveGroup({
      capabilityTokens: [...fixtureLookup().held.values()],
      group,
      state: engineCheckpoint(group).state as EngineState,
    }),
  ).rejects.toThrow('epoch')
})

test('derived handles retain independent historical receive secrets', async () => {
  const { aliceGroup, bobGroup, alice, tokens } = await twoMemberGroup('derive-secrets')
  const carol = await randomIdentity()
  const { invite } = await createInvite({
    group: aliceGroup,
    identity: alice,
    recipientDID: carol.id,
    permission: 'member',
  })
  const bundle = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: carol }))
  const added = await commitInvite({
    identity: identityForGroup(aliceGroup),
    now: Date.now,
    group: aliceGroup,
    keyPackage: bundle.publicPackage,
    invite,
  })
  for (const token of invite.ledgerEntries) tokens.set(ledgerEntryDigest(token), token)
  await bobGroup.processMessage({
    resolveCarriedTokens: async () => added.carriedTokens,
    message: added.commitMessage,
  })
  const source = added.newGroup
  const token = await signLedgerEntry({
    identity: alice,
    entry: { type: 'note', groupID: aliceGroup.groupID, subject: alice.id, value: 'candidate' },
  })
  await source.decrypt({ message: await bobGroup.encrypt({ plaintext: new Uint8Array([18]) }) })
  const candidate = await commitLedgerEntries({
    identity: identityForGroup(source),
    group: source,
    tokens: [token],
  })
  const message = await bobGroup.encrypt({ plaintext: new Uint8Array([19]) })
  expect((await source.decrypt({ message })).payload).toEqual(new Uint8Array([19]))
  expect((await candidate.newGroup.decrypt({ message })).payload).toEqual(new Uint8Array([19]))
})

test('restores the persisted X-Wing ciphersuite', async () => {
  const { group } = await createGroup(
    fixtureOptions({
      identity: await randomIdentity(),
      groupID: 'restore-suite',
      now: Date.now,
      ciphersuiteName: 'MLS_256_XWING_AES256GCM_SHA512_Ed25519',
    }),
  )
  const restored = await restoreGroupState({
    resolveControllerChain: fixtureResolveControllerChain,
    serialized: serializeGroupState(group),
  })
  const message = await restored.encrypt({ plaintext: new Uint8Array([23]) })
  expect((await group.decrypt({ message })).payload).toEqual(new Uint8Array([23]))
})

async function twoMemberGroup(groupID: string) {
  const alice = await randomIdentity()
  const bob = await randomIdentity()
  const tokens = new Map<string, string>()
  const resolveLedgerEntries = async (ids: Array<string>) =>
    ids.map((id) => {
      const token = tokens.get(id)
      if (token == null) throw new Error(`unknown ledger entry ${id}`)
      return token
    })
  const publish = (invite: Invite) => {
    for (const token of invite.ledgerEntries) tokens.set(ledgerEntryDigest(token), token)
  }

  const { group: created } = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity: alice,
      groupID,
      resolveLedgerEntries,
    }),
  )
  const { invite } = await createInvite({
    group: created,
    identity: alice,
    recipientDID: bob.id,
    permission: 'member',
  })
  publish(invite)
  const bundle = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity: bob }))
  const added = await commitInvite({
    identity: identityForGroup(created),
    now: Date.now,
    group: created,
    keyPackage: bundle.publicPackage,
    invite,
  })
  const { group: bobGroup } = await processWelcome({
    identity: bob,
    invite,
    welcome: added.welcomeMessage,
    keyPackageBundle: bundle,
    options: { resolveControllerChain: fixtureResolveControllerChain, resolveLedgerEntries },
  })
  return { aliceGroup: added.newGroup, bobGroup, alice, tokens }
}

test('acceptance folding failure restores the durable checkpoint', async () => {
  const { aliceGroup, bobGroup, alice, tokens } = await twoMemberGroup('fold-rollback')
  await bobGroup.reserveHandshakeGeneration(() => {})
  const token = await signLedgerEntry({
    identity: alice,
    entry: { type: 'note', groupID: aliceGroup.groupID, subject: alice.id, value: 'fold' },
  })
  tokens.set(ledgerEntryDigest(token), token)
  const commit = await commitLedgerEntries({
    identity: identityForGroup(aliceGroup),
    group: aliceGroup,
    tokens: [token],
  })
  const before = serializeGroupState(bobGroup)
  const checkpoint = engineCheckpoint(bobGroup)
  const epoch = bobGroup.epoch
  const original = authentication.foldControl
  const spy = vi.spyOn(authentication, 'foldControl').mockImplementation(async (...args) => {
    if (bobGroup.epoch !== epoch) throw new Error('acceptance folding failure')
    return original(...args)
  })
  const persist = vi.fn()
  try {
    await expect(
      bobGroup.processMessage({
        resolveCarriedTokens: async () => commit.carriedTokens,
        message: commit.commitMessage,
        persist,
      }),
    ).rejects.toThrow('acceptance folding failure')
    expect(persist).not.toHaveBeenCalled()
    expect(serializeGroupState(bobGroup)).toEqual(before)
    expect(engineCheckpoint(bobGroup)).toBe(checkpoint)
  } finally {
    spy.mockRestore()
  }
  await bobGroup.processMessage({
    resolveCarriedTokens: async () => commit.carriedTokens,
    message: commit.commitMessage,
    persist,
  })
  expect(persist).toHaveBeenCalledOnce()
})

test('self-removal persists a reservation before consuming a handshake', async () => {
  const { bobGroup } = await twoMemberGroup('self-removal-durable')
  const snapshots: Array<TestCheckpoint> = []
  await bobGroup.proposeSelfRemoval({
    persist: (handle) => {
      snapshots.push(structuredClone(engineCheckpoint(handle)))
    },
  })
  expect(snapshots[0]?.reservation).toMatchObject({ consumed: false })
  expect(snapshots[1]?.reservation).toMatchObject({ consumed: true })
  expect(snapshots[0]?.reservation?.generation).toBe(snapshots[1]?.reservation?.generation)
})

test('rollback wipes abandoned epoch keys while preserving the previous checkpoint', async () => {
  const { group } = await createGroup(
    fixtureOptions({
      identity: await randomIdentity(),
      groupID: 'rollback-keys',
      now: Date.now,
    }),
  )
  const before = serializeGroupState(group)
  const made = await createEngineCommit({
    state: engineState(group) as EngineState,
    context: engineContext(group) as EngineContext,
    proposals: [],
    ratchetTreeExtension: true,
    authenticatedData: new Uint8Array(),
  })
  const next = nativeState(made.state)
  zeroFreshSecrets(engineState(group) as EngineState, made.state)
  expect(next.keySchedule.exporterSecret).toEqual(
    new Uint8Array(next.keySchedule.exporterSecret.length),
  )
  expect(serializeGroupState(group)).toEqual(before)
})

test('self-removal refuses a missing persistence callback', async () => {
  const { group } = await createGroup(
    fixtureOptions({
      identity: await randomIdentity(),
      groupID: 'self-removal-persist-required',
      now: Date.now,
    }),
  )
  await expect(group.proposeSelfRemoval(undefined as never)).rejects.toThrow('requires persistence')
})
