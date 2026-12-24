import type { MultiKeyIdentity } from '@kokuin/token'
import { expect, test } from 'vitest'

import type { NativeState as EngineState } from '../src/engine/native-state.js'
import { ownHandshakeGeneration } from '../src/engine/reservation.js'
import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  type GroupHandle,
  processWelcome,
} from '../src/group.js'
import {
  mergeReceiveState,
  restoreGroupState,
  type SerializedGroupState,
  serializeGroupState,
} from '../src/group-state.js'
import { GroupStateMismatchError, type GroupStateMismatchField } from '../src/index.js'
import { ledgerEntryDigest } from '../src/ledger.js'
import { fixtureOptions } from './fixtures/capability-tokens.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { identityForGroup, randomIdentity } from './fixtures/device.js'
import {
  decodeEngine,
  encodeEngine,
  engineCheckpoint,
  engineState,
  type TestCheckpoint,
} from './fixtures/engine.js'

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
  for (const token of invite.ledgerEntries) tokens.set(ledgerEntryDigest(token), token)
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
  return { aliceGroup: added.newGroup, bobGroup, aliceIdentity: alice, tokens }
}

async function soloGroup(groupID: string) {
  const { group } = await createGroup(
    fixtureOptions({ now: Date.now, identity: await randomIdentity(), groupID }),
  )
  return group
}

async function reserved(groupID: string) {
  const group = await soloGroup(groupID)
  await group.reserveHandshakeGeneration(() => {})
  return group
}

function validCheckpoint(
  serialized: SerializedGroupState,
  change: (checkpoint: TestCheckpoint) => void,
) {
  const checkpoint = decodeEngine(serialized.mlsState)
  if (checkpoint == null) throw new Error('Could not decode checkpoint')
  change(checkpoint)
  return { ...serialized, mlsState: encodeEngine(checkpoint) }
}

type ExpectMismatchParams = {
  durable: SerializedGroupState
  volatile: Uint8Array
  field: GroupStateMismatchField
}

function expectMismatch({ durable, volatile, field }: ExpectMismatchParams) {
  expect(() => mergeReceiveState(durable, volatile)).toThrow(GroupStateMismatchError)
  expect(() => mergeReceiveState(durable, volatile)).toThrow(
    expect.objectContaining({
      field,
      code: 'KM02',
      reason: 'GROUP_STATE_MISMATCH',
      name: 'GroupStateMismatchError',
      message: `Group state mismatch: ${field}`,
    }),
  )
}

async function inviteAnother(group: GroupHandle, identity: MultiKeyIdentity) {
  const recipient = await randomIdentity()
  const { invite } = await createInvite({
    group,
    identity,
    recipientDID: recipient.id,
    permission: 'member',
  })
  const bundle = await createKeyPackageBundle(
    fixtureOptions({ now: Date.now, identity: recipient }),
  )
  return await commitInvite({
    identity: identityForGroup(group),
    now: Date.now,
    group,
    invite,
    keyPackage: bundle.publicPackage,
  })
}

test('a consumption that failed to persist stays consumed after merge', async () => {
  const alice = await soloGroup('merge-failed-consume')
  let durable = serializeGroupState(alice)
  await alice.reserveHandshakeGeneration((handle) => {
    durable = serializeGroupState(handle)
  })
  const failure = new Error('persist failed')
  await expect(
    alice.consumeHandshakeReservation(() => {
      throw failure
    }),
  ).rejects.toBe(failure)
  const volatile = serializeGroupState(alice).mlsState
  const merged = await restoreGroupState({
    resolveControllerChain: fixtureResolveControllerChain,
    serialized: mergeReceiveState(durable, volatile),
  })
  expect(engineCheckpoint(merged).reservation).toEqual({
    epoch: alice.epoch,
    generation: 1,
    consumed: true,
  })
})

