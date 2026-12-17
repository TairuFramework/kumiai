import { createProposal, defaultProposalTypes } from 'ts-mls'
import { describe, expect, expectTypeOf, test } from 'vitest'

import { ControllerHeadUnavailableError } from '../src/embedded-resolver.js'
import { GroupStateMismatchError } from '../src/errors.js'
import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  processWelcome,
} from '../src/group.js'
import { isGenerationExpired } from '../src/group-context.js'
import {
  deserializeGroupState,
  mergeReceiveState,
  type RestoreGroupStateParams,
  restoreGroupState,
  restoreGroupStateForDeletion,
  serializeGroupState,
} from '../src/group-state.js'
import { ledgerEntryDigest } from '../src/ledger.js'
import { fixtureOptions } from './fixtures/capability-tokens.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { identityForGroup, randomIdentity } from './fixtures/device.js'
import { encodeEngine, engineContext, engineState, restoreFromState } from './fixtures/engine.js'

const utf8 = new TextEncoder()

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
  return { aliceGroup: added.newGroup, bobGroup }
}

async function soloGroup(groupID: string) {
  const { group } = await createGroup(
    fixtureOptions({ now: Date.now, identity: await randomIdentity(), groupID }),
  )
  return group
}

describe('group state codec', () => {
  test('restoreGroupState rebuilds a handle with the same group, epoch and roster', async () => {
    const original = await soloGroup('state-restore')
    const restored = await restoreGroupState({
      resolveControllerChain: fixtureResolveControllerChain,
      serialized: serializeGroupState(original),
    })
    expect(restored.groupID).toBe(original.groupID)
    expect(Number(restored.epoch)).toBe(Number(original.epoch))
    expect(restored.memberCount).toBe(original.memberCount)
  })

  test('a deletion restore preserves recorded state and refuses mutation', async () => {
    const original = await soloGroup('state-delete')
    const restored = await restoreGroupStateForDeletion({
      serialized: serializeGroupState(original),
      resolveControllerChain: async () => null,
    })
    expect(restored.groupID).toBe(original.groupID)
    expect(restored.epoch).toBe(original.epoch)
    expect(restored.listMembers()).toEqual(original.listMembers())
    expect(restored.registry).toEqual(original.registry)
    expect(restored.ledgerTokens).toEqual(original.ledgerTokens)
    expect(() => restored.sendAdmission()).toThrow(ControllerHeadUnavailableError)
    expect(() => restored.clone()).toThrow(ControllerHeadUnavailableError)
    await expect(async () =>
      restored.encrypt({ plaintext: utf8.encode('blocked') }),
    ).rejects.toBeInstanceOf(ControllerHeadUnavailableError)
    expect(() => serializeGroupState(restored)).toThrow('Unknown group handle')
  })

  test('a restored handle can encrypt', async () => {
    const group = await soloGroup('state-encrypt')
    const restored = await restoreGroupState({
      resolveControllerChain: fixtureResolveControllerChain,
      serialized: serializeGroupState(group),
    })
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
    const bytes = new Uint8Array([4, 0, 1, 0, 1, 2])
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

    const { newState: volatile } = await createProposal({
      context: engineContext(bobGroup),
      state: engineState(bobGroup),
      proposal: { proposalType: defaultProposalTypes.remove, remove: { removed: 0 } },
    })
    expect(Object.keys(volatile.unappliedProposals)).toHaveLength(1)
    const volatileBytes = encodeEngine({ state: volatile, reservation: null })
    const volatileHandle = await restoreGroupState({
      resolveControllerChain: fixtureResolveControllerChain,
      serialized: { ...durable, mlsState: volatileBytes },
    })
    const merged = mergeReceiveState(durable, volatileBytes)
    expect(merged.credential).toBe(durable.credential)
    expect(merged.ledgerEntries).toBe(durable.ledgerEntries)
    expect(merged.epoch).toBe(durable.epoch)
    const fromMerged = await restoreGroupState({
      resolveControllerChain: fixtureResolveControllerChain,
      serialized: merged,
    })
    const durableHandle = await restoreGroupState({
      resolveControllerChain: fixtureResolveControllerChain,
      serialized: durable,
    })
    expect(fromMerged.pendingProposals()).toEqual(durableHandle.pendingProposals())
    expect(fromMerged.receiveGenerations()).toEqual(volatileHandle.receiveGenerations())
    expect(fromMerged.receiveUnusedGenerations()).toEqual(volatileHandle.receiveUnusedGenerations())
    const replay = await fromMerged.decrypt({ message: frame }).then(
      () => undefined,
      (error: unknown) => error,
    )
    expect(isGenerationExpired(replay)).toBe(true)
    const fromDurable = await restoreGroupState({
      resolveControllerChain: fixtureResolveControllerChain,
      serialized: durable,
    })
    await expect(fromDurable.decrypt({ message: frame })).resolves.toBeDefined()
  })

  test('a leaf-zero proposal keeps its sender through serialize, merge and restore', async () => {
    const group = await soloGroup('state-leaf-zero')
    expect(group.ownLeafIndex).toBe(0)
    const { newState } = await createProposal({
      context: engineContext(group),
      state: engineState(group),
      proposal: { proposalType: defaultProposalTypes.remove, remove: { removed: 0 } },
    })
    const proposed = await restoreFromState({
      state: newState,
      credential: group.credential,
      ledgerEntries: group.ledgerTokens,
    })
    const serialized = serializeGroupState(proposed)
    const merged = mergeReceiveState(serialized, serialized.mlsState)
    const pending = (
      await restoreGroupState({
        resolveControllerChain: fixtureResolveControllerChain,
        serialized: merged,
      })
    ).pendingProposals()
    expect(pending).toHaveLength(1)
    expect(
      pending.every((entry) => entry.sender.kind === 'member' && entry.sender.leafIndex === 0),
    ).toBe(true)

    const restored = await restoreGroupState({
      resolveControllerChain: fixtureResolveControllerChain,
      serialized: merged,
    })
    expect(restored.pendingProposals()[0]?.sender).toEqual({ kind: 'member', leafIndex: 0 })
  })

  test('restore forwards ledger hooks only when given', async () => {
    const serialized = serializeGroupState(await soloGroup('state-hooks'))
    const bare = await restoreGroupState({
      resolveControllerChain: fixtureResolveControllerChain,
      serialized,
    })
    expect(bare.resolveLedgerEntries).toBeUndefined()
    expect(bare.onLedgerEntries).toBeUndefined()
    const resolver = async () => []
    const sink = () => {}
    const hooked = await restoreGroupState({
      resolveControllerChain: fixtureResolveControllerChain,
      serialized,
      resolveLedgerEntries: resolver,
      onLedgerEntries: sink,
    })
    expect(hooked.resolveLedgerEntries).toBe(resolver)
    expect(hooked.onLedgerEntries).toBe(sink)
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

test.each([2 ** 53, 1])('restoreGroupState checks the epoch column: %s', async (epoch) => {
  const serialized = { ...serializeGroupState(await soloGroup('epoch-restore')), epoch }
  await expect(
    restoreGroupState({ resolveControllerChain: fixtureResolveControllerChain, serialized }),
  ).rejects.toThrow(GroupStateMismatchError)
  await expect(
    restoreGroupState({ resolveControllerChain: fixtureResolveControllerChain, serialized }),
  ).rejects.toThrow(expect.objectContaining({ field: 'serializedEpoch' }))
  expect(() => deserializeGroupState(serialized)).toThrow(
    expect.objectContaining({ field: 'serializedEpoch' }),
  )
})
