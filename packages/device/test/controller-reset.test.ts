import { digestOf } from '@kokuin/controller'
import { HubClientErrors } from '@kumiai/hub-client'
import type { HubPublishParams } from '@kumiai/hub-tunnel'
import * as mls from '@kumiai/mls'
import { isRemovedManager, recordedController } from '@kumiai/mls'
import { expect, test, vi } from 'vitest'

import type { DeviceCommitNotice } from '../src/commit-journal.js'
import { controllerFixture, createControllerTeam } from './fixtures/controller-team.js'
import { active, createTeam, groupOf, teamURL, together, waitFor } from './fixtures/team.js'

test('memberships alone require an installed controller grant', async () => {
  const f = await createControllerTeam({ kinds: ['membership', 'membership'], managers: true })
  const group = f.groups[0]
  const member = f.members[0]
  if (group == null || member == null) throw new Error('Missing group')
  const log = await f.resetLog(1)
  const count = f.hub.commits.length
  await expect(group.applyReset({ log })).rejects.toMatchObject({
    reason: 'CONTROLLER_GRANT_REQUIRED',
  })
  expect(f.hub.commits).toHaveLength(count)
  expect(await (await member.ports(f.groupID)).commitJournal.get()).toBeNull()
})

test.each(['management', 'delegated'] as const)(
  'a %s binding is not reset preparation',
  async (kind) => {
    const f = await createControllerTeam({ kinds: ['controller'], directGrantsOnly: false })
    const group = f.groups[0]
    const member = f.members[0]
    if (group == null || member == null) throw new Error('Missing group')
    const binding = kind === 'management' ? await f.bindingFor({ member, kind }) : undefined
    const log = await f.resetLog(1)
    await group.renewBinding(binding ?? (await f.bindingFor({ member, kind })))
    await expect(group.applyReset({ log })).rejects.toMatchObject({
      reason: 'CONTROLLER_GRANT_REQUIRED',
    })
  },
)

test('an old-generation controller grant is not reset preparation', async () => {
  const f = await createControllerTeam({ kinds: ['controller'] })
  const group = f.groups[0]
  if (group == null) throw new Error('Missing group')
  const build = vi.spyOn(mls, 'revokeWithProof')
  await expect(group.applyReset({ log: await f.resetLog(2) })).rejects.toMatchObject({
    reason: 'CONTROLLER_GRANT_REQUIRED',
  })
  expect(build).not.toHaveBeenCalled()
})

test('one phrase-issued leaf grant resets two groups and permits membership again', async () => {
  const f = await controllerFixture()
  const member = f.first.member
  const device = await member.open()
  const initial = await f.bindingFor({ member, kind: 'membership' })
  const groups = []
  for (const groupID of ['reset-first', 'reset-second']) {
    const group = await device.createGroup({
      groupID,
      hub: teamURL,
      anchored: false,
      controller: { ...initial, log: f.log },
    })
    await active(group)
    groups.push(group)
  }
  const log1 = await f.resetLog(1)
  const preparation1 = await f.bindingFor({ member, kind: 'controller' })
  const first = groups[0]
  if (first == null) throw new Error('Missing group')
  await first.renewBinding(preparation1)
  await first.applyReset({ log: log1 })
  expect((await recordedController(await member.handle(first.id)))?.generation).toBe(1)
  const log2 = await f.resetLog(2)
  const signer = vi.fn(() => f.bindingFor({ member, kind: 'controller' }))
  const preparation = await signer()
  const token = preparation.capabilityTokens[0]
  const key = member.identity.writeKey.publicKey.slice()
  for (const group of groups) {
    await group.renewBinding(preparation)
    await group.applyReset({ log: log2 })
    expect((await recordedController(await member.handle(group.id)))?.generation).toBe(2)
    expect((await group.snapshot()).bindings.get(member.did)?.leafKey).toEqual(key)
    expect((await group.snapshot()).bindings.get(member.did)?.capabilityDigest).toBe(
      preparation.binding.capabilityDigest,
    )
    expect((await member.handle(group.id)).capabilityTokens.values()).toContain(token)
    await group.renewBinding(await f.bindingFor({ member, kind: 'membership' }))
    expect((await group.snapshot()).bindings.get(member.did)?.member?.g).toBe(2)
  }
  expect(signer).toHaveBeenCalledTimes(1)
})

