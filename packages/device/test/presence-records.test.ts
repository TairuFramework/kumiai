import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import { expect, test, vi } from 'vitest'

import { createPresenceRecords } from '../src/presence-records.js'

async function setup() {
  const storage = await createMemoryDeviceWorld().open()
  const groups = (await storage.device(storage.base)).groups
  await groups.insert({
    groupID: 'group',
    revision: 0,
    status: 'active',
    membership: 1,
    anchored: false,
    anchor: new Uint8Array(),
    hubStoreID: null,
    designatedHubURL: null,
    source: null,
    hubChange: null,
    installedPublishID: null,
    receipts: [],
  })
  let members = ['did:example:own', 'did:example:other']
  const emit = vi.fn()
  const membership = vi.fn(async () => members)
  const records = createPresenceRecords({
    storage,
    did: 'did:example:own',
    members: membership,
    emit,
    run: async (fn) => fn(),
  })
  const value = {
    groupID: 'group',
    memberDID: 'did:example:other',
    clock: 'clock',
    profile: { label: 'other', availability: 'mobile' as const, capabilities: [] },
  }
  return {
    storage,
    records,
    value,
    emit,
    membership,
    remove: () => {
      members = ['did:example:own']
    },
  }
}

test('known clocks, own rows and removed members never appear in the list', async () => {
  const f = await setup()
  expect(await f.records.store(f.value)).toBe('stored')
  expect(await f.records.store(f.value)).toBe('known')
  expect(f.emit).toHaveBeenCalledTimes(1)
  await f.records.markAnnounced({ ...f.value, clock: 'own' })
  expect(await f.records.announcedClock('group')).toBe('own')
  expect(await f.records.list('group')).toHaveLength(1)
  f.remove()
  expect(await f.records.list('group')).toEqual([])
  await f.records.prune('group')
  expect(f.emit).toHaveBeenLastCalledWith({
    groupID: 'group',
    memberDID: f.value.memberDID,
    profile: null,
  })
  expect(await f.records.store(f.value)).toBe('refused')
})

test('removal while a write commits deletes the row before returning', async () => {
  const f = await setup()
  const device = f.storage.device
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  f.storage.device = async (tx) => {
    const store = await device(tx)
    return {
      ...store,
      presence: {
        ...store.presence,
        putAnnouncement: async (value) => {
          const result = await store.presence.putAnnouncement(value)
          entered.resolve()
          await release.promise
          return result
        },
      },
    }
  }
  const storing = f.records.store(f.value)
  await entered.promise
  f.remove()
  release.resolve()
  expect(await storing).toBe('refused')
  expect(await (await device(f.storage.base)).presence.listAnnouncements('group')).toEqual([])
})

test('load-time pruning repairs durable rows left after a removal', async () => {
  const f = await setup()
  await f.records.store(f.value)
  f.remove()
  const repaired = createPresenceRecords({
    storage: f.storage,
    did: 'did:example:own',
    members: f.membership,
    emit: f.emit,
    run: async (fn) => fn(),
  })
  expect(await repaired.list('group')).toEqual([])
  await repaired.prune('group')
  expect(
    await (await f.storage.device(f.storage.base)).presence.listAnnouncements('group'),
  ).toEqual([])
})

test('own announcements are refused and a returning member can announce again', async () => {
  const f = await setup()
  expect(await f.records.store({ ...f.value, memberDID: 'did:example:own' })).toBe('refused')
  await f.records.store(f.value)
  f.remove()
  await f.records.prune('group')
  f.membership.mockResolvedValue(['did:example:own', f.value.memberDID])
  expect(await f.records.store(f.value)).toBe('stored')
})

test('pruning waits for a row write and never holds the installing transaction', async () => {
  const f = await setup()
  const device = f.storage.device
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let locked = false
  f.storage.device = async (tx) => {
    const store = await device(tx)
    return {
      ...store,
      presence: {
        ...store.presence,
        putAnnouncement: async (value) => {
          expect(locked).toBe(false)
          locked = true
          entered.resolve()
          await release.promise
          const result = await store.presence.putAnnouncement(value)
          locked = false
          return result
        },
        deleteAnnouncement: async (value) => {
          expect(locked).toBe(false)
          await store.presence.deleteAnnouncement(value)
        },
      },
    }
  }
  const writing = f.records.store(f.value)
  await entered.promise
  f.remove()
  const pruning = f.records.prune('group')
  release.resolve()
  expect(await writing).toBe('refused')
  await pruning
  expect(await f.records.list('group')).toEqual([])
})

test('a storage failure is thrown and does not poison later announcements', async () => {
  const f = await setup()
  const device = f.storage.device
  let fail = true
  f.storage.device = async (tx) => {
    const store = await device(tx)
    return {
      ...store,
      presence: {
        ...store.presence,
        putAnnouncement: async (value) => {
          if (fail) {
            fail = false
            throw new Error('Unavailable')
          }
          return store.presence.putAnnouncement(value)
        },
      },
    }
  }
  await expect(f.records.store(f.value)).rejects.toThrow('Unavailable')
  expect(await f.records.store(f.value)).toBe('stored')
})

test('an old in-flight own marker cannot carry across a rejoin', async () => {
  const f = await setup()
  const device = f.storage.device
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  f.storage.device = async (tx) => {
    const store = await device(tx)
    return {
      ...store,
      presence: {
        ...store.presence,
        putAnnouncement: async (value) => {
          const stored = await store.presence.putAnnouncement(value)
          entered.resolve()
          await release.promise
          return stored
        },
      },
    }
  }
  const marking = f.records.markAnnounced(f.value)
  await entered.promise
  await f.storage.withTransaction(f.storage.base, async (tx) => {
    const groups = (await device(tx)).groups
    const record = await groups.get('group')
    if (record == null) throw new Error('Missing group')
    expect(await groups.replace({ ...record, membership: record.membership + 1 })).toBe(true)
  })
  release.resolve()
  await marking
  expect(await f.records.announcedClock('group')).toBeNull()
})

test('one failed write does not stop later ones', async () => {
  const f = await setup()
  f.membership.mockRejectedValueOnce(new Error('Storage'))
  const failed = f.records.store(f.value)
  const next = f.records.store(f.value)
  await expect(failed).rejects.toThrow('Storage')
  expect(await next).toBe('stored')
})
