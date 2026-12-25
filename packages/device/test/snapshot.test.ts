import { commitLedgerEntries, HUB_ENTRY_TYPE, signLedgerEntry } from '@kumiai/mls'
import { createLedgerEntrySlot } from '@kumiai/mls-rpc'
import { createRealGroupFactory } from '@kumiai/mls-rpc-testing'
import { expect, test } from 'vitest'

import { compareSnapshots, snapshotOf } from '../src/snapshot.js'

const createRealGroup = createRealGroupFactory(createLedgerEntrySlot)

test('snapshots copy control values and equal snapshots compare to null', async () => {
  const real = await createRealGroup(1, 'snapshot-copy')
  const handle = real.committer.handle
  const first = snapshotOf(handle)
  const second = snapshotOf(handle)
  expect(compareSnapshots({ before: first, after: second })).toBeNull()
  expect(first.roster).not.toBe(handle.roster)
  expect(first.ledger).not.toBe(handle.ledger)
  expect(first.anchor).not.toBe(handle.anchor)
  first.members.splice(0)
  expect(second.members.length).toBeGreaterThan(0)
  expect(handle.listMembers().length).toBeGreaterThan(0)
})

test('a snapshot carries the recorded hub, apart from the handle', async () => {
  const real = await createRealGroup(0, 'snapshot-hub')
  const group = real.committer.handle
  expect(snapshotOf(group).hub).toBeNull()
  const hub = {
    hubURL: 'https://hub.example',
    hubStoreID: 'store',
    serverDID: 'did:key:zHub',
  }
  const token = await signLedgerEntry({
    identity: real.committer.identity,
    entry: { type: HUB_ENTRY_TYPE, groupID: group.groupID, subject: group.groupID, value: hub },
  })
  const { newGroup } = await commitLedgerEntries({
    group,
    identity: real.committer.identity,
    tokens: [token],
  })
  const snapshot = snapshotOf(newGroup)
  expect(snapshot.hub).toEqual(hub)
  if (snapshot.hub == null) throw new Error('Missing hub')
  snapshot.hub.hubURL = 'https://other.example'
  expect(newGroup.hub).toEqual(hub)
  expect(snapshotOf(newGroup).hub).toEqual(hub)
})

test('comparison reports role changes, simultaneous additions and removals, and replacement leaves', async () => {
  const real = await createRealGroup(2, 'snapshot-members')
  const before = snapshotOf(real.committer.handle)
  const [self, other, removed] = before.members
  if (self == null || other == null || removed == null) throw new Error('Missing fixture members')
  const after = structuredClone(before)
  after.members = [self, { ...other, leafIndex: other.leafIndex + 10 }]
  after.roster = { roles: new Map([...after.roster.roles, [other.id, 'admin']]) }
  const change = compareSnapshots({ before, after })
  expect(change?.added).toEqual([after.members[1]])
  expect(change?.removed).toEqual([other, removed])
  expect(change?.roleChanged).toEqual([
    { member: after.members[1], before: 'member', after: 'admin' },
  ])
  expect(change?.selfRemoved).toBe(false)
  after.members = []
  after.ownDID = null
  expect(compareSnapshots({ before, after })?.selfRemoved).toBe(true)
})

test('a device that returned on another leaf is still a member', async () => {
  const real = await createRealGroup(2, 'snapshot-own-leaf')
  const before = snapshotOf(real.committer.handle)
  const [self, , last] = before.members
  if (self == null || last == null) throw new Error('Missing fixture members')
  const moved = { ...self, leafIndex: last.leafIndex + 1 }
  const after = { ...before, epoch: before.epoch + 1, members: [...before.members.slice(1), moved] }
  expect(compareSnapshots({ before, after })).toMatchObject({
    added: [moved],
    removed: [self],
    selfRemoved: false,
  })
  const replaced = { ...after, ownDID: last.id }
  expect(compareSnapshots({ before, after: replaced })?.selfRemoved).toBe(true)
})

test('an epoch change alone is surfaced', async () => {
  const real = await createRealGroup(0, 'snapshot-epoch')
  const before = snapshotOf(real.committer.handle)
  const change = compareSnapshots({ before, after: { ...before, epoch: before.epoch + 1 } })
  expect(change).toEqual({
    added: [],
    removed: [],
    roleChanged: [],
    ledgerEntries: [],
    selfRemoved: false,
  })
})

test('new ledger entries exclude control entries while still reporting control-only changes', async () => {
  const real = await createRealGroup(1, 'snapshot-ledger')
  const group = real.committer.handle
  const token = await signLedgerEntry({
    identity: real.committer.identity,
    entry: {
      type: 'app.value',
      groupID: group.groupID,
      subject: real.committer.identity.id,
      value: 'value',
    },
  })
  const result = await commitLedgerEntries({
    group,
    identity: real.committer.identity,
    tokens: [token],
  })
  const after = snapshotOf(result.newGroup)
  const before = { ...after, ledger: [] }
  expect(
    compareSnapshots({ before, after })?.ledgerEntries.map((entry) => entry.entry.type),
  ).toEqual(['app.value'])
  const controlOnly = { ...before, ledger: snapshotOf(group).ledger }
  expect(compareSnapshots({ before, after: controlOnly })?.ledgerEntries).toEqual([])
})

test('reports the first role grant and role removal for an existing member', async () => {
  const real = await createRealGroup(1, 'snapshot-first-role')
  const before = snapshotOf(real.committer.handle)
  const member = before.members[1]
  if (member == null) throw new Error('Missing member')
  const roles = new Map(before.roster.roles)
  roles.delete(member.id)
  before.roster = { roles }
  const after = structuredClone(before)
  after.roster = { roles: new Map([...after.roster.roles, [member.id, 'admin']]) }
  expect(compareSnapshots({ before, after })?.roleChanged).toEqual([
    { member, before: undefined, after: 'admin' },
  ])
  expect(compareSnapshots({ before: after, after: before })?.roleChanged).toEqual([
    { member, before: 'admin', after: undefined },
  ])
})
