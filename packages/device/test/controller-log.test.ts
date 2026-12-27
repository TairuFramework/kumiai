import { expect, test, vi } from 'vitest'

import { createControllerTeam } from './fixtures/controller-team.js'
import { together } from './fixtures/team.js'

async function lapsedTeam() {
  const now = Math.floor(Date.now() / 1000) * 1000
  const clock = vi.spyOn(Date, 'now').mockReturnValue(now)
  const f = await createControllerTeam({
    kinds: ['membership', 'membership', 'controller'],
    managers: true,
  })
  clock.mockReturnValue(now + 4000_000)
  for (const group of f.groups.slice(0, 2)) {
    await group.attestTime({ ifOlderThanMs: 0 })
    await together(...f.groups)
  }
  const own = f.members[2]
  const group = f.groups[2]
  const eligible = f.groups[0]
  if (own == null || group == null || eligible == null) throw new Error('Missing members')
  return { ...f, own, group, eligible }
}

test('publishLog publishes only new effect-free knowledge and known content is a no-op', async () => {
  const f = await createControllerTeam({ kinds: ['membership'], managers: true })
  const group = f.groups[0]
  if (group == null) throw new Error('Missing group')
  const { log } = await f.extendLog()
  const count = f.hub.commits.length
  await group.publishLog({ log })
  expect(f.hub.commits).toHaveLength(count + 1)
  await group.publishLog({ log })
  expect(f.hub.commits).toHaveLength(count + 1)
  const removal = await f.removeManager(f.second)
  await expect(group.publishLog(removal)).rejects.toMatchObject({
    reason: 'REVOKE_PROOF_INVALID',
    detail: 'effects-mismatch',
  })
  await expect(group.publishLog({ log: await f.resetLog(1) })).rejects.toMatchObject({
    reason: 'REVOKE_PROOF_INVALID',
  })
  expect(f.hub.commits).toHaveLength(count + 1)
})

test('a lapsed caller cannot publish its own newer log and needs a known manager to renew', async () => {
  const f = await lapsedTeam()
  const { manager, log } = await f.extendLog()
  await expect(f.group.publishLog({ log })).rejects.toMatchObject({ reason: 'LEAF_LAPSED' })
  const unknown = await f.bindingFor({ member: f.own, manager, kind: 'management' })
  await expect(f.group.renewBinding(unknown)).rejects.toMatchObject({
    reason: 'LEAF_BINDING_INVALID',
    detail: 'member-unavailable',
  })
  await expect(f.group.renewBinding({ ...unknown, controllerLog: log })).rejects.toMatchObject({
    reason: 'RENEWAL_LOG_REFUSED',
  })
  expect(await (await f.own.ports(f.groupID)).commitJournal.get()).toBeNull()
  const before = (await f.group.snapshot()).bindings.get(f.own.did)
  await f.eligible.publishLog({ log })
  await together(...f.groups)
  expect((await f.group.snapshot()).bindings.get(f.own.did)).toEqual(before)
  await f.group.renewBinding(unknown)
  await together(...f.groups)
  expect((await f.group.snapshot()).bindings.get(f.own.did)?.capabilityDigest).toBe(
    unknown.binding.capabilityDigest,
  )
})

test.each([false, true])(
  'a lapsed device renews under a known manager after log publication=%s',
  async (published) => {
    const f = await lapsedTeam()
    if (published) {
      const { log } = await f.extendLog()
      await f.eligible.publishLog({ log })
      await together(...f.groups)
    }
    const known = await f.bindingFor({ member: f.own, kind: 'management' })
    await f.group.renewBinding(known)
    expect((await f.group.snapshot()).bindings.get(f.own.did)?.capabilityDigest).toBe(
      known.binding.capabilityDigest,
    )
  },
)
