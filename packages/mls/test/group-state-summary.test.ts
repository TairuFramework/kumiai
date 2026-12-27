import { expect, test, vi } from 'vitest'

import * as codec from '../src/engine/codec.js'
import { GroupStateMismatchError } from '../src/errors.js'
import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  processWelcome,
} from '../src/group.js'
import {
  type GroupStateSummary,
  readGroupStateSummary,
  serializeGroupState,
} from '../src/group-state.js'
import { ledgerEntryDigest } from '../src/ledger.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { identityForGroup, randomIdentity } from './fixtures/device.js'
import { encodeEngine, engineCheckpoint, engineState } from './fixtures/engine.js'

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
  const { group: created } = await createGroup({
    resolveControllerChain: fixtureResolveControllerChain,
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
  const bundle = await createKeyPackageBundle({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity: bob,
  })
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

test('the summary matches the handle it was serialized from', async () => {
  const { bobGroup: bob } = await twoMemberGroup('summary-match')
  const summary = readGroupStateSummary(serializeGroupState(bob))
  expect(summary.epoch).toBe(bob.epoch)
  expect(summary.treeHash).toEqual(bob.treeHash)
  expect(summary.groupID).toEqual(engineState(bob).groupContext.groupId)
})

test('undecodable state is refused', async () => {
  const { bobGroup: bob } = await twoMemberGroup('summary-undecodable')
  const serialized = serializeGroupState(bob)
  expect(() => readGroupStateSummary({ ...serialized, mlsState: new Uint8Array([4, 9]) })).toThrow(
    'Could not decode ClientState',
  )
})

test('an epoch column that disagrees with the state is refused', async () => {
  const { bobGroup: bob } = await twoMemberGroup('summary-epoch')
  const serialized = serializeGroupState(bob)
  expect(() => readGroupStateSummary({ ...serialized, epoch: serialized.epoch + 1 })).toThrow(
    new GroupStateMismatchError('serializedEpoch'),
  )
  expect(() => readGroupStateSummary({ ...serialized, epoch: serialized.epoch + 1 })).toThrow(
    expect.objectContaining({ field: 'serializedEpoch' }),
  )
})

test.each([Number.NaN, 1.5, Number.MAX_SAFE_INTEGER + 2])(
  'a non-safe-integer epoch column is refused: %s',
  async (epoch) => {
    const { bobGroup: bob } = await twoMemberGroup('summary-invalid-epoch')
    const serialized = { ...serializeGroupState(bob), epoch }
    expect(() => readGroupStateSummary(serialized)).toThrow(
      new GroupStateMismatchError('serializedEpoch'),
    )
    expect(() => readGroupStateSummary(serialized)).toThrow(
      expect.objectContaining({ field: 'serializedEpoch' }),
    )
  },
)

test('an unsafe epoch is refused even when it matches the encoded epoch', async () => {
  const { bobGroup: bob } = await twoMemberGroup('summary-unsafe-epoch')
  const epoch = Number.MAX_SAFE_INTEGER + 2
  const serialized = {
    ...serializeGroupState(bob),
    epoch,
    mlsState: encodeEngine({
      ...engineCheckpoint(bob),
      state: {
        ...engineState(bob),
        groupContext: { ...engineState(bob).groupContext, epoch: BigInt(epoch) },
      },
    }),
  }
  expect(() => readGroupStateSummary(serialized)).toThrow(
    new GroupStateMismatchError('serializedEpoch'),
  )
  expect(() => readGroupStateSummary(serialized)).toThrow(
    expect.objectContaining({ field: 'serializedEpoch' }),
  )
})

test('summary bytes are copies', async () => {
  const { bobGroup: bob } = await twoMemberGroup('summary-copies')
  const serialized = serializeGroupState(bob)
  const bytes = serialized.mlsState.slice()
  const groupID = engineState(bob).groupContext.groupId.slice()
  const treeHash = bob.treeHash.slice()

  const decoder = vi.spyOn(codec, 'decodeEnvelope').mockReturnValueOnce(engineCheckpoint(bob))
  let summary: GroupStateSummary
  try {
    summary = readGroupStateSummary(serialized)
  } finally {
    decoder.mockRestore()
  }
  expect(summary.groupID).not.toBe(engineState(bob).groupContext.groupId)
  expect(summary.treeHash).not.toBe(engineState(bob).groupContext.treeHash)
  summary.groupID.fill(0)
  summary.treeHash.fill(0)
  expect(engineState(bob).groupContext.groupId).toEqual(groupID)
  expect(bob.treeHash).toEqual(treeHash)
  expect(serialized.mlsState).toEqual(bytes)
  expect(readGroupStateSummary(serialized)).toEqual({
    groupID,
    treeHash,
    epoch: bob.epoch,
    recoveryReceipts: [],
  })
})