test('an identical reset is a no-op and stale or competing resets are refused', async () => {
  const f = await createControllerTeam({ kinds: ['controller'] })
  const group = f.groups[0]
  const member = f.members[0]
  const device = f.devices[0]
  if (group == null || member == null || device == null) throw new Error('Missing group')
  const genesis = structuredClone(f.log)
  const old = await f.resetLog(1)
  const log = await f.resetLog(2)
  await group.renewBinding(await f.bindingFor({ member, kind: 'controller' }))
  await group.applyReset({ log })
  const count = f.hub.commits.length
  await group.applyReset({ log })
  expect(f.hub.commits).toHaveLength(count)
  await expect(group.applyReset({ log: genesis })).rejects.toMatchObject({
    reason: 'REVOKE_PROOF_INVALID',
  })
  await expect(group.applyReset({ log: old })).rejects.toMatchObject({
    reason: 'REVOKE_PROOF_INVALID',
  })
  const competing = await f.resetLog(2, false)
  const last = competing.chain.at(-1)
  if (last == null) throw new Error('Missing reset')
  competing.chain = [competing.chain[0], last].filter((value) => value != null)
  await expect(group.applyReset({ log: competing })).rejects.toMatchObject({
    reason: 'REVOKE_PROOF_INVALID',
  })
  expect(f.hub.commits).toHaveLength(count)
})

test.each([false, true])(
  'reset removes other leaves and rejoin uses surviving snapshot adds: retain=%s',
  async (retain) => {
    const f = await createControllerTeam({ kinds: ['membership', 'membership'], managers: true })
    const caller = f.members[0]
    const other = f.members[1]
    const group = f.groups[0]
    const otherDevice = f.devices[1]
    const otherGroup = f.groups[1]
    if (
      caller == null ||
      other == null ||
      group == null ||
      otherDevice == null ||
      otherGroup == null
    )
      throw new Error('Missing group')
    const log = await f.resetLog(1, retain)
    await group.renewBinding(await f.bindingFor({ member: caller, kind: 'controller' }))
    await together(...f.groups)
    await group.applyReset({ log })
    await waitFor(() => expect(otherGroup.status).toBe('removed'))
    expect((await group.snapshot()).members.map(({ id }) => id)).toEqual([caller.did])
    let binding = await f.bindingFor({ member: other, kind: 'membership' })
    if (!retain) {
      await expect(
        otherDevice.prepareJoin({ controller: { ...binding, controllerLog: log } }),
      ).rejects.toMatchObject({ reason: 'LEAF_BINDING_INVALID' })
      const fresh = await f.addManager(other)
      binding = { ...binding, binding: { ...binding.binding, member: { add: fresh.add, g: 1 } } }
    }
    const { request } = await otherDevice.prepareJoin({
      controller: { ...binding, controllerLog: f.log },
    })
    const joined = await otherDevice.join(await group.invite(request, { controllerLog: f.log }))
    await together(group, joined)
    expect((await joined.snapshot()).members.map(({ id }) => id)).toContain(other.did)
  },
)

test('reset admission receives generation and head and refusal stores nothing', async () => {
  const f = await createControllerTeam({ kinds: ['controller'] })
  const member = f.members[0]
  const previous = f.devices[0]
  const original = f.groups[0]
  if (member == null || previous == null || original == null) throw new Error('Missing group')
  const log = await f.resetLog(2)
  const target = log.chain.at(-1)?.event
  if (target == null) throw new Error('Missing reset')
  await original.renewBinding(await f.bindingFor({ member, kind: 'controller' }))
  await previous.dispose()
  const error = new Error('reset refused')
  const admitCommit = vi.fn(async (_tx: unknown, notice: DeviceCommitNotice) => {
    expect(notice).toMatchObject({
      kind: 'remove',
      reset: {
        generation: 2,
        head: {
          sequence: log.chain.at(-1)?.event.s,
          digest: digestOf(target),
        },
      },
    })
    throw error
  })
  const group = groupOf(await member.open({ hooks: { admitCommit } }), f.groupID)
  const count = f.hub.commits.length
  await expect(group.applyReset({ log })).rejects.toBe(error)
  expect(admitCommit).toHaveBeenCalledTimes(1)
  expect(f.hub.commits).toHaveLength(count)
  expect(await (await member.ports(f.groupID)).commitJournal.get()).toBeNull()
})

