import { commitLedgerEntries, DEVICE_ENTRY_TYPE } from '@kumiai/mls'
import { expect, test, vi } from 'vitest'

import { decodeCommitRecord } from '../src/commit-record.js'
import type { DeviceCommitBuild } from '../src/device-types.js'
import { createControllerTeam } from './fixtures/controller-team.js'
import { active, createTeam, groupOf, together } from './fixtures/team.js'

const fixedClock = () => {
  const initial = Math.floor(Date.now() / 1000) * 1000
  const clock = vi.spyOn(Date, 'now').mockReturnValue(initial)
  return { initial, clock }
}

test('attestTime skips younger than one day and includes the exact threshold after restart', async () => {
  const { initial, clock } = fixedClock()
  const f = await createControllerTeam({
    kinds: ['membership'],
    managers: true,
    leaseSeconds: 172_800,
  })
  const group = f.groups[0]
  const member = f.members[0]
  const device = f.devices[0]
  if (group == null || member == null || device == null) throw new Error('Missing group')
  await group.attestTime()
  const count = f.hub.commits.length
  clock.mockReturnValue(initial + 86_400_000 - 1)
  await group.attestTime()
  expect(f.hub.commits).toHaveLength(count)
  await device.dispose()
  const reopened = groupOf(await member.open(), f.groupID)
  await active(reopened)
  await reopened.attestTime()
  expect(f.hub.commits).toHaveLength(count)
  clock.mockReturnValue(initial + 86_400_000)
  await reopened.attestTime()
  expect(f.hub.commits).toHaveLength(count + 1)
})

test('custom zero interval still requires increasing time and invalid intervals store nothing', async () => {
  const { initial, clock } = fixedClock()
  const f = await createControllerTeam({ kinds: ['membership'], managers: true })
  const group = f.groups[0]
  const member = f.members[0]
  if (group == null || member == null) throw new Error('Missing group')
  f.hub.beforeCommit = async () => {
    const entry = await (await member.ports(f.groupID)).commitJournal.get()
    expect(entry?.replay).toBe(false)
    if (entry == null) throw new Error('Missing attestation journal')
    expect(decodeCommitRecord(entry.journal)).toMatchObject({ kind: 'ledger', replay: false })
  }
  await group.attestTime({ ifOlderThanMs: 0 })
  const count = f.hub.commits.length
  await group.attestTime({ ifOlderThanMs: 0 })
  expect(f.hub.commits).toHaveLength(count)
  clock.mockReturnValue(initial + 1000)
  await group.attestTime({ ifOlderThanMs: 0 })
  expect(f.hub.commits).toHaveLength(count + 1)
  for (const ifOlderThanMs of [-1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])
    await expect(group.attestTime({ ifOlderThanMs })).rejects.toMatchObject({
      reason: 'ATTEST_INTERVAL_INVALID',
    })
  expect(await (await member.ports(f.groupID)).commitJournal.get()).toBeNull()
  expect(f.hub.commits).toHaveLength(count + 1)
})

test('a race recomputes the throttle from the winning attestation', async () => {
  const { initial } = fixedClock()
  const f = await createControllerTeam({ kinds: ['membership', 'membership'], managers: true })
  const group = f.groups[0]
  const other = f.groups[1]
  const member = f.members[0]
  if (group == null || other == null || member == null) throw new Error('Missing group')
  const token = await member.sign(f.groupID, {
    type: DEVICE_ENTRY_TYPE,
    subject: f.controllerID,
    value: { op: 'clock', time: initial / 1000 - 1, attest: true },
  })
  const count = f.hub.commits.length
  f.hub.beforeCommit = async () => {
    f.hub.beforeCommit = async () => {}
    await other.commitLedger({ tokens: [token] })
  }
  await group.attestTime()
  expect(f.hub.commits).toHaveLength(count + 1)
  expect(member.lost).toEqual([])
  await together(group, other)
})

