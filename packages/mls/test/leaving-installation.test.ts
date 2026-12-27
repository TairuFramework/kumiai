import { defaultProposalTypes } from 'ts-mls'
import { expect, test, vi } from 'vitest'

import { restoreGroupState, serializeGroupState } from '../src/group-state.js'
import { removeLeavingLeaves, requestLeave } from '../src/leaving.js'
import { ledgerEntryDigest } from '../src/ledger.js'
import {
  constructFromEngine,
  engineContext,
  engineState,
  restoreFromState,
} from './fixtures/engine.js'
import { inviteLeaver, leaveToken, leaveWorld } from './fixtures/leaving.js'
import { agent, publish } from './fixtures/lifecycle-ledger.js'
import { rawCommit } from './fixtures/lifecycle-pipeline.js'

test('commit, Welcome, restore, bootstrap and incremental folds agree', async () => {
  const f = await leaveWorld()
  const wish = await requestLeave({ group: f.group, identity: f.identity })
  if (wish == null) throw new Error('Missing wish')
  publish(f.tokens, wish.newGroup.ledgerTokens)
  for (const receiver of f.receivers) await receiver.processMessage({ message: wish.commitMessage })
  const late = await inviteLeaver({
    group: wish.newGroup,
    identity: f.identity,
    recipient: await agent(71),
  })
  expect(late.joined.registry.leaves).toEqual(wish.newGroup.registry.leaves)
  const serialised = serializeGroupState(late.newGroup)
  const restored = await restoreGroupState({ serialized: serialised })
  expect(restored.registry.leaves).toEqual(wish.newGroup.registry.leaves)
  const partial = await restoreFromState({
    state: engineState(late.newGroup),
    credential: late.newGroup.credential,
  })
  expect(await partial.isLedgerComplete()).toBe(false)
  await partial.bootstrapLedger({ tokens: late.newGroup.ledgerTokens })
  expect(partial.registry.leaves).toEqual(restored.registry.leaves)
  const incremental = await restoreFromState({
    state: engineState(late.newGroup),
    credential: late.newGroup.credential,
  })
  for (const token of late.newGroup.ledgerTokens) await incremental.applyLedgerEntries([token])
  expect(incremental.registry.leaves).toEqual(restored.registry.leaves)
  expect(await incremental.isLedgerComplete()).toBe(true)
})

test('clone detaches open and closed leave records', async () => {
  const f = await leaveWorld()
  const wish = await requestLeave({ group: f.group, identity: f.identity })
  if (wish == null) throw new Error('Missing wish')
  const clone = wish.newGroup.clone()
  const record = clone.registry.leaves.values().next().value
  if (record == null) throw new Error('Missing cloned record')
  expect(() => {
    record.closed = true
  }).toThrow(TypeError)
  expect(wish.newGroup.registry.leaves.values().next().value?.closed).toBe(false)
  publish(f.tokens, wish.newGroup.ledgerTokens)
  const remover = f.receivers[0]
  if (remover == null) throw new Error('Missing remover')
  await remover.processMessage({ message: wish.commitMessage })
  const removed = await removeLeavingLeaves({ group: remover, identity: f.bob })
  if (removed.result == null) throw new Error('Missing removal')
  const closedSource = removed.result.newGroup
  const closedClone = closedSource.clone()
  const closedRecord = closedClone.registry.leaves.values().next().value
  if (closedRecord == null) throw new Error('Missing closed record')
  expect(() => {
    closedRecord.closed = false
  }).toThrow(TypeError)
  expect(closedSource.registry.leaves.values().next().value?.closed).toBe(true)
})

test('legacy stored groups have no leavers', async () => {
  const f = await leaveWorld()
  const restored = await restoreGroupState({ serialized: serializeGroupState(f.group) })
  expect(restored.registry.leaves.size).toBe(0)
})

test('bootstrap persistence failure restores leave state and missing history', async () => {
  const f = await leaveWorld()
  const wish = await requestLeave({ group: f.group, identity: f.identity })
  if (wish == null) throw new Error('Missing wish')
  const partial = await restoreFromState({
    state: engineState(wish.newGroup),
    credential: wish.newGroup.credential,
  })
  const before = serializeGroupState(partial)
  const persist = vi.fn(async () => {
    throw new Error('Persistence failed')
  })
  await expect(
    partial.bootstrapLedger({ tokens: wish.newGroup.ledgerTokens, persist }),
  ).rejects.toThrow('Persistence failed')
  expect(serializeGroupState(partial)).toEqual(before)
  expect(partial.registry.leaves.size).toBe(0)
  expect(await partial.isLedgerComplete()).toBe(false)
  await partial.bootstrapLedger({ tokens: wish.newGroup.ledgerTokens })
  expect(partial.registry.leaves).toEqual(wish.newGroup.registry.leaves)
})

