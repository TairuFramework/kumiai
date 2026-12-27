import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import { attestTreeTime } from '@kumiai/mls'
import { randomDeviceIdentity } from '@kumiai/mls-rpc-testing'
import { createRuntime } from '@sozai/runtime'
import { expect, test, vi } from 'vitest'

import type { DeviceCommitNotice } from '../src/commit-journal.js'
import { createDevice } from '../src/device.js'
import { createControllerTeam } from './fixtures/controller-team.js'
import { createTeam, together } from './fixtures/team.js'

test('controller lifecycle operations refuse ordinary groups before admission', async () => {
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
    await expect(group.dependentsOf('add')).rejects.toMatchObject({
      reason: 'GROUP_OPERATION_UNSUPPORTED',
    })
    await expect(group.publishLog({ log: { chain: [], events: [] } })).rejects.toMatchObject({
      reason: 'GROUP_OPERATION_UNSUPPORTED',
    })
    await expect(group.removeLapsed()).rejects.toMatchObject({
      reason: 'GROUP_OPERATION_UNSUPPORTED',
    })
    expect(admitCommit).not.toHaveBeenCalled()
  } finally {
    await device.dispose()
  }
})

test('dependents are detached and a no-op never calls admission', async () => {
  const f = await createControllerTeam({ kinds: ['controller', 'management'] })
  const group = f.groups[0]
  if (group == null) throw new Error('Missing group')
  const before = await group.snapshot()
  const dependents = await group.dependentsOf(f.first.add)
  expect(dependents.map(({ did }) => did)).toContain(f.members[1]?.did)
  const key = dependents[0]?.leafKey.slice()
  dependents[0]?.leafKey.fill(0)
  expect((await group.dependentsOf(f.first.add))[0]?.leafKey).toEqual(key)
  await group.publishLog({ log: f.log })
  await group.removeLapsed({ dids: [f.members[1]?.did ?? 'unknown'] })
  expect((await group.snapshot()).epoch).toBe(before.epoch)
})

test('log publication uses ledger admission, copies input and refuses missing logs', async () => {
  const f = await createControllerTeam({ kinds: ['controller', 'management'] })
  const own = f.members[0]
  const prior = f.devices[0]
  if (own == null || prior == null) throw new Error('Missing group')
  await prior.dispose()
  const admitCommit = vi.fn(async (_tx: unknown, _notice: DeviceCommitNotice) => {})
  const device = await own.open({ hooks: { admitCommit } })
  const group = device.group(f.groupID)
  if (group == null) throw new Error('Missing group')
  const { log } = await f.extendLog()
  const publishing = group.publishLog({ log })
  log.events.length = 0
  await publishing
  expect(admitCommit).toHaveBeenCalledTimes(1)
  expect(admitCommit.mock.calls[0]?.[1]).toMatchObject({ kind: 'ledger' })
  await together(group, ...f.groups.slice(1))
  const epoch = (await group.snapshot()).epoch
  await group.publishLog({ log: structuredClone(f.log) })
  expect((await group.snapshot()).epoch).toBe(epoch)
  expect(admitCommit).toHaveBeenCalledTimes(1)
  await expect(group.publishLog({ log: undefined as never })).rejects.toMatchObject({
    reason: 'CONTROLLER_LOG_MISSING',
  })
  await expect(group.publishLog(undefined as never)).rejects.toMatchObject({
    reason: 'CONTROLLER_LOG_MISSING',
  })
})

test('refusing lifecycle admission stores and publishes nothing', async () => {
  const f = await createControllerTeam({ kinds: ['controller', 'management'] })
  const own = f.members[0]
  const prior = f.devices[0]
  if (own == null || prior == null) throw new Error('Missing creator')
  await prior.dispose()
  const refusal = new Error('app refused')
  const admitCommit = vi.fn(async () => {
    throw refusal
  })
  const device = await own.open({ hooks: { admitCommit } })
  const group = device.group(f.groupID)
  if (group == null) throw new Error('Missing group')
  const before = await group.snapshot()
  const publications = f.hub.commits.length
  const { log } = await f.extendLog()
  await expect(group.publishLog({ log })).rejects.toBe(refusal)
  expect(admitCommit).toHaveBeenCalledTimes(1)
  expect(f.hub.commits).toHaveLength(publications)
  expect((await group.snapshot()).epoch).toBe(before.epoch)
  expect(await (await own.ports(f.groupID)).commitJournal.get()).toBeNull()
})

test('lapsed leaf removal is admitted as remove and keeps the selected caller', async () => {
  const f = await createControllerTeam({
    kinds: ['membership', 'membership', 'controller'],
    managers: true,
  })
  const now = Math.floor(Date.now() / 1000)
  for (const index of [0, 1]) {
    const group = f.groups[index]
    const member = f.members[index]
    if (group == null || member == null) throw new Error('Missing manager')
    await group.commit({
      build: async ({ group }) => {
        const result = await attestTreeTime({
          group,
          identity: member.identity,
          now: () => (now + 4000) * 1000,
        })
        return result == null ? null : { kind: 'ledger', result }
      },
    })
    await together(...f.groups)
  }
  const own = f.members[0]
  const prior = f.devices[0]
  const lapsed = f.members[2]
  if (own == null || prior == null || lapsed == null) throw new Error('Missing members')
  await prior.dispose()
  const admitCommit = vi.fn(async (_tx: unknown, _notice: DeviceCommitNotice) => {})
  const device = await own.open({ hooks: { admitCommit } })
  const group = device.group(f.groupID)
  if (group == null) throw new Error('Missing group')
  await group.removeLapsed({ dids: [lapsed.did, own.did] })
  expect(admitCommit).toHaveBeenCalledTimes(1)
  expect(admitCommit.mock.calls[0]?.[1]).toMatchObject({ kind: 'remove', removed: [lapsed.did] })
  expect((await group.snapshot()).members.map(({ id }) => id)).toContain(own.did)
  expect((await group.snapshot()).members.map(({ id }) => id)).not.toContain(lapsed.did)
})

test('ordinary members receive the controllerless error before commit permission checks', async () => {
  const f = await createTeam({ creatorManaged: false })
  const group = f.member.group
  await expect(group.dependentsOf('add')).rejects.toMatchObject({
    reason: 'GROUP_OPERATION_UNSUPPORTED',
  })
  await expect(group.publishLog({ log: { chain: [], events: [] } })).rejects.toMatchObject({
    reason: 'GROUP_OPERATION_UNSUPPORTED',
  })
  await expect(group.removeLapsed()).rejects.toMatchObject({
    reason: 'GROUP_OPERATION_UNSUPPORTED',
  })
})