test('memberships alone attest nothing and removing a lost manager lets group time move', async () => {
  const { initial, clock } = fixedClock()
  const f = await createControllerTeam({
    kinds: ['membership', 'membership', 'management'],
    managers: true,
  })
  const group = f.groups[0]
  const child = f.members[2]
  if (group == null || child == null) throw new Error('Missing members')
  clock.mockReturnValue(initial + 4000_000)
  const count = f.hub.commits.length
  await group.removeLapsed()
  expect(f.hub.commits).toHaveLength(count)
  await group.attestTime({ ifOlderThanMs: 0 })
  const after = f.hub.commits.length
  await group.removeLapsed({ dids: [child.did] })
  expect(f.hub.commits).toHaveLength(after)
  await group.revoke(await f.removeManager(f.second))
  const afterRemoval = f.hub.commits.length
  await group.removeLapsed({ dids: [] })
  await group.removeLapsed({ dids: ['unknown'] })
  expect(f.hub.commits).toHaveLength(afterRemoval)
  await group.removeLapsed({ dids: [f.first.member.did, child.identity.longForm] })
  expect((await group.snapshot()).members.map(({ id }) => id)).toEqual([f.first.member.did])
})

test('a fresh grant from the second manager advances the second highest time', async () => {
  const { initial, clock } = fixedClock()
  const f = await createControllerTeam({
    kinds: ['membership', 'membership', 'management', 'management'],
    managers: true,
  })
  const group = f.groups[0]
  const renewing = f.members[2]
  const renewingGroup = f.groups[2]
  const lapsed = f.members[3]
  if (group == null || renewing == null || renewingGroup == null || lapsed == null)
    throw new Error('Missing members')
  clock.mockReturnValue(initial + 4000_000)
  await group.attestTime({ ifOlderThanMs: 0 })
  await together(...f.groups)
  const count = f.hub.commits.length
  await group.removeLapsed({ dids: [lapsed.did] })
  expect(f.hub.commits).toHaveLength(count)
  clock.mockReturnValue(initial + 4001_000)
  await renewingGroup.renewBinding(
    await f.bindingFor({ member: renewing, kind: 'management', manager: f.second }),
  )
  await together(...f.groups)
  await group.removeLapsed({ dids: [lapsed.did] })
  expect((await group.snapshot()).members.map(({ id }) => id)).not.toContain(lapsed.did)
  expect((await group.snapshot()).members.map(({ id }) => id)).toContain(renewing.did)
})

test('non-management members attest nothing and ordinary groups are refused', async () => {
  const f = await createControllerTeam({ kinds: ['controller'] })
  const group = f.groups[0]
  if (group == null) throw new Error('Missing group')
  const count = f.hub.commits.length
  await group.attestTime({ ifOlderThanMs: 0 })
  expect(f.hub.commits).toHaveLength(count)
  const ordinary = await createTeam({ creatorManaged: false })
  await expect(ordinary.member.group.attestTime()).rejects.toMatchObject({
    reason: 'GROUP_OPERATION_UNSUPPORTED',
  })
})

test('a very long membership lease stays until explicit removal', async () => {
  const { initial, clock } = fixedClock()
  const f = await createControllerTeam({
    kinds: ['membership', 'membership'],
    managers: true,
    leaseSeconds: 31_536_000,
  })
  const group = f.groups[0]
  if (group == null) throw new Error('Missing group')
  clock.mockReturnValue(initial + 172_800_000)
  for (const manager of f.groups) {
    await manager.attestTime({ ifOlderThanMs: 0 })
    await together(...f.groups)
  }
  const count = f.hub.commits.length
  await group.removeLapsed()
  expect(f.hub.commits).toHaveLength(count)
  expect((await group.snapshot()).members).toHaveLength(2)
  await group.revoke(await f.removeManager(f.second))
  expect((await group.snapshot()).members.map(({ id }) => id)).toEqual([f.first.member.did])
})

