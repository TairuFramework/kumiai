import { randomIdentity } from '@kokuin/token'
import { createProposal, defaultProposalTypes } from 'ts-mls'
import { describe, expect, expectTypeOf, test } from 'vitest'

import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  processWelcome,
  restoreGroup,
} from '../src/group.js'
import {
  deserializeGroupState,
  mergeReceiveState,
  type RestoreGroupStateParams,
  restoreGroupState,
  serializeGroupState,
} from '../src/group-state.js'
import { ledgerEntryDigest } from '../src/ledger.js'

const utf8 = new TextEncoder()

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
  return { aliceGroup: added.newGroup, bobGroup }
}

async function soloGroup(groupID: string) {
  const { group } = await createGroup({ now: Date.now, identity: randomIdentity(), groupID })
  return group
}

describe('group state codec', () => {
  test('restoreGroupState rebuilds a handle with the same group, epoch and roster', async () => {
    const original = await soloGroup('state-restore')
    const restored = await restoreGroupState({ serialized: serializeGroupState(original) })
    expect(restored.groupID).toBe(original.groupID)
    expect(Number(restored.epoch)).toBe(Number(original.epoch))
    expect(restored.memberCount).toBe(original.memberCount)
  })

  test('a restored handle can encrypt', async () => {
    const group = await soloGroup('state-encrypt')
    const restored = await restoreGroupState({ serialized: serializeGroupState(group) })
    const message = await restored.encrypt({ plaintext: utf8.encode('hello broadcast') })
    expect(message).toBeInstanceOf(Uint8Array)
  })

  test('serialize round-trips credential and ledger tokens', async () => {
    const { aliceGroup } = await twoMemberGroup('state-round-trip')
    expect(aliceGroup.ledgerTokens.length).toBeGreaterThan(0)
    const parts = deserializeGroupState(serializeGroupState(aliceGroup))
    expect(parts.credential).toEqual(aliceGroup.credential)
    expect(parts.ledgerEntries).toEqual(aliceGroup.ledgerTokens)
  })

  test('an empty ledger column restores an empty ledger', async () => {
    const serialized = { ...serializeGroupState(await soloGroup('state-empty')), ledgerEntries: '' }
    expect(deserializeGroupState(serialized).ledgerEntries).toEqual([])
  })

  test.each(['{"a":1}', '[1]', '"x"'])('a ledger column %s is refused', async (column) => {
    const serialized = {
      ...serializeGroupState(await soloGroup('state-bad-ledger')),
      ledgerEntries: column,
    }
    expect(() => deserializeGroupState(serialized)).toThrow(
      'Could not decode persisted control-ledger tokens',
    )
  })

  test('undecodable state bytes are refused', async () => {
    const valid = serializeGroupState(await soloGroup('state-bad-bytes'))
    const bytes = new Uint8Array([1, 2, 3])
    expect(() => deserializeGroupState({ ...valid, mlsState: bytes })).toThrow(/ClientState/)
    expect(() => mergeReceiveState(valid, bytes)).toThrow(/ClientState/)
    expect(() => mergeReceiveState({ ...valid, mlsState: bytes }, valid.mlsState)).toThrow(
      /ClientState/,
    )
  })

  test('merge takes the volatile secret tree and keeps the durable credential and ledger', async () => {
    const { aliceGroup, bobGroup } = await twoMemberGroup('state-merge')
    const frame = await aliceGroup.encrypt({ plaintext: utf8.encode('once') })
    const durable = serializeGroupState(bobGroup)
    await bobGroup.decrypt({ message: frame })

    const merged = mergeReceiveState(durable, serializeGroupState(bobGroup).mlsState)
    expect(merged.credential).toBe(durable.credential)
    expect(merged.ledgerEntries).toBe(durable.ledgerEntries)
    expect(merged.epoch).toBe(durable.epoch)

    const fromMerged = await restoreGroupState({ serialized: merged })
    await expect(fromMerged.decrypt({ message: frame })).rejects.toThrow()
    const fromDurable = await restoreGroupState({ serialized: durable })
    await expect(fromDurable.decrypt({ message: frame })).resolves.toBeDefined()
  })

  test('a leaf-zero proposal keeps its sender through serialize, merge and restore', async () => {
    const group = await soloGroup('state-leaf-zero')
    expect(group.state.privatePath.leafIndex).toBe(0)
    const { newState } = await createProposal({
      context: group.context,
      state: group.state,
      proposal: { proposalType: defaultProposalTypes.remove, remove: { removed: 0 } },
    })
    const proposed = await restoreGroup({
      state: newState,
      credential: group.credential,
      ledgerEntries: group.ledgerTokens,
    })
    const serialized = serializeGroupState(proposed)
    const merged = mergeReceiveState(serialized, serialized.mlsState)
    const pending = Object.values(deserializeGroupState(merged).state.unappliedProposals)
    expect(pending).toHaveLength(1)
    expect(pending.every((entry) => entry.senderLeafIndex === 0)).toBe(true)

    const restored = await restoreGroupState({ serialized: merged })
    expect(Object.values(restored.state.unappliedProposals)[0]?.senderLeafIndex).toBe(0)
  })

  test('restore forwards ledger hooks only when given', async () => {
    const serialized = serializeGroupState(await soloGroup('state-hooks'))
    const bare = await restoreGroupState({ serialized })
    expect(() => bare.clone()).not.toThrow()
    const hooked = await restoreGroupState({
      serialized,
      resolveLedgerEntries: async () => [],
      onLedgerEntries: () => {},
    })
    expect(() => hooked.clone()).not.toThrow()
    expectTypeOf<{
      serialized: typeof serialized
      onLedgerEntries: () => void
    }>().toExtend<RestoreGroupStateParams>()
    expectTypeOf<{
      serialized: typeof serialized
      resolveLedgerEntries: () => Promise<Array<string>>
    }>().toExtend<RestoreGroupStateParams>()
  })
})
