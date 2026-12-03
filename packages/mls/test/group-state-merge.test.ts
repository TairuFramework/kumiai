import { randomIdentity } from '@kokuin/token'
import { expect, test } from 'vitest'

import { type ClientState, encodeClientState } from '../src/codec.js'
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
  deserializeGroupState,
  mergeReceiveState,
  type SerializedGroupState,
  serializeGroupState,
} from '../src/group-state.js'
import { GroupStateMismatchError, type GroupStateMismatchField } from '../src/index.js'
import { ledgerEntryDigest } from '../src/ledger.js'

async function twoMemberGroup(groupID: string) {
  const alice = randomIdentity()
  const bob = randomIdentity()
  const tokens = new Map<string, string>()
  const resolveLedgerEntries = async (ids: Array<string>) =>
    ids.map((id) => {
      const token = tokens.get(id)
      if (token == null) throw new Error(`unknown ledger entry ${id}`)
      return token
    })
  const { group: created } = await createGroup({
    now: Date.now,
    identity: alice,
    groupID,
    resolveLedgerEntries,
  })
  const { invite } = await createInvite({
    group: created,
    identity: alice,
    recipientDID: bob.id,
    permission: 'member',
  })
  for (const token of invite.ledgerEntries) tokens.set(ledgerEntryDigest(token), token)
  const bundle = await createKeyPackageBundle({ now: Date.now, identity: bob })
  const added = await commitInvite({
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
    ratchetTree: added.newGroup.state.ratchetTree,
    options: { resolveLedgerEntries },
  })
  return { aliceGroup: added.newGroup, bobGroup, aliceIdentity: alice, tokens }
}

async function soloGroup(groupID: string) {
  const { group } = await createGroup({ now: Date.now, identity: randomIdentity(), groupID })
  return group
}

async function reserved(groupID: string) {
  const group = await soloGroup(groupID)
  await group.reserveHandshakeGeneration(() => {})
  return group
}

function crafted(serialized: SerializedGroupState, change: (state: ClientState) => void) {
  const { state } = deserializeGroupState(serialized)
  change(state)
  return { ...serialized, mlsState: encodeClientState(state) }
}

function expectMismatch(
  durable: SerializedGroupState,
  volatile: Uint8Array,
  field: GroupStateMismatchField,
) {
  expect(() => mergeReceiveState(durable, volatile)).toThrow(GroupStateMismatchError)
  expect(() => mergeReceiveState(durable, volatile)).toThrow(
    expect.objectContaining({
      field,
      code: 'GROUP_STATE_MISMATCH',
      name: 'GroupStateMismatchError',
      message: `Group state mismatch: ${field}`,
    }),
  )
}

async function inviteAnother(
  group: GroupHandle,
  identity: Parameters<typeof createInvite>[0]['identity'],
) {
  const recipient = randomIdentity()
  const { invite } = await createInvite({
    group,
    identity,
    recipientDID: recipient.id,
    permission: 'member',
  })
  const bundle = await createKeyPackageBundle({ now: Date.now, identity: recipient })
  return await commitInvite({ now: Date.now, group, invite, keyPackage: bundle.publicPackage })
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
  const merged = deserializeGroupState(mergeReceiveState(durable, volatile)).state
  expect(merged.handshakeReservation).toEqual({ epoch: alice.epoch, generation: 1, consumed: true })
})

test('consumed on the durable side wins over an unconsumed volatile copy', async () => {
  const alice = await reserved('merge-durable-consumed')
  const volatile = serializeGroupState(alice).mlsState
  let durable = serializeGroupState(alice)
  await alice.consumeHandshakeReservation((handle) => {
    durable = serializeGroupState(handle)
  })
  expect(
    deserializeGroupState(mergeReceiveState(durable, volatile)).state.handshakeReservation,
  ).toEqual({ epoch: alice.epoch, generation: 1, consumed: true })
})

test('a higher fresh reservation replaces a lower consumed one', async () => {
  const alice = await reserved('merge-higher')
  await alice.consumeHandshakeReservation(() => {})
  const durable = serializeGroupState(alice)
  await alice.reserveHandshakeGeneration(() => {})
  expect(
    deserializeGroupState(mergeReceiveState(durable, serializeGroupState(alice).mlsState)).state
      .handshakeReservation,
  ).toEqual({ epoch: alice.epoch, generation: 2, consumed: false })
})

test('a higher reservation on the durable side replaces a lower volatile one', async () => {
  const alice = await reserved('merge-durable-higher')
  await alice.consumeHandshakeReservation(() => {})
  const volatile = serializeGroupState(alice).mlsState
  await alice.reserveHandshakeGeneration(() => {})
  const durable = serializeGroupState(alice)
  expect(
    deserializeGroupState(mergeReceiveState(durable, volatile)).state.handshakeReservation,
  ).toEqual({ epoch: alice.epoch, generation: 2, consumed: false })
})