test('attestation copies the interval and a refusing ledger hook stores nothing', async () => {
  const { initial, clock } = fixedClock()
  const f = await createControllerTeam({ kinds: ['membership'], managers: true })
  const group = f.groups[0]
  const member = f.members[0]
  const previous = f.devices[0]
  if (group == null || member == null || previous == null) throw new Error('Missing group')
  await group.attestTime()
  clock.mockReturnValue(initial + 1000)
  const params = { ifOlderThanMs: 0 }
  const count = f.hub.commits.length
  const attesting = group.attestTime(params)
  params.ifOlderThanMs = 86_400_000
  await attesting
  expect(f.hub.commits).toHaveLength(count + 1)
  await previous.dispose()
  const refusal = new Error('clock refused')
  const admitCommit = vi.fn(async (_tx: unknown, notice: { kind: string }) => {
    expect(notice.kind).toBe('ledger')
    throw refusal
  })
  const current = groupOf(await member.open({ hooks: { admitCommit } }), f.groupID)
  clock.mockReturnValue(initial + 2000)
  await expect(current.attestTime({ ifOlderThanMs: 0 })).rejects.toBe(refusal)
  expect(admitCommit).toHaveBeenCalledTimes(1)
  expect(f.hub.commits).toHaveLength(count + 1)
  expect(await (await member.ports(f.groupID)).commitJournal.get()).toBeNull()
})

test('two managers hold time at the second highest attestation', async () => {
  const { initial, clock } = fixedClock()
  const f = await createControllerTeam({
    kinds: ['membership', 'membership', 'management'],
    managers: true,
  })
  const first = f.groups[0]
  const second = f.groups[1]
  const child = f.members[2]
  if (first == null || second == null || child == null) throw new Error('Missing members')
  clock.mockReturnValue(initial + 4_000_000)
  await first.attestTime({ ifOlderThanMs: 0 })
  await together(...f.groups)
  clock.mockReturnValue(initial + 2_000_000)
  await second.attestTime({ ifOlderThanMs: 0 })
  await together(...f.groups)
  const count = f.hub.commits.length
  await first.removeLapsed({ dids: [child.did] })
  expect(f.hub.commits).toHaveLength(count)
  clock.mockReturnValue(initial + 4_001_000)
  await second.attestTime({ ifOlderThanMs: 0 })
  await together(...f.groups)
  await first.removeLapsed({ dids: [child.did] })
  expect((await first.snapshot()).members.map(({ id }) => id)).not.toContain(child.did)
})

test('known lifecycle no-ops add no hub requests', async () => {
  const f = await createControllerTeam({ kinds: ['membership'], managers: true })
  const group = f.groups[0]
  const member = f.members[0]
  if (group == null || member == null) throw new Error('Missing caller')
  await group.attestTime()
  const count = f.hub.count(member.did)
  await group.attestTime()
  await group.publishLog({ log: f.log })
  await group.removeLapsed({ dids: [] })
  expect(f.hub.count(member.did)).toBe(count)
})

test('a custom commit builder runs exactly once without a race', async () => {
  const f = await createControllerTeam({ kinds: ['membership'], managers: true })
  const group = f.groups[0]
  const member = f.members[0]
  if (group == null || member == null) throw new Error('Missing caller')
  const token = await member.sign(f.groupID, {
    type: 'app',
    subject: member.did,
    value: 'once',
  })
  const build = vi.fn(async ({ group }: Parameters<DeviceCommitBuild>[0]) => ({
    kind: 'ledger' as const,
    result: await commitLedgerEntries({ group, identity: member.identity, tokens: [token] }),
  }))
  const count = f.hub.commits.length
  await group.commit({ build })
  expect(build).toHaveBeenCalledTimes(1)
  expect(f.hub.commits).toHaveLength(count + 1)
  expect((await group.snapshot()).ledger.map(({ token }) => token)).toContain(token)
})