test('consumed on the durable side wins over an unconsumed volatile copy', async () => {
  const alice = await reserved('merge-durable-consumed')
  const volatile = serializeGroupState(alice).mlsState
  let durable = serializeGroupState(alice)
  await alice.consumeHandshakeReservation((handle) => {
    durable = serializeGroupState(handle)
  })
  expect(
    engineCheckpoint(
      await restoreGroupState({
        resolveControllerChain: fixtureResolveControllerChain,
        serialized: mergeReceiveState(durable, volatile),
      }),
    ).reservation,
  ).toEqual({ epoch: alice.epoch, generation: 1, consumed: true })
})

test('a higher fresh reservation replaces a lower consumed one', async () => {
  const alice = await reserved('merge-higher')
  await alice.consumeHandshakeReservation(() => {})
  const durable = serializeGroupState(alice)
  await alice.reserveHandshakeGeneration(() => {})
  expect(
    engineCheckpoint(
      await restoreGroupState({
        resolveControllerChain: fixtureResolveControllerChain,
        serialized: mergeReceiveState(durable, serializeGroupState(alice).mlsState),
      }),
    ).reservation,
  ).toEqual({ epoch: alice.epoch, generation: 2, consumed: false })
})

test('a higher reservation on the durable side replaces a lower volatile one', async () => {
  const alice = await reserved('merge-durable-higher')
  await alice.consumeHandshakeReservation(() => {})
  const volatile = serializeGroupState(alice).mlsState
  await alice.reserveHandshakeGeneration(() => {})
  const durable = serializeGroupState(alice)
  expect(
    engineCheckpoint(
      await restoreGroupState({
        resolveControllerChain: fixtureResolveControllerChain,
        serialized: mergeReceiveState(durable, volatile),
      }),
    ).reservation,
  ).toEqual({ epoch: alice.epoch, generation: 2, consumed: false })
})

test('a reservation behind the merged handshake ratchet is dropped', async () => {
  const alice = await reserved('merge-behind')
  const durable = serializeGroupState(alice)
  await alice.consumeHandshakeReservation(() => {})
  await alice.reserveHandshakeGeneration(() => {})
  const volatile = validCheckpoint(serializeGroupState(alice), (checkpoint) => {
    checkpoint.reservation = null
  })
  const merged = await restoreGroupState({
    resolveControllerChain: fixtureResolveControllerChain,
    serialized: mergeReceiveState(durable, volatile.mlsState),
  })
  expect(engineCheckpoint(merged).reservation).toBeNull()
  expect(ownHandshakeGeneration(engineState(merged) as EngineState)).toBe(2)
})

test('a reservation on one side only is kept', async () => {
  const alice = await reserved('merge-one-side')
  const withReservation = serializeGroupState(alice)
  const without = validCheckpoint(withReservation, (checkpoint) => {
    checkpoint.reservation = null
  })
  for (const [durable, volatile] of [
    [withReservation, without],
    [without, withReservation],
  ] as const) {
    expect(
      engineCheckpoint(
        await restoreGroupState({
          resolveControllerChain: fixtureResolveControllerChain,
          serialized: mergeReceiveState(durable, volatile.mlsState),
        }),
      ).reservation,
    ).toEqual({ epoch: alice.epoch, generation: 1, consumed: false })
  }
})

test('a reservation from another epoch is dropped', async () => {
  const { aliceGroup } = await twoMemberGroup('merge-stale-epoch')
  expect(aliceGroup.epoch).toBeGreaterThanOrEqual(1n)
  await aliceGroup.reserveHandshakeGeneration(() => {})
  const base = serializeGroupState(aliceGroup)
  const durable = validCheckpoint(base, (checkpoint) => {
    checkpoint.reservation = null
  })
  const volatile = validCheckpoint(base, (checkpoint) => {
    checkpoint.reservation = {
      epoch: checkpoint.state.groupContext.epoch - 1n,
      generation: 1,
      consumed: false,
    }
  })
  expect(
    engineCheckpoint(
      await restoreGroupState({
        resolveControllerChain: fixtureResolveControllerChain,
        serialized: mergeReceiveState(durable, volatile.mlsState),
      }),
    ).reservation,
  ).toBeNull()
})