test('a reservation behind the merged handshake ratchet is dropped', async () => {
  const alice = await reserved('merge-behind')
  const durable = serializeGroupState(alice)
  await alice.consumeHandshakeReservation(() => {})
  await alice.reserveHandshakeGeneration(() => {})
  const volatile = crafted(serializeGroupState(alice), (state) => {
    delete state.handshakeReservation
  })
  const merged = deserializeGroupState(mergeReceiveState(durable, volatile.mlsState)).state
  expect(merged.handshakeReservation).toBeUndefined()
  expect(ownHandshakeGeneration(merged)).toBe(2)
})

test('a reservation on one side only is kept', async () => {
  const alice = await reserved('merge-one-side')
  const withReservation = serializeGroupState(alice)
  const without = crafted(withReservation, (state) => {
    delete state.handshakeReservation
  })
  for (const [durable, volatile] of [
    [withReservation, without],
    [without, withReservation],
  ] as const) {
    expect(
      deserializeGroupState(mergeReceiveState(durable, volatile.mlsState)).state
        .handshakeReservation,
    ).toEqual({ epoch: alice.epoch, generation: 1, consumed: false })
  }
})

test('a reservation from another epoch is dropped', async () => {
  const { aliceGroup } = await twoMemberGroup('merge-stale-epoch')
  expect(aliceGroup.epoch).toBeGreaterThanOrEqual(1n)
  await aliceGroup.reserveHandshakeGeneration(() => {})
  const base = serializeGroupState(aliceGroup)
  const durable = crafted(base, (state) => {
    delete state.handshakeReservation
  })
  const volatile = crafted(base, (state) => {
    state.handshakeReservation = {
      epoch: state.groupContext.epoch - 1n,
      generation: 1,
      consumed: false,
    }
  })
  expect(
    deserializeGroupState(mergeReceiveState(durable, volatile.mlsState)).state.handshakeReservation,
  ).toBeUndefined()
})

test('a stale-epoch reservation on the durable side is dropped', async () => {
  const { aliceGroup } = await twoMemberGroup('merge-durable-stale-epoch')
  expect(aliceGroup.epoch).toBeGreaterThanOrEqual(1n)
  await aliceGroup.reserveHandshakeGeneration(() => {})
  const base = serializeGroupState(aliceGroup)
  const volatile = crafted(base, (state) => {
    delete state.handshakeReservation
  })
  const durable = crafted(base, (state) => {
    state.handshakeReservation = {
      epoch: state.groupContext.epoch - 1n,
      generation: 1,
      consumed: false,
    }
  })
  expect(
    deserializeGroupState(mergeReceiveState(durable, volatile.mlsState)).state.handshakeReservation,
  ).toBeUndefined()
})

test('a reservation ahead of its own ratchet is refused', async () => {
  const base = serializeGroupState(await reserved('merge-ahead'))
  const corrupt = crafted(base, (state) => {
    state.handshakeReservation = {
      epoch: state.groupContext.epoch,
      generation: ownHandshakeGeneration(state) + 1,
      consumed: false,
    }
  })
  expectMismatch(corrupt, base.mlsState, 'reservation')
  expectMismatch(base, corrupt.mlsState, 'reservation')
})

test('states of different members are refused', async () => {
  const { aliceGroup, bobGroup } = await twoMemberGroup('merge-members')
  expectMismatch(
    serializeGroupState(aliceGroup),
    serializeGroupState(bobGroup).mlsState,
    'leafIndex',
  )
})

test('states of different epochs are refused', async () => {
  const { aliceGroup, bobGroup, aliceIdentity, tokens } = await twoMemberGroup('merge-epochs')
  const before = serializeGroupState(bobGroup)
  const commit = await inviteAnother(aliceGroup, aliceIdentity)
  for (const token of commit.invite.ledgerEntries) tokens.set(ledgerEntryDigest(token), token)
  await bobGroup.processMessage({ message: commit.commitMessage })
  expectMismatch(before, serializeGroupState(bobGroup).mlsState, 'epoch')
})

test('states of different groups are refused', async () => {
  const alice = await soloGroup('merge-group-a')
  const bob = await soloGroup('merge-group-b')
  expectMismatch(serializeGroupState(alice), serializeGroupState(bob).mlsState, 'groupID')
})

test('forked states of the same epoch are refused', async () => {
  const identity = randomIdentity()
  const { group: alice } = await createGroup({ now: Date.now, identity, groupID: 'merge-fork' })
  const left = await inviteAnother(alice.clone(), identity)
  const right = await inviteAnother(alice.clone(), identity)
  expect(left.newGroup.epoch).toBe(right.newGroup.epoch)
  expect(left.newGroup.state.groupContext.treeHash).not.toEqual(
    right.newGroup.state.groupContext.treeHash,
  )
  expectMismatch(
    serializeGroupState(left.newGroup),
    serializeGroupState(right.newGroup).mlsState,
    'treeHash',
  )
})