test('a controller preview refusal on stale state succeeds after catching up', async () => {
  const f = await createControllerTeam({ kinds: ['membership', 'membership'], managers: true })
  const first = f.groups[0]
  const second = f.groups[1]
  const member = f.members[0]
  if (first == null || second == null || member == null) throw new Error('Missing caller')
  const log = await f.resetLog(2)
  for (const [index, group] of f.groups.entries()) {
    const member = f.members[index]
    if (member == null) throw new Error('Missing member')
    await group.renewBinding(await f.bindingFor({ member, kind: 'controller' }))
    await together(...f.groups)
  }
  const before = await first.snapshot()
  f.hub.muted.add(member.did)
  await second.applyReset({ log })
  expect((await first.snapshot()).epoch).toBe(before.epoch)
  const count = f.hub.commits.length
  await first.publishLog({ log })
  expect((await first.snapshot()).epoch).toBe((await second.snapshot()).epoch)
  expect(f.hub.commits).toHaveLength(count)
  expect(member.lost).toEqual([])
})

test('attestation uses the device runtime clock', async () => {
  const { initial } = fixedClock()
  const f = await createControllerTeam({ kinds: ['membership'], managers: true })
  const member = f.members[0]
  const device = f.devices[0]
  const original = f.groups[0]
  if (member == null || device == null || original == null) throw new Error('Missing caller')
  await original.attestTime({ ifOlderThanMs: 0 })
  await device.dispose()
  const group = groupOf(await member.open({ now: () => initial + 1000 }), f.groupID)
  await active(group)
  const count = f.hub.commits.length
  await group.attestTime({ ifOlderThanMs: 0 })
  expect(f.hub.commits).toHaveLength(count + 1)
  expect([
    ...((await group.snapshot()).registry.controllers.get(f.controllerID)?.attestations.values() ??
      []),
  ]).toContain(initial / 1000 + 1)
})

test.each([undefined, 'selected'] as const)(
  'removeLapsed catches up before deciding there is no work: %s',
  async (selection) => {
    const { initial, clock } = fixedClock()
    const f = await createControllerTeam({
      kinds: ['membership', 'membership', 'management'],
      managers: true,
    })
    const first = f.groups[0]
    const second = f.groups[1]
    const own = f.members[0]
    const child = f.members[2]
    if (first == null || second == null || own == null || child == null)
      throw new Error('Missing members')
    clock.mockReturnValue(initial + 4_000_000)
    await first.attestTime({ ifOlderThanMs: 0 })
    await together(...f.groups)
    const before = await first.snapshot()
    f.hub.muted.add(own.did)
    await second.attestTime({ ifOlderThanMs: 0 })
    expect((await first.snapshot()).epoch).toBe(before.epoch)
    await first.removeLapsed(selection == null ? {} : { dids: [child.did] })
    expect((await first.snapshot()).members.map(({ id }) => id)).not.toContain(child.did)
  },
)

test('a default replay build returning null after a hub race drops its own entry permanently', async () => {
  const f = await createControllerTeam({ kinds: ['membership', 'membership'], managers: true })
  const own = f.members[0]
  const group = f.groups[0]
  const other = f.groups[1]
  if (own == null || group == null || other == null) throw new Error('Missing members')
  const token = await own.sign(f.groupID, {
    type: 'app',
    subject: own.did,
    value: 'cancelled race',
  })
  const count = f.hub.commits.length
  f.hub.beforeCommit = async () => {
    f.hub.beforeCommit = async () => {}
    await other.attestTime({ ifOlderThanMs: 0 })
  }
  let builds = 0
  await group.commit({
    build: async ({ group }) => {
      if (++builds > 1) return null
      return {
        kind: 'ledger',
        result: await commitLedgerEntries({ group, identity: own.identity, tokens: [token] }),
      }
    },
  })
  expect(builds).toBe(2)
  expect(f.hub.commits).toHaveLength(count + 1)
  expect((await group.snapshot()).ledger.map(({ token }) => token)).not.toContain(token)
  expect(own.lost).toEqual([])
  await f.devices[0]?.dispose()
  const restarted = groupOf(await own.open(), f.groupID)
  await active(restarted)
  await restarted.catchUp()
  expect(f.hub.commits).toHaveLength(count + 1)
  expect((await restarted.snapshot()).ledger.map(({ token }) => token)).not.toContain(token)
  expect(own.lost).toEqual([])
})