test('reset refuses ordinary groups and missing log inputs before storing', async () => {
  const f = await createTeam({ creatorManaged: false })
  await expect(f.member.group.applyReset({ log: { chain: [], events: [] } })).rejects.toMatchObject(
    { reason: 'GROUP_OPERATION_UNSUPPORTED' },
  )
  const c = await createControllerTeam({ kinds: ['controller'] })
  const group = c.groups[0]
  if (group == null) throw new Error('Missing group')
  await expect(group.applyReset(undefined as never)).rejects.toMatchObject({
    reason: 'CONTROLLER_LOG_MISSING',
  })
})

test('root preparation survives restart without implying a reset', async () => {
  const f = await createControllerTeam({ kinds: ['membership', 'membership'], managers: true })
  const caller = f.members[0]
  const previous = f.devices[0]
  const group = f.groups[0]
  if (caller == null || previous == null || group == null) throw new Error('Missing group')
  const log = await f.resetLog(1)
  const preparation = await f.bindingFor({ member: caller, kind: 'controller' })
  await group.renewBinding(preparation)
  await previous.dispose()
  const reopened = groupOf(await caller.open(), f.groupID)
  await active(reopened)
  expect((await recordedController(await caller.handle(f.groupID)))?.generation).toBe(0)
  expect((await reopened.snapshot()).members).toHaveLength(2)
  expect((await reopened.snapshot()).bindings.get(caller.did)?.capabilityDigest).toBe(
    preparation.binding.capabilityDigest,
  )
  await reopened.applyReset({ log })
  expect((await recordedController(await caller.handle(f.groupID)))?.generation).toBe(1)
})

test('a controller grant from a competing reset branch is not preparation', async () => {
  const f = await createControllerTeam({ kinds: ['membership'], managers: true })
  const group = f.groups[0]
  const member = f.members[0]
  if (group == null || member == null) throw new Error('Missing group')
  const first = await f.resetLog(1)
  await group.renewBinding(await f.bindingFor({ member, kind: 'controller' }))
  const competing = await f.resetLog(1, false)
  const last = competing.chain.at(-1)
  if (last == null) throw new Error('Missing reset')
  competing.chain = [competing.chain[0], last].filter((value) => value != null)
  expect(last.event).not.toEqual(first.chain.at(-1)?.event)
  await expect(group.applyReset({ log: competing })).rejects.toMatchObject({
    reason: 'CONTROLLER_GRANT_REQUIRED',
  })
})

