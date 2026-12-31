import { createCrashingStorage, createMemoryDeviceWorld } from '@kumiai/device-testing'
import {
  commitInvite,
  commitLedgerEntries,
  createInvite,
  createKeyPackageBundle,
  encodeGroupAnchor,
  HUB_ENTRY_TYPE,
  ROLE_ENTRY_TYPE,
  removeMember,
  restoreGroupState,
  serializeGroupState,
  signLedgerEntry,
} from '@kumiai/mls'
import { createLedgerEntrySlot } from '@kumiai/mls-rpc'
import {
  createRealGroupFactory,
  type MemoryScope,
  randomDeviceIdentity,
} from '@kumiai/mls-rpc-testing'
import { createRuntime } from '@sozai/runtime'
import { expect, test } from 'vitest'

import { createDeviceGroupRegistry, type SavedHubChange } from '../src/group-registry.js'
import type { GroupRecord } from '../src/records.js'
import type { DeviceStorage } from '../src/storage.js'

const hubURL = 'https://hub.example/'
const next = { hubURL: 'https://next.example/', hubStoreID: 'next', serverDID: 'did:key:next' }

async function fixture(members = 0) {
  const real = await createRealGroupFactory(createLedgerEntrySlot)(members, 'hub-move')
  const { identity, handle } = real.committer
  const { groupID } = handle
  const sign = (type: string, subject: string, value: unknown) =>
    signLedgerEntry({ identity, entry: { type, groupID, subject, value } })
  const other = await sign('app.value', identity.id, 'other')
  const moved = await sign(HUB_ENTRY_TYPE, groupID, next)
  const built = await commitLedgerEntries({ group: handle, identity, tokens: [other, moved] })
  const partial = (held: Array<string>) =>
    restoreGroupState({
      serialized: {
        ...serializeGroupState(built.newGroup),
        ledgerEntries: JSON.stringify([...handle.ledgerTokens, ...held]),
      },
    })
  const world = createMemoryDeviceWorld()
  const storage = await world.open()
  const record: GroupRecord = {
    groupID,
    revision: 0,
    status: 'active',
    membership: 0,
    anchored: false,
    anchor: encodeGroupAnchor(handle.anchor),
    hubStoreID: null,
    designatedHubURL: hubURL,
    source: { hubURL, hubStoreID: 'store', logSource: 'hub:store' },
    hubChange: null,
    installedPublishID: null,
    receipts: [],
  }
  await (await storage.device(storage.base)).groups.insert(record)
  const changes: Array<SavedHubChange> = []
  const seen: Array<unknown> = []
  const faults = { refuse: false }
  const open = (from: DeviceStorage<MemoryScope> = storage) => {
    const registry = createDeviceGroupRegistry({
      storage: from,
      runtime: createRuntime(),
      hooks: {
        stateChanged: async (tx, { after }) => {
          seen.push((await (await from.device(tx)).groups.get(after.groupID))?.hubChange)
          if (faults.refuse) throw new Error('hook refused')
        },
      },
    })
    registry.events.on('hubChanged', (change) => {
      changes.push(change)
    })
    return registry
  }
  const read = async () =>
    (await (await storage.device(storage.base)).groups.get(groupID))?.hubChange
  return {
    real,
    identity,
    handle,
    groupID,
    storage,
    world,
    built,
    other,
    moved,
    partial,
    changes,
    seen,
    faults,
    open,
    read,
  }
}

for (const cause of ['ownCommit', 'recovery'] as const) {
  test(`${cause} saves the move with the state and before the app hook`, async () => {
    const f = await fixture()
    const device = f.open()
    await device.seed({ groupID: f.groupID, handle: f.handle, cause: 'create' })
    const install = () =>
      cause === 'recovery'
        ? device.access(f.groupID).replace({ next: f.built.newGroup, guard: async () => {} })
        : device.adoptOwn({ groupID: f.groupID, handle: f.built.newGroup, publishID: 'own' })
    f.faults.refuse = true
    await expect(install()).rejects.toThrow('hook refused')
    expect(await f.read()).toBeNull()
    expect(f.changes).toEqual([])
    f.faults.refuse = false
    await install()
    const hubChange = { ...next, readOwed: cause === 'recovery' }
    expect(await f.read()).toEqual(hubChange)
    expect(f.seen.at(-1)).toEqual(hubChange)
    expect(f.changes).toEqual([{ groupID: f.groupID, hubChange, revision: expect.any(Number) }])
    await device.registry.dispose()
  })
}

