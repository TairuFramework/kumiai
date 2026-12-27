import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import { randomDeviceIdentity } from '@kumiai/mls-rpc-testing'
import { createRuntime } from '@sozai/runtime'
import { expect, test, vi } from 'vitest'

import { createDevice } from '../src/device.js'
import { compareSnapshots } from '../src/snapshot.js'
import { createControllerTeam } from './fixtures/controller-team.js'
import { active, groupOf, together } from './fixtures/team.js'

test('leave resolves on installation before removal, repeats without requests and reports both directions', async () => {
  const f = await createControllerTeam()
  const [leaver, remover] = f.groups
  const own = f.members[0]
  if (leaver == null || remover == null || own == null) throw new Error('Missing members')
  const changes = vi.fn()
  f.devices[1]?.events.on('stateChanged', changes)
  await leaver.leave()
  await together(...f.groups)
  expect(leaver.status).toBe('active')
  const snapshot = await leaver.snapshot()
  expect(snapshot.leaving).toEqual([own.did])
  snapshot.leaving.length = 0
  expect((await leaver.snapshot()).leaving).toEqual([own.did])
  const count = f.hub.count(own.did)
  await leaver.leave()
  expect(f.hub.count(own.did)).toBe(count)
  await leaver.protocol('app').dispatch('note')
  await leaver.attestTime()
  await remover.removeLeaving()
  await together(...f.groups.slice(1))
  await vi.waitFor(() => expect(leaver.status).toBe('removed'))
  expect((await remover.snapshot()).leaving).toEqual([])
  expect(
    changes.mock.calls.map(([change]) => [change.before.leaving, change.after.leaving]),
  ).toContainEqual([[], [own.did]])
  expect(
    changes.mock.calls.map(([change]) => [change.before.leaving, change.after.leaving]),
  ).toContainEqual([[own.did], []])
})

test('alone fails before admission or journal storage', async () => {
  const f = await createControllerTeam({ kinds: ['membership'], managers: true })
  const own = f.members[0]
  if (own == null) throw new Error('Missing member')
  await f.devices[0]?.dispose()
  const admitCommit = vi.fn()
  const group = groupOf(await own.open({ hooks: { admitCommit } }), f.groupID)
  await active(group)
  const count = f.hub.count(own.did)
  await expect(group.leave()).rejects.toMatchObject({ reason: 'LAST_MEMBER_CANNOT_LEAVE' })
  expect(admitCommit).not.toHaveBeenCalled()
  expect(await (await own.ports(f.groupID)).commitJournal.get()).toBeNull()
  expect(f.hub.count(own.did)).toBe(count)
})

test('ordinary group refuses leave and removeLeaving before storage', async () => {
  const admitCommit = vi.fn()
  const device = await createDevice({
    identity: await randomDeviceIdentity(),
    storage: await createMemoryDeviceWorld().open(),
    runtime: createRuntime(),
    protocols: {},
    handlers: () => ({}),
    hooks: { admitCommit },
  })
  try {
    const group = await device.createGroup()
    await expect(group.leave()).rejects.toMatchObject({ reason: 'GROUP_OPERATION_UNSUPPORTED' })
    await expect(group.removeLeaving()).rejects.toMatchObject({
      reason: 'GROUP_OPERATION_UNSUPPORTED',
    })
    expect(admitCommit).not.toHaveBeenCalled()
  } finally {
    await device.dispose()
  }
})

test('two leavers remove the other, retain their own wish and the last one must forget', async () => {
  const f = await createControllerTeam({ kinds: ['membership', 'membership'], managers: true })
  const [first, second] = f.groups
  const own = f.members[0]
  if (first == null || second == null || own == null) throw new Error('Missing members')
  await first.leave()
  await together(...f.groups)
  const count = f.hub.count(own.did)
  await first.removeLeaving()
  expect(f.hub.count(own.did)).toBe(count)
  await second.leave()
  await together(...f.groups)
  await first.removeLeaving()
  await vi.waitFor(() => expect(second.status).toBe('removed'))
  expect((await first.snapshot()).leaving).toEqual([own.did])
  const after = f.hub.count(own.did)
  await expect(first.leave()).rejects.toMatchObject({ reason: 'LAST_MEMBER_CANNOT_LEAVE' })
  await first.removeLeaving()
  expect(f.hub.count(own.did)).toBe(after)
})

test('two removers racing rebuild to success', async () => {
  const f = await createControllerTeam()
  const [leaver, first, second] = f.groups
  if (leaver == null || first == null || second == null) throw new Error('Missing members')
  await leaver.leave()
  await together(...f.groups)
  await Promise.all([first.removeLeaving(), second.removeLeaving()])
  await together(first, second)
  expect((await first.snapshot()).leaving).toEqual([])
  expect(f.members.flatMap(({ lost }) => lost)).toEqual([])
})

test('a leaving change within the same epoch is significant', async () => {
  const f = await createControllerTeam()
  const before = await f.groups[0]?.snapshot()
  if (before == null) throw new Error('Missing group')
  const after = structuredClone(before)
  after.leaving = ['device']
  expect(compareSnapshots({ before, after })).not.toBeNull()
})

test('leave and removal work on a shared local log and a leaving manager moves it to a hub', async () => {
  const f = await createControllerTeam({ kinds: ['membership', 'membership'], managers: true })
  for (const device of f.devices) await device.dispose()
  const own = f.members[0]
  if (own == null) throw new Error('Missing member')
  const shared = (await own.ports(f.groupID)).localLog
  const logSource = `loopback:${await shared.storeID()}`
  const devices = []
  for (const member of f.members) {
    await member.write(f.groupID, {
      designatedHubURL: null,
      hubStoreID: null,
      source: { logSource, hubURL: null, hubStoreID: null },
      hubChange: null,
    })
    const ports = await member.ports(f.groupID)
    await ports.appOutbox.putCommitCursor(null)
    const base = member.base
    devices.push(
      await member.open({
        storage: {
          ...base,
          group: async (scope, groupID) => ({
            ...(await base.group(scope, groupID)),
            localLog: shared,
          }),
        },
      }),
    )
  }
  const groups = devices.map((device) => groupOf(device, f.groupID))
  const [leaver, remover] = groups
  if (leaver == null || remover == null) throw new Error('Missing groups')
  await active(...groups)
  const requests = f.hub.count(own.did)
  await leaver.leave()
  await remover.catchUp()
  await together(...groups)
  expect((await remover.snapshot()).leaving).toEqual([own.did])
  expect(f.hub.count(own.did)).toBe(requests)
  await remover.leave()
  await leaver.catchUp()
  await leaver.removeLeaving()
  await remover.catchUp().catch((error: unknown) => {
    expect(error).toMatchObject({ reason: 'GROUP_REMOVED' })
  })
  await vi.waitFor(() => expect(remover.status).toBe('removed'))
  expect((await leaver.snapshot()).leaving).toEqual([own.did])
  await leaver.setHub({ hub: 'https://next.example/' })
  await vi.waitFor(() => expect(leaver.hubURL).toBe('https://next.example/'))
  await active(leaver)
  expect((await leaver.snapshot()).leaving).toEqual([own.did])
})