test('a stale-epoch reservation on the durable side is dropped', async () => {
  const { aliceGroup } = await twoMemberGroup('merge-durable-stale-epoch')
  expect(aliceGroup.epoch).toBeGreaterThanOrEqual(1n)
  await aliceGroup.reserveHandshakeGeneration(() => {})
  const base = serializeGroupState(aliceGroup)
  const volatile = validCheckpoint(base, (checkpoint) => {
    checkpoint.reservation = null
  })
  const durable = validCheckpoint(base, (checkpoint) => {
    checkpoint.reservation = {
      epoch: checkpoint.state.groupContext.epoch - 1n,
      generation: 1,
      consumed: false,
    }
  })
  expect(
    engineCheckpoint(
      await restoreGroupState({
        resolveControllerChain: fixtureResolveControllerChain,
        serialized: mergeReceiveState(durable, volatile.mlsState),
      }),
    ).reservation,
  ).toBeNull()
})

test('a reservation ahead of its own ratchet is refused', async () => {
  const base = serializeGroupState(await reserved('merge-ahead'))
  const corrupt = patchEnvelope(base, (view) => view.setUint32(14, 2))
  expect(() => mergeReceiveState(corrupt, base.mlsState)).toThrow('Could not decode ClientState')
  expect(() => mergeReceiveState(base, corrupt.mlsState)).toThrow('Could not decode ClientState')
})

test('states of different members are refused', async () => {
  const { aliceGroup, bobGroup } = await twoMemberGroup('merge-members')
  expectMismatch({
    durable: serializeGroupState(aliceGroup),
    volatile: serializeGroupState(bobGroup).mlsState,
    field: 'leafIndex',
  })
})

test('states of different epochs are refused', async () => {
  const { aliceGroup, bobGroup, aliceIdentity, tokens } = await twoMemberGroup('merge-epochs')
  const before = serializeGroupState(bobGroup)
  const commit = await inviteAnother(aliceGroup, aliceIdentity)
  for (const token of commit.invite.ledgerEntries) tokens.set(ledgerEntryDigest(token), token)
  await bobGroup.processMessage({
    resolveCarriedTokens: async () => commit.carriedTokens,
    message: commit.commitMessage,
  })
  expectMismatch({
    durable: before,
    volatile: serializeGroupState(bobGroup).mlsState,
    field: 'epoch',
  })
})

test('states of different groups are refused', async () => {
  const alice = await soloGroup('merge-group-a')
  const bob = await soloGroup('merge-group-b')
  expectMismatch({
    durable: serializeGroupState(alice),
    volatile: serializeGroupState(bob).mlsState,
    field: 'groupID',
  })
})

test('forked states of the same epoch are refused', async () => {
  const identity = await randomIdentity()
  const { group: alice } = await createGroup(
    fixtureOptions({ now: Date.now, identity, groupID: 'merge-fork' }),
  )
  const left = await inviteAnother(alice.clone(), identity)
  const right = await inviteAnother(alice.clone(), identity)
  expect(left.newGroup.epoch).toBe(right.newGroup.epoch)
  expect(engineState(left.newGroup).groupContext.treeHash).not.toEqual(
    engineState(right.newGroup).groupContext.treeHash,
  )
  expectMismatch({
    durable: serializeGroupState(left.newGroup),
    volatile: serializeGroupState(right.newGroup).mlsState,
    field: 'treeHash',
  })
})

function patchEnvelope(serialized: SerializedGroupState, patch: (view: DataView) => void) {
  const mlsState = serialized.mlsState.slice()
  patch(new DataView(mlsState.buffer))
  return { ...serialized, mlsState }
}

test.each([2 ** 53, 1])('mergeReceiveState checks the durable epoch column: %s', async (epoch) => {
  const base = serializeGroupState(await soloGroup('merge-column'))
  expectMismatch({ durable: { ...base, epoch }, volatile: base.mlsState, field: 'serializedEpoch' })
})

test('mergeReceiveState refuses a malformed volatile envelope', async () => {
  const base = serializeGroupState(await soloGroup('merge-malformed'))
  const corrupt = patchEnvelope(base, (view) => view.setUint8(5, 2))
  expect(() => mergeReceiveState(base, corrupt.mlsState)).toThrow('Could not decode ClientState')
})