test('a late joiner checks historical closures and a fresh membership has an independent wish', async () => {
  const f = await leaveWorld()
  const wish = await requestLeave({ group: f.group, identity: f.identity })
  if (wish == null) throw new Error('Missing wish')
  publish(f.tokens, wish.newGroup.ledgerTokens)
  const remover = f.receivers[0]
  if (remover == null) throw new Error('Missing remover')
  await remover.processMessage({ message: wish.commitMessage })
  const removed = await removeLeavingLeaves({ group: remover, identity: f.bob })
  if (removed.result == null) throw new Error('Missing removal')
  const rejoined = await inviteLeaver({
    group: removed.result.newGroup,
    identity: f.bob,
    recipient: f.identity,
  })
  const oldID = [...wish.newGroup.registry.leaves.keys()][0]
  expect(rejoined.joined.registry.leaves.get(oldID as string)?.closed).toBe(true)
  expect(rejoined.invite.ledgerEntries).toEqual(rejoined.newGroup.ledgerTokens)
  const nextWish = await requestLeave({ group: rejoined.joined, identity: f.identity })
  if (nextWish == null) throw new Error('Missing fresh wish')
  expect(nextWish.newGroup.registry.leaves.size).toBe(2)
  expect(ledgerEntryDigest(nextWish.newGroup.ledgerTokens.at(-1) as string)).not.toBe(oldID)
})

test('authenticated historical closure alone cannot prove an old MLS transition', async () => {
  const f = await leaveWorld()
  const bob = f.receivers[0]
  if (bob == null) throw new Error('Missing member')
  const wish = await requestLeave({ group: bob, identity: f.bob })
  if (wish == null) throw new Error('Missing wish')
  publish(f.tokens, wish.newGroup.ledgerTokens)
  await f.group.processMessage({ message: wish.commitMessage })
  const leave = [...f.group.registry.leaves.keys()][0]
  const closed = await leaveToken({
    group: f.group,
    identity: f.identity,
    subject: f.bob.id,
    value: { op: 'left', leave },
  })
  const raw = await rawCommit({ group: f.group, tokens: [closed] })
  const historical = await constructFromEngine({
    state: raw.newState,
    context: engineContext(f.group),
    credential: f.group.credential,
  })
  await historical.applyLedgerEntries([...f.group.ledgerTokens, closed])
  const late = await inviteLeaver({
    group: historical,
    identity: f.identity,
    recipient: await agent(72),
  })
  expect(late.joined.findMemberLeafIndex(f.bob.id)).toBeDefined()
  expect(late.joined.registry.leaves.get(leave as string)?.closed).toBe(true)
  expect(late.joined.sendAdmission()).toMatchObject({ admissible: true })
})

test('missing history cannot be treated as an empty list of leavers', async () => {
  const f = await leaveWorld()
  const wish = await requestLeave({ group: f.group, identity: f.identity })
  if (wish == null) throw new Error('Missing wish')
  const partial = await restoreFromState({
    state: engineState(wish.newGroup),
    credential: wish.newGroup.credential,
  })
  await expect(removeLeavingLeaves({ group: partial, identity: f.identity })).rejects.toThrow(
    'ledger head',
  )
  await expect(requestLeave({ group: partial, identity: f.identity })).rejects.toThrow(
    'ledger head',
  )
})

test('an Add closes a historical open wish even without a paired Remove', async () => {
  const f = await leaveWorld()
  const bob = f.receivers[0]
  if (bob == null) throw new Error('Missing member')
  const wish = await requestLeave({ group: bob, identity: f.bob })
  if (wish == null) throw new Error('Missing wish')
  publish(f.tokens, wish.newGroup.ledgerTokens)
  await f.group.processMessage({ message: wish.commitMessage })
  const removed = f.group.findMemberLeafIndex(f.bob.id)
  if (removed == null) throw new Error('Missing target')
  const raw = await rawCommit({
    group: f.group,
    proposals: [{ proposalType: defaultProposalTypes.remove, remove: { removed } }],
  })
  const historical = await constructFromEngine({
    state: raw.newState,
    context: engineContext(f.group),
    credential: f.group.credential,
  })
  await historical.applyLedgerEntries(f.group.ledgerTokens)
  const added = await inviteLeaver({ group: historical, identity: f.identity, recipient: f.bob })
  expect([...added.joined.registry.leaves.values()]).toEqual([{ did: f.bob.id, closed: true }])
  expect(added.invite.ledgerEntries).toEqual(added.newGroup.ledgerTokens)
})