test.each([false, true])(
  'a refused reset accepts its original bytes after the desired generation changes: restart=%s',
  async (restart) => {
    const f = await createControllerTeam({ kinds: ['membership'], managers: true })
    const member = f.members[0]
    const previous = f.devices[0]
    const group = f.groups[0]
    if (member == null || previous == null || group == null) throw new Error('Missing group')
    const log = await f.resetLog(2)
    const target = log.chain.at(-1)?.event
    if (target == null) throw new Error('Missing reset')
    await group.renewBinding(await f.bindingFor({ member, kind: 'controller' }))
    await previous.dispose()
    let admissions = 0
    let captured: HubPublishParams | undefined
    const open = () =>
      member.open({
        hooks: {
          admitCommit: async () => {
            if (++admissions > 1) throw new Error('reset no longer wanted')
          },
        },
      })
    let device = await open()
    let current = groupOf(device, f.groupID)
    const count = f.hub.commits.length
    f.hub.beforeCommit = async (input) => {
      captured = structuredClone(input)
      throw HubClientErrors.create('HUB_UNREACHABLE')
    }
    await current.applyReset({ log }).catch(() => {})
    await waitFor(() => expect(member.lost).toHaveLength(1))
    expect(member.lost[0]).toMatchObject({
      kind: 'remove',
      reset: { generation: 2, head: { sequence: target.s, digest: digestOf(target) } },
      droppedTokens: [],
    })
    expect((await (await member.ports(f.groupID)).commitJournal.listRefused())[0]?.replay).toBe(
      false,
    )
    if (restart) {
      await device.dispose()
      device = await open()
      current = groupOf(device, f.groupID)
    }
    const newer = await f.resetLog(3)
    await expect(current.applyReset({ log: newer })).rejects.toMatchObject({
      reason: 'CONTROLLER_GRANT_REQUIRED',
    })
    if (captured == null) throw new Error('Missing publication')
    f.hub.beforeCommit = async () => {}
    const lease = f.hub.lease(member.did)
    try {
      await lease.publish(captured)
    } finally {
      await lease.dispose()
    }
    await current.catchUp()
    expect((await recordedController(await member.handle(f.groupID)))?.generation).toBe(2)
    expect(member.lost).toHaveLength(1)
    expect(f.hub.commits).toHaveLength(count + 1)
    await device.dispose()
    current = groupOf(await open(), f.groupID)
    await active(current)
    expect((await recordedController(await member.handle(f.groupID)))?.generation).toBe(2)
    expect(member.lost).toHaveLength(1)
  },
  60_000,
)

test("a reset without a removed manager's newer add keeps the manager blocked", async () => {
  const f = await createControllerTeam({ kinds: ['membership', 'membership'], managers: true })
  const removed = f.members[0]
  const phone = f.members[1]
  const group = f.groups[1]
  if (removed == null || phone == null || group == null) throw new Error('Missing members')
  await group.revoke(await f.removeManager())
  await f.addManager(removed)
  await group.publishLog({ log: structuredClone(f.log) })
  const log = await f.resetLog(1, false)
  await group.renewBinding(await f.bindingFor({ member: phone, kind: 'controller' }))
  await group.applyReset({ log })
  expect(
    await isRemovedManager({
      registry: (await group.snapshot()).registry,
      controller: f.controllerID,
      did: removed.did,
    }),
  ).toBe(true)
  const device = await removed.open()
  const root = await f.bindingFor({ member: removed, kind: 'controller' })
  const { request } = await device.prepareJoin({ controller: { ...root, controllerLog: log } })
  await expect(group.invite(request)).rejects.toMatchObject({
    reason: 'LEAF_BINDING_INVALID',
    detail: 'member-removed',
  })
})

test('an effect-free log update is not a new reset generation', async () => {
  const f = await createControllerTeam({ kinds: ['controller'] })
  const group = f.groups[0]
  if (group == null) throw new Error('Missing group')
  const build = vi.spyOn(mls, 'revokeWithProof')
  await expect(group.applyReset({ log: (await f.extendLog()).log })).rejects.toMatchObject({
    reason: 'REVOKE_PROOF_INVALID',
    detail: 'generation-floor',
  })
  expect(build).not.toHaveBeenCalled()
})

test('reset copies its target log before waiting', async () => {
  const f = await createControllerTeam({ kinds: ['controller'] })
  const group = f.groups[0]
  const member = f.members[0]
  if (group == null || member == null) throw new Error('Missing group')
  const log = await f.resetLog(1)
  await group.renewBinding(await f.bindingFor({ member, kind: 'controller' }))
  const resetting = group.applyReset({ log })
  log.chain.length = 0
  await resetting
  expect((await recordedController(await member.handle(f.groupID)))?.generation).toBe(1)
})

