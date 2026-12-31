import type { MultiKeyIdentity } from '@kokuin/token'
import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import {
  commitLedgerEntries,
  createGroup,
  encodeGroupAnchor,
  type GroupHandle,
  HUB_ENTRY_TYPE,
  ledgerEntryDigest,
  managerEntries,
  revokeWithProof,
  signLedgerEntry,
} from '@kumiai/mls'
import { createLedgerEntrySlot } from '@kumiai/mls-rpc'
import { createRealGroupFactory } from '@kumiai/mls-rpc-testing'
import { createRuntime } from '@sozai/runtime'
import { expect, test } from 'vitest'

import { createDeviceGroupRegistry, type StateChange } from '../src/group-registry.js'
import { compareSnapshots, snapshotManagerEntries, snapshotOf } from '../src/snapshot.js'
import {
  clearControllers,
  createControlledGroup,
  recordedChainOf,
} from './fixtures/controlled-group.js'
import { controllerFixture } from './fixtures/controller-team.js'

const createRealGroup = createRealGroupFactory(createLedgerEntrySlot)

test('snapshots copy control values and equal snapshots compare to null', async () => {
  const real = await createRealGroup(1, 'snapshot-copy')
  const handle = real.committer.handle
  const first = snapshotOf(handle)
  expect(await snapshotManagerEntries({ snapshot: first })).toEqual(new Set())
  const second = snapshotOf(handle)
  expect(compareSnapshots({ before: first, after: second })).toBeNull()
  expect(first.roster).not.toBe(handle.roster)
  expect(first.ledger).not.toBe(handle.ledger)
  expect(first.anchor).not.toBe(handle.anchor)
  first.members.splice(0)
  expect(second.members.length).toBeGreaterThan(0)
  expect(handle.listMembers().length).toBeGreaterThan(0)
})

async function storeChange(group: GroupHandle, identity: MultiKeyIdentity) {
  const { groupID } = group
  const storage = await createMemoryDeviceWorld().open()
  await (await storage.device(storage.base)).groups.insert({
    groupID,
    revision: 0,
    status: 'active',
    membership: 0,
    anchored: false,
    anchor: encodeGroupAnchor(group.anchor),
    hubStoreID: null,
    designatedHubURL: null,
    source: null,
    hubChange: null,
    installedPublishID: null,
    receipts: [],
  })
  let entries: ReadonlySet<string> = new Set()
  let joinedEntries: ReadonlySet<string> = new Set()
  const changes: Array<StateChange> = []
  const device = createDeviceGroupRegistry({
    storage,
    runtime: createRuntime(),
    hooks: {
      joined: async (_tx, { snapshot }) => {
        joinedEntries = await snapshotManagerEntries({ snapshot })
      },
      stateChanged: async (_tx, change) => {
        changes.push(change)
        entries = await snapshotManagerEntries({ snapshot: change.after })
      },
    },
  })
  await device.seed({ groupID, handle: group, cause: 'create' })
  const token = await signLedgerEntry({
    identity,
    entry: { type: 'app.value', groupID, subject: identity.id, value: 'changed' },
  })
  const { newGroup } = await commitLedgerEntries({ group, identity, tokens: [token] })
  const before = await device.snapshot(groupID)
  await device.access(groupID).replace({ next: newGroup, guard: async () => {} })
  const change = changes[0]
  if (change == null) throw new Error('Missing state change')
  return { device, before, change, newGroup, entries, joinedEntries, token }
}

test('a snapshot carries an independent copy of the device registry', async () => {
  const { group, identity, controllerID } = await createControlledGroup('snapshot-registry')
  const { device, before, change, newGroup } = await storeChange(group, identity)
  const { groupID } = group
  const registry = structuredClone(newGroup.registry)
  const copies = [
    snapshotOf(newGroup),
    before,
    await device.snapshot(groupID),
    change.before,
    change.after,
  ]
  for (const copy of copies) {
    expect(copy.registry).toEqual(registry)
    recordedChainOf(copy.registry, controllerID).splice(0)
    clearControllers(copy.registry)
  }
  expect(newGroup.registry).toEqual(registry)
  expect((await device.snapshot(groupID)).registry).toEqual(registry)
  expect(await device.registry.readHandle({ groupID, fn: (live) => live.registry })).toEqual(
    registry,
  )
  await device.registry.dispose()
})

test('a registry change alone reports no state change', async () => {
  const { group } = await createControlledGroup('snapshot-registry-only')
  const before = snapshotOf(group)
  const after = snapshotOf(group)
  clearControllers(after.registry)
  expect(after.registry).not.toEqual(before.registry)
  expect(compareSnapshots({ before, after })).toBeNull()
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

test('snapshot manager entries follow the recorded membership at each entry', async () => {
  const f = await controllerFixture()
  const identity = f.second.member.identity
  const { binding, capabilityTokens } = await f.bindingFor({
    member: f.second.member,
    kind: 'controller',
  })
  const { group: created } = await createGroup({
    identity,
    groupID: 'snapshot-managers',
    now: Date.now,
    controller: binding,
    capabilityTokens,
    controllerLog: f.log,
  })
  const first = await signLedgerEntry({
    identity,
    entry: { type: 'app.value', groupID: created.groupID, subject: identity.id, value: 'first' },
  })
  const { newGroup: group } = await commitLedgerEntries({
    group: created,
    identity,
    tokens: [first],
  })
  const { device, newGroup, entries, joinedEntries, token } = await storeChange(group, identity)
  await device.registry.dispose()
  expect(joinedEntries).toEqual(await managerEntries(group))
  expect(joinedEntries).toContain(ledgerEntryDigest(first))
  expect(entries).toContain(ledgerEntryDigest(token))
  const ordinary = await f.addMember()
  const note = (signer: MultiKeyIdentity, value: string) =>
    signLedgerEntry({
      identity: signer,
      entry: { type: 'app.value', groupID: group.groupID, subject: signer.id, value },
    })
  const before = await note(f.first.member.identity, 'before')
  const other = await note(ordinary.identity, 'ordinary')
  await newGroup.applyLedgerEntries([before, other])
  const removal = await revokeWithProof({ group: newGroup, identity, ...(await f.removeManager()) })
  if (removal.status !== 'built') throw new Error(removal.status)
  const current = removal.result.newGroup
  const after = await note(f.first.member.identity, 'after')
  await current.applyLedgerEntries([after])
  const snapshot = structuredClone(snapshotOf(current))
  const ids = await snapshotManagerEntries({ snapshot, crypto: current.crypto })
  expect(ids).toEqual(await managerEntries(current))
  expect(ids).toContain(ledgerEntryDigest(before))
  for (const entry of [after, other]) {
    expect(snapshot.ledger.map(({ entryID }) => entryID)).toContain(ledgerEntryDigest(entry))
    expect(ids).not.toContain(ledgerEntryDigest(entry))
  }
})