for (const restart of [false, true]) {
  test(`an incomplete recovery saves nothing until its ledger is complete, restart ${restart}`, async () => {
    const f = await fixture()
    let device = f.open()
    await device.seed({ groupID: f.groupID, handle: f.handle, cause: 'create' })
    const partial = await f.partial([f.moved])
    expect(partial.hub).toEqual(next)
    expect(await partial.isLedgerComplete()).toBe(false)
    await device.access(f.groupID).replace({ next: partial, guard: async () => {} })
    expect(await f.read()).toBeNull()
    if (restart) {
      await device.registry.dispose()
      device = f.open()
    }
    const tokens = await f.built.newGroup.getLedger()
    await device.access(f.groupID).mutate(async (working, persist) => {
      await working.bootstrapLedger({ tokens, persist })
    })
    expect(await f.read()).toEqual({ ...next, readOwed: true })
    await device.registry.dispose()
  })
}

test('a crash after a bootstrap leaves the move saved with the state', async () => {
  const f = await fixture()
  const crash = createCrashingStorage(f.storage)
  const device = f.open(crash.storage)
  await device.seed({ groupID: f.groupID, handle: await f.partial([f.moved]), cause: 'join' })
  expect(await f.read()).toBeNull()
  const tokens = await f.built.newGroup.getLedger()
  crash.crashAfter(1)
  await expect(
    device.access(f.groupID).mutate(async (working, persist) => {
      await working.bootstrapLedger({ tokens, persist })
    }),
  ).rejects.toThrow('crash')
  expect(await f.read()).toEqual({ ...next, readOwed: true })
  const restored = f.open()
  expect((await restored.snapshot(f.groupID)).hub).toEqual(next)
  await restored.registry.dispose()
})

for (const cause of ['join', 'rejoin'] as const) {
  test(`${cause} compares the entry with the hub of the invite`, async () => {
    const f = await fixture()
    const device = f.open()
    if (cause === 'rejoin')
      await device.seed({ groupID: f.groupID, handle: f.handle, cause: 'create' })
    await device.seed({ groupID: f.groupID, handle: f.built.newGroup, cause })
    expect(await f.read()).toEqual({ ...next, readOwed: false })
    await device.registry.dispose()
  })
}

test('a commit that removes this device and moves the group saves no move', async () => {
  const f = await fixture(1)
  const member = f.real.members[0]
  const leafIndex = f.handle.findMemberLeafIndex(member?.identity.id ?? '')
  if (member == null || leafIndex == null) throw new Error('Missing member')
  const device = f.open()
  await device.seed({ groupID: f.groupID, handle: member.handle, cause: 'join' })
  const built = await removeMember({
    group: f.handle,
    identity: f.identity,
    leafIndex,
    ledgerEntries: [f.moved],
  })
  await device
    .access(f.groupID, { resolveLedgerEntries: async () => [f.moved] })
    .mutate(async (working, persist) => {
      await working.processMessage({
        message: built.commitMessage,
        resolveCarriedTokens: async () => built.carriedTokens,
        persist,
      })
    })
  const record = await (await f.storage.device(f.storage.base)).groups.get(f.groupID)
  expect(record).toMatchObject({ status: 'removed', hubChange: null })
  expect(f.changes).toEqual([])
  await device.registry.dispose()
})

test('a bootstrap follows an entry whose signer was demoted afterwards', async () => {
  const f = await fixture()
  const member = await randomDeviceIdentity()
  const { invite } = await createInvite({
    group: f.handle,
    identity: f.identity,
    recipientDID: member.id,
    permission: 'admin',
  })
  const { publicPackage } = await createKeyPackageBundle({ identity: member, now: Date.now })
  const added = await commitInvite({
    group: f.handle,
    identity: f.identity,
    invite,
    keyPackage: publicPackage,
    now: Date.now,
  })
  const moved = await signLedgerEntry({
    identity: member,
    entry: { type: HUB_ENTRY_TYPE, groupID: f.groupID, subject: f.groupID, value: next },
  })
  const demotion = await signLedgerEntry({
    identity: f.identity,
    entry: { type: ROLE_ENTRY_TYPE, groupID: f.groupID, subject: member.id, value: 'member' },
  })
  let group = added.newGroup
  for (const token of [moved, demotion])
    group = (await commitLedgerEntries({ group, identity: f.identity, tokens: [token] })).newGroup
  const partial = await restoreGroupState({
    serialized: {
      ...serializeGroupState(group),
      ledgerEntries: JSON.stringify(added.newGroup.ledgerTokens),
      capabilityTokenHistory: '[]',
    },
  })
  const device = f.open()
  await device.seed({ groupID: f.groupID, handle: partial, cause: 'join' })
  expect(await f.read()).toBeNull()
  const tokens = await group.getLedger()
  await device.access(f.groupID).mutate(async (working, persist) => {
    await working.bootstrapLedger({ tokens, persist })
  })
  expect((await device.snapshot(f.groupID)).roster.roles.get(member.id)).not.toBe('admin')
  expect(await f.read()).toEqual({ ...next, readOwed: true })
  await device.registry.dispose()
})