test('reset checks recorded own-manager removal before asking for a controller grant', async () => {
  const f = await createControllerTeam({ kinds: ['membership'], managers: true })
  const group = f.groups[0]
  if (group == null) throw new Error('Missing group')
  const log = await f.resetLog(1)
  vi.spyOn(mls, 'isRemovedManager').mockResolvedValueOnce(true)
  await expect(group.applyReset({ log })).rejects.toMatchObject({
    reason: 'LEAF_BINDING_INVALID',
    detail: 'member-removed',
  })
})

test('reset maps a self-affected proof to the preparation error', async () => {
  const f = await createControllerTeam({ kinds: ['controller'] })
  const group = f.groups[0]
  const member = f.members[0]
  if (group == null || member == null) throw new Error('Missing group')
  const log = await f.resetLog(1)
  await group.renewBinding(await f.bindingFor({ member, kind: 'controller' }))
  vi.spyOn(mls, 'revokeWithProof').mockResolvedValueOnce({
    status: 'self-affected',
    subject: member.did,
  })
  await expect(group.applyReset({ log })).rejects.toMatchObject({
    reason: 'CONTROLLER_GRANT_REQUIRED',
  })
})

test('a reset installed by a competitor becomes a no-op after HEAD_MISMATCH', async () => {
  const f = await createControllerTeam({ kinds: ['membership', 'membership'], managers: true })
  const first = f.groups[0]
  const second = f.groups[1]
  if (first == null || second == null) throw new Error('Missing groups')
  const log = await f.resetLog(2)
  for (const [index, group] of f.groups.entries()) {
    const member = f.members[index]
    if (member == null) throw new Error('Missing member')
    await group.renewBinding(await f.bindingFor({ member, kind: 'controller' }))
    await together(...f.groups)
  }
  const count = f.hub.commits.length
  f.hub.beforeCommit = async () => {
    f.hub.beforeCommit = async () => {}
    await second.applyReset({ log })
  }
  await first.applyReset({ log })
  expect(f.hub.commits).toHaveLength(count + 1)
  expect(f.members[0]?.lost).toEqual([])
  await together(first, second)
})

test('a lost stored reset after restart reports generation and head once', async () => {
  const f = await createControllerTeam({ kinds: ['membership', 'membership'], managers: true })
  const member = f.members[0]
  const previous = f.devices[0]
  const original = f.groups[0]
  const competitor = f.groups[1]
  const other = f.members[1]
  if (member == null || previous == null || original == null || competitor == null || other == null)
    throw new Error('Missing members')
  const log = await f.resetLog(2)
  const target = log.chain.at(-1)?.event
  if (target == null) throw new Error('Missing reset')
  await original.renewBinding(await f.bindingFor({ member, kind: 'controller' }))
  await together(...f.groups)
  await previous.dispose()
  let admissions = 0
  let device = await member.open({
    hooks: {
      admitCommit: async () => {
        if (++admissions > 1) throw HubClientErrors.create('HUB_UNREACHABLE')
      },
    },
  })
  f.hub.beforeCommit = async () => {
    throw HubClientErrors.create('HUB_UNREACHABLE')
  }
  await groupOf(device, f.groupID)
    .applyReset({ log })
    .catch(() => {})
  const journal = (await member.ports(f.groupID)).commitJournal
  const entry = await journal.get()
  expect(entry?.replay).toBe(false)
  await device.dispose()
  f.hub.beforeCommit = async () => {}
  const token = await other.sign(f.groupID, { type: 'app', subject: f.groupID, value: 'winner' })
  await competitor.commitLedger({ tokens: [token] })
  const count = f.hub.commits.length
  device = await member.open()
  const group = groupOf(device, f.groupID)
  await active(group)
  await waitFor(() => expect(member.lost).toHaveLength(1))
  expect(member.lost[0]).toMatchObject({
    publishID: entry?.publishID,
    kind: 'remove',
    reset: { generation: 2, head: { sequence: target.s, digest: digestOf(target) } },
    droppedTokens: [],
  })
  expect((await recordedController(await member.handle(f.groupID)))?.generation).toBe(0)
  expect(f.hub.commits).toHaveLength(count)
  await device.dispose()
  device = await member.open()
  await active(groupOf(device, f.groupID))
  expect(member.lost).toHaveLength(1)
})
