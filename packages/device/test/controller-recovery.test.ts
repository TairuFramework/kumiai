import { attestTreeTime } from '@kumiai/mls'
import type { RecoveryBindingResult } from '@kumiai/mls-rpc'
import { expect, test, vi } from 'vitest'

import { createControllerTeam } from './fixtures/controller-team.js'
import { active, createTeam, groupOf, together } from './fixtures/team.js'

async function lapsedTeam(directGrantsOnly = true) {
  const f = await createControllerTeam({
    kinds: ['membership', 'membership', 'controller'],
    managers: true,
    directGrantsOnly,
  })
  const now = Math.floor(Date.now() / 1000)
  for (const index of [0, 1]) {
    const member = f.members[index]
    const group = f.groups[index]
    if (member == null || group == null) throw new Error('Missing manager')
    await group.commit({
      build: async ({ group }) => {
        const result = await attestTreeTime({
          group,
          identity: member.identity,
          now: () => (now + 4000) * 1000,
        })
        if (result == null) throw new Error('Missing attestation')
        return { kind: 'ledger', result }
      },
    })
    await together(...f.groups)
  }
  const own = f.members[2]
  const prior = f.devices[2]
  if (own == null || prior == null) throw new Error('Missing requester')
  const binding = await f.bindingFor({
    member: own,
    manager: f.first,
    kind: 'management',
    expires: now + 7200,
  })
  await prior.dispose()
  return { ...f, own, binding, now }
}

test('a recovery asks for a new binding and installs it', async () => {
  const f = await lapsedTeam()
  let check = async () => {}
  const renew = vi.fn(async () => {
    await check()
    return f.binding
  })
  const device = await f.own.open({ controllers: { renew } })
  const group = groupOf(device, f.groupID)
  await active(group)
  check = async () => {
    await expect(group.catchUp()).rejects.toMatchObject({ reason: 'GROUP_COMMANDS_PENDING' })
  }
  expect(await group.recover()).toMatchObject({ advanced: true })
  expect(renew).toHaveBeenCalledTimes(1)
  expect(renew.mock.calls[0]).toMatchObject([
    {
      groupID: f.groupID,
      controllerID: f.controllerID,
      current: f.bindings[2]?.binding,
      recorded: { head: f.binding.binding.head, generation: 0 },
    },
  ])
  expect((await group.snapshot()).bindings.get(f.own.did)?.capabilityDigest).toBe(
    f.binding.binding.capabilityDigest,
  )
})

test.each(['renewBinding', 'later answer'] as const)(
  'without an answer the group reports renewalRequired, then uses %s',
  async (end) => {
    const f = await lapsedTeam()
    let answer: RecoveryBindingResult | null = null
    const renew = vi.fn(async () => answer)
    const device = await f.own.open({ controllers: { renew } })
    const group = groupOf(device, f.groupID)
    await active(group)
    await group.recover().catch(() => {})
    expect(group.health().recovery).toBe('renewalRequired')
    if (end === 'renewBinding') await group.renewBinding(f.binding)
    else answer = f.binding
    expect(await group.recover()).toMatchObject({ advanced: true })
    expect(group.health().recovery).toBe('idle')
  },
)

test.each([true, false])(
  'a delegated grant from the callback follows directGrantsOnly=%s',
  async (directGrantsOnly) => {
    const f = await lapsedTeam(directGrantsOnly)
    const binding = await f.bindingFor({ member: f.own, kind: 'delegated', expires: f.now + 7200 })
    const device = await f.own.open({ controllers: { renew: async () => binding } })
    const group = groupOf(device, f.groupID)
    await active(group)
    const result = await group.recover().catch(() => ({ advanced: false }))
    expect(result.advanced).toBe(!directGrantsOnly)
    expect(group.health().recovery).toBe(directGrantsOnly ? 'renewalRequired' : 'idle')
  },
)

test('groups without a controller never call the renewal callback', async () => {
  const f = await createTeam({ creatorManaged: false })
  await f.creator.device.dispose()
  const renew = vi.fn(async () => null)
  const device = await f.creator.open({ controllers: { renew } })
  const group = groupOf(device, f.groupID)
  await active(group)
  expect(await group.recover()).toMatchObject({ advanced: true })
  expect(renew).not.toHaveBeenCalled()
})
