import { digestOf } from '@kokuin/controller'
import { normalizeDID } from '@kokuin/token'
import { HubClientErrors } from '@kumiai/hub-client'
import type { HubPublishParams } from '@kumiai/hub-tunnel'
import { attestTreeTime, isRemovedManager, removalEvidence } from '@kumiai/mls'
import type { MemoryScope } from '@kumiai/mls-rpc-testing'
import { expect, test, vi } from 'vitest'

import type { DeviceCommitNotice } from '../src/commit-journal.js'
import { UnexpectedRemovalsError } from '../src/errors.js'
import { createControllerTeam } from './fixtures/controller-team.js'
import { active, createTeam, groupOf, together, waitFor } from './fixtures/team.js'

async function fixture(dependent = 'management' as 'controller' | 'management') {
  const f = await createControllerTeam({
    kinds: ['membership', 'membership', dependent],
    managers: true,
  })
  const desktop = f.members[0]
  const phone = f.members[1]
  const child = f.members[2]
  const phoneDevice = f.devices[1]
  const phoneGroup = f.groups[1]
  const childGroup = f.groups[2]
  if (
    desktop == null ||
    phone == null ||
    child == null ||
    phoneDevice == null ||
    phoneGroup == null ||
    childGroup == null
  )
    throw new Error('Missing members')
  return { ...f, desktop, phone, child, phoneDevice, phoneGroup, childGroup }
}

test('the phone removes the lost desktop, keeps its dependents and adds a new desktop', async () => {
  const f = await fixture()
  const targets = await f.phoneGroup.dependentsOf(f.first.add)
  const leafKey = targets.find(({ did }) => did === f.child.did)?.leafKey
  expect(leafKey).toBeDefined()
  const survivor = await f.bindingFor({ member: f.child, kind: 'management', manager: f.second })
  const params = await f.removeManager()
  await expect(
    f.phoneGroup.revoke({ ...params, survivors: survivor.capabilityTokens }),
  ).resolves.toBe('revoked')
  await together(f.phoneGroup, f.childGroup)
  for (const group of [f.phoneGroup, f.childGroup]) {
    const snapshot = await group.snapshot()
    expect(snapshot.members.map(({ id }) => id)).not.toContain(f.desktop.did)
    expect(snapshot.bindings.get(f.child.did)?.leafKey).toEqual(leafKey)
    expect(
      await isRemovedManager({
        registry: snapshot.registry,
        controller: f.controllerID,
        did: f.desktop.did,
      }),
    ).toBe(true)
  }
  const replacement = await f.addMember()
  const binding = await f.bindingFor({ member: replacement, kind: 'membership' })
  const device = await replacement.open()
  const { request } = await device.prepareJoin({ controller: { ...binding, controllerLog: f.log } })
  const joined = await device.join(await f.phoneGroup.invite(request, { controllerLog: f.log }))
  await together(f.phoneGroup, f.childGroup, joined)
  expect((await joined.snapshot()).members.map(({ id }) => id)).toContain(replacement.did)
})

test('a dependent appearing after listing requires fresh consent before admission', async () => {
  const f = await fixture('controller')
  expect((await f.phoneGroup.dependentsOf(f.first.add)).map(({ did }) => did)).not.toContain(
    f.child.did,
  )
  await f.childGroup.renewBinding(await f.bindingFor({ member: f.child, kind: 'management' }))
  await together(...f.groups)
  await f.phoneDevice.dispose()
  const admitCommit = vi.fn()
  const group = groupOf(await f.phone.open({ hooks: { admitCommit } }), f.groupID)
  const params = await f.removeManager()
  const count = f.hub.commits.length
  await expect(group.revoke(params)).rejects.toMatchObject({
    reason: 'UNEXPECTED_REMOVALS',
    dids: [f.child.did],
  })
  expect(admitCommit).not.toHaveBeenCalled()
  expect(await (await f.phone.ports(f.groupID)).commitJournal.get()).toBeNull()
  expect(f.hub.commits).toHaveLength(count)
  await expect(group.revoke({ ...params, alsoRemove: [f.child.identity.longForm] })).resolves.toBe(
    'revoked',
  )
})

test('a dependent appearing after HEAD_MISMATCH requires fresh consent', async () => {
  const f = await fixture('controller')
  const binding = await f.bindingFor({ member: f.child, kind: 'management' })
  const params = await f.removeManager()
  const count = f.hub.commits.length
  let races = 0
  f.hub.beforeCommit = async () => {
    f.hub.beforeCommit = async () => {}
    races++
    await f.childGroup.renewBinding(binding)
  }
  await expect(f.phoneGroup.revoke(params)).rejects.toMatchObject({
    reason: 'UNEXPECTED_REMOVALS',
    dids: [f.child.did],
  })
  expect(races).toBe(1)
  expect(f.hub.commits).toHaveLength(count + 1)
  expect((await f.phoneGroup.snapshot()).members.map(({ id }) => id)).toContain(f.desktop.did)
  expect(await (await f.phone.ports(f.groupID)).commitJournal.get()).toBeNull()
})

test.each([false, true])(
  'unnamed proof removals require consent even without a leaf: present=%s',
  async (present) => {
    const f = await fixture('controller')
    const extra = present ? await f.addManager(f.child) : await f.addManager(await f.addMember())
    if (present) await f.phoneGroup.publishLog({ log: structuredClone(f.log) })
    const first = await f.removeManager()
    const params = await f.removeManager(extra)
    const count = f.hub.commits.length
    await expect(f.phoneGroup.revoke(first)).resolves.toBe('revoked')
    const afterFirst = f.hub.commits.length
    await expect(f.phoneGroup.revoke({ ...params, remove: first.remove })).rejects.toMatchObject({
      reason: 'UNEXPECTED_REMOVALS',
      dids: [extra.member.did],
    })
    expect(f.hub.commits).toHaveLength(afterFirst)
    await expect(
      f.phoneGroup.revoke({ log: params.log, alsoRemove: [extra.member.did] }),
    ).resolves.toBe('revoked')
    expect(f.hub.commits).toHaveLength(count + 2)
    const projection = (await f.phoneGroup.snapshot()).registry.controllers.get(f.controllerID)
    expect(projection?.removedMembers.has(extra.add)).toBe(true)
  },
)

test('alsoRemove provides consent without authorising an unproved removal', async () => {
  const f = await fixture('controller')
  const params = await f.removeManager()
  await f.phoneGroup.revoke({ ...params, alsoRemove: [f.child.did] })
  expect((await f.phoneGroup.snapshot()).members.map(({ id }) => id)).toContain(f.child.did)
  await expect(
    f.phoneGroup.revoke({
      log: f.log,
      remove: [{ did: f.child.did, add: f.second.add }],
      alsoRemove: [f.child.did],
    }),
  ).rejects.toMatchObject({ reason: 'REVOKE_PROOF_INVALID', detail: 'no-rev' })
})

test('an already revoked request publishes nothing and does not ask admission', async () => {
  const f = await fixture('controller')
  const params = await f.removeManager()
  await f.phoneGroup.revoke(params)
  await f.phoneDevice.dispose()
  const admitCommit = vi.fn()
  const group = groupOf(await f.phone.open({ hooks: { admitCommit } }), f.groupID)
  await active(group)
  const count = f.hub.commits.length
  await expect(group.revoke(params)).resolves.toBe('already-revoked')
  expect(admitCommit).not.toHaveBeenCalled()
  expect(f.hub.commits).toHaveLength(count)
})

test('a self-affected revoke is refused before storing', async () => {
  const f = await fixture('controller')
  const params = await f.removeManager(f.second)
  await expect(f.phoneGroup.revoke(params)).rejects.toMatchObject({ reason: 'COMMIT_DENIED' })
  expect(await (await f.phone.ports(f.groupID)).commitJournal.get()).toBeNull()
})

test.each(['controller', 'delegated'] as const)(
  'a %s survivor is refused before storing',
  async (kind) => {
    const f = await fixture()
    const params = await f.removeManager()
    const survivor = await f.bindingFor({ member: f.child, kind })
    await expect(
      f.phoneGroup.revoke({ ...params, survivors: survivor.capabilityTokens }),
    ).rejects.toMatchObject({ reason: 'LEAF_BINDING_INVALID', detail: 'issuer-mismatch' })
    expect(await (await f.phone.ports(f.groupID)).commitJournal.get()).toBeNull()
  },
)

test('a lapsed survivor keeps its leaf and renews afterwards', async () => {
  const f = await fixture()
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
  const key = (await f.childGroup.snapshot()).bindings.get(f.child.did)?.leafKey
  const survivor = await f.bindingFor({
    member: f.child,
    kind: 'management',
    manager: f.second,
    expires: now + 8000,
  })
  await f.phoneGroup.revoke({ ...(await f.removeManager()), survivors: survivor.capabilityTokens })
  await together(f.phoneGroup, f.childGroup)
  expect((await f.childGroup.snapshot()).bindings.get(f.child.did)?.leafKey).toEqual(key)
  await f.childGroup.renewBinding(survivor)
  await together(f.phoneGroup, f.childGroup)
})

test('revoke copies its inputs and admission receives detached requested targets', async () => {
  const f = await fixture('controller')
  await f.phoneDevice.dispose()
  const params = await f.removeManager()
  const removal = { deny: [], remove: structuredClone(params.remove), alsoRemove: [] }
  const admitCommit = vi.fn(async (_tx: MemoryScope, notice: DeviceCommitNotice) => {
    expect(notice).toMatchObject({ kind: 'remove', removal })
    if (notice.removal == null) throw new Error('Missing removal')
    notice.removal.remove.length = 0
  })
  const group = groupOf(await f.phone.open({ hooks: { admitCommit } }), f.groupID)
  const pending = group.revoke(params)
  params.log.events.length = 0
  params.remove.length = 0
  await expect(pending).resolves.toBe('revoked')
  expect(admitCommit).toHaveBeenCalledTimes(1)
})

test('revoke refuses ordinary groups and missing log inputs before storing', async () => {
  const f = await createTeam({ creatorManaged: false })
  await expect(f.member.group.revoke({ log: { chain: [], events: [] } })).rejects.toMatchObject({
    reason: 'GROUP_OPERATION_UNSUPPORTED',
  })
  const c = await fixture()
  await expect(c.phoneGroup.revoke(undefined as never)).rejects.toMatchObject({
    reason: 'CONTROLLER_LOG_MISSING',
  })
})

test('unexpected removal errors normalise and detach their DID list', () => {
  const dids = ['did:key:z6MkiTBz1yC3BN5jUJPPiU7nSZy7itxg7jfiQDRJzNUwAcji', 'z', 'z']
  const bans = [...dids]
  const error = new UnexpectedRemovalsError({ dids, bans })
  const expected = [...new Set(dids.map(normalizeDID))].sort()
  dids.length = 0
  bans.length = 0
  expect(error).toMatchObject({
    reason: 'UNEXPECTED_REMOVALS',
    data: { dids: expected, bans: expected },
  })
  error.dids.length = 0
  expect(error.dids).toEqual(expected)
  error.bans.length = 0
  expect(error.bans).toEqual(expected)
})

test('removal evidence supplies a proof that settlement no longer contains', async () => {
  const f = await fixture('controller')
  const extra = await f.addManager(await f.addMember())
  const params = await f.removeManager(extra)
  const rmv = params.log.events.at(-1)
  if (rmv == null) throw new Error('Missing removal')
  const evidence = await removalEvidence({
    controller: f.controllerID,
    log: params.log,
    rmv: digestOf(rmv.event),
  })
  if (evidence == null) throw new Error('Missing evidence')
  const log = await f.settleLog([extra.add])
  await expect(f.phoneGroup.revoke({ log, remove: params.remove })).rejects.toMatchObject({
    reason: 'REVOKE_PROOF_INVALID',
    detail: 'no-rev',
  })
  await expect(
    f.phoneGroup.revoke({ log, remove: params.remove, evidence: [evidence] }),
  ).resolves.toBe('revoked')
  expect(
    (await f.phoneGroup.snapshot()).registry.controllers
      .get(f.controllerID)
      ?.removedMembers.has(extra.add),
  ).toBe(true)
})

test.each([false, true])(
  'a refused revoke reports offline targets once and accepts a late publication: restart=%s',
  async (restart) => {
    const f = await fixture('controller')
    const offline = await f.addManager(await f.addMember())
    const first = await f.removeManager()
    const params = await f.removeManager(offline)
    params.remove.push(...first.remove)
    await f.phoneDevice.dispose()
    let admissions = 0
    let captured: HubPublishParams | undefined
    const refusal = new Error('app now wants to keep these devices')
    const open = () =>
      f.phone.open({
        hooks: {
          admitCommit: async () => {
            if (++admissions > 1) throw refusal
          },
        },
      })
    let device = await open()
    let group = groupOf(device, f.groupID)
    const count = f.hub.commits.length
    f.hub.beforeCommit = async (input) => {
      captured = structuredClone(input)
      throw HubClientErrors.create('HUB_UNREACHABLE')
    }
    await group.revoke(params).catch(() => {})
    await waitFor(() => expect(f.phone.lost).toHaveLength(1))
    expect(f.phone.lost[0]).toMatchObject({
      kind: 'remove',
      removal: { deny: [], remove: params.remove, alsoRemove: [] },
      droppedTokens: [],
    })
    expect(f.phone.lost[0]?.removed).not.toContain(offline.member.did)
    expect(f.hub.commits).toHaveLength(count)
    const journal = (await f.phone.ports(f.groupID)).commitJournal
    const retained = await journal.listRefused()
    expect(retained).toHaveLength(1)
    expect(retained[0]?.replay).toBe(false)
    if (restart) {
      await device.dispose()
      device = await open()
      group = groupOf(device, f.groupID)
    }
    f.hub.beforeCommit = async () => {}
    await expect(
      group.revoke({ log: params.log, remove: [{ did: offline.member.did, add: offline.add }] }),
    ).rejects.toMatchObject({
      reason: 'UNEXPECTED_REMOVALS',
      dids: [f.desktop.did],
    })
    if (captured == null) throw new Error('Missing publication')
    const lease = f.hub.lease(f.phone.did)
    try {
      await lease.publish(captured)
    } finally {
      await lease.dispose()
    }
    await group.catchUp()
    await waitFor(async () => {
      const state = await group.snapshot()
      expect(state.members.map(({ id }) => id)).not.toContain(f.desktop.did)
      expect(state.registry.controllers.get(f.controllerID)?.removedMembers.has(offline.add)).toBe(
        true,
      )
    })
    expect(f.phone.lost).toHaveLength(1)
    expect(f.hub.commits).toHaveLength(count + 1)
    expect(await journal.listRefused()).toEqual([])
    await device.dispose()
    group = groupOf(await open(), f.groupID)
    await active(group)
    expect(f.phone.lost).toHaveLength(1)
    expect((await group.snapshot()).members.map(({ id }) => id)).not.toContain(f.desktop.did)
  },
  60_000,
)

test('a winning duplicate revoke resolves without another publication', async () => {
  const f = await fixture('controller')
  const params = await f.removeManager()
  const count = f.hub.commits.length
  f.hub.beforeCommit = async () => {
    f.hub.beforeCommit = async () => {}
    await f.childGroup.revoke(params)
  }
  await expect(f.phoneGroup.revoke(params)).resolves.toBe('already-revoked')
  expect(f.hub.commits).toHaveLength(count + 1)
  expect(f.phone.lost).toEqual([])
})

test('refusing revoke admission leaves no journal or publication', async () => {
  const f = await fixture('controller')
  await f.phoneDevice.dispose()
  const error = new Error('removal consent withdrawn')
  const admitCommit = vi.fn(async () => {
    throw error
  })
  const group = groupOf(await f.phone.open({ hooks: { admitCommit } }), f.groupID)
  const count = f.hub.commits.length
  await expect(group.revoke(await f.removeManager())).rejects.toBe(error)
  expect(admitCommit).toHaveBeenCalledTimes(1)
  expect(f.hub.commits).toHaveLength(count)
  expect(await (await f.phone.ports(f.groupID)).commitJournal.get()).toBeNull()
})

test('a lost stored revoke after restart reports requested targets once', async () => {
  const f = await fixture('controller')
  const params = await f.removeManager()
  await f.phoneDevice.dispose()
  let admissions = 0
  let device = await f.phone.open({
    hooks: {
      admitCommit: async () => {
        if (++admissions > 1) throw HubClientErrors.create('HUB_UNREACHABLE')
      },
    },
  })
  const group = groupOf(device, f.groupID)
  f.hub.beforeCommit = async () => {
    throw HubClientErrors.create('HUB_UNREACHABLE')
  }
  await group.revoke(params).catch(() => {})
  const journal = (await f.phone.ports(f.groupID)).commitJournal
  await waitFor(async () => expect(await journal.get()).not.toBeNull())
  const entry = await journal.get()
  expect(entry?.replay).toBe(false)
  await device.dispose()
  f.hub.beforeCommit = async () => {}
  await f.childGroup.renewBinding(await f.bindingFor({ member: f.child, kind: 'controller' }))
  const count = f.hub.commits.length
  device = await f.phone.open()
  await active(groupOf(device, f.groupID))
  await waitFor(() => expect(f.phone.lost).toHaveLength(1))
  expect(f.phone.lost[0]).toMatchObject({
    publishID: entry?.publishID,
    kind: 'remove',
    removal: { deny: [], remove: params.remove, alsoRemove: [] },
    droppedTokens: [],
  })
  expect(f.hub.commits).toHaveLength(count)
  await device.dispose()
  device = await f.phone.open()
  await active(groupOf(device, f.groupID))
  expect(f.phone.lost).toHaveLength(1)
})

test('an effect-free log belongs in publishLog instead of an empty revoke', async () => {
  const f = await fixture('controller')
  const { log } = await f.extendLog()
  const count = f.hub.commits.length
  await expect(f.phoneGroup.revoke({ log })).rejects.toMatchObject({
    reason: 'REVOKE_PROOF_INVALID',
    detail: 'no-rev',
  })
  expect(f.hub.commits).toHaveLength(count)
})

test.each([false, true])('removal consent never accepts a ban: present=%s', async (present) => {
  const f = await fixture('controller')
  const target = present ? f.first : await f.addManager(await f.addMember())
  const params = await f.removeManager(target)
  const log = await f.denyMember(target.member.did)
  const count = f.hub.commits.length
  for (const consent of [{ remove: params.remove }, { alsoRemove: [target.member.did] }]) {
    await expect(f.phoneGroup.revoke({ log, ...consent })).rejects.toMatchObject({
      reason: 'UNEXPECTED_REMOVALS',
      dids: [target.member.did],
      bans: [target.member.did],
    })
    expect(f.hub.commits).toHaveLength(count)
    expect(await (await f.phone.ports(f.groupID)).commitJournal.get()).toBeNull()
  }
  await expect(
    f.phoneGroup.revoke({ log, remove: params.remove, deny: [target.member.identity.longForm] }),
  ).resolves.toBe('revoked')
  expect((await f.phoneGroup.snapshot()).terminalRevokedDIDs.has(target.member.did)).toBe(true)
  await expect(f.phoneGroup.revoke({ log })).resolves.toBe('already-revoked')
})

test('removing an older add does not consent to removing a newer add of the same DID', async () => {
  const f = await fixture('controller')
  const old = await f.removeManager()
  const newer = await f.addManager(f.desktop)
  const params = await f.removeManager(newer)
  await expect(f.phoneGroup.revoke({ log: params.log, remove: old.remove })).rejects.toMatchObject({
    reason: 'UNEXPECTED_REMOVALS',
    dids: [f.desktop.did],
    bans: [],
  })
  await expect(f.phoneGroup.revoke({ log: params.log, alsoRemove: [f.desktop.did] })).resolves.toBe(
    'revoked',
  )
  await expect(f.phoneGroup.revoke({ log: params.log })).resolves.toBe('already-revoked')
})

test('consent with an offline ban is checked again after a race changes dependent leaves', async () => {
  const f = await fixture('controller')
  const binding = await f.bindingFor({ member: f.child, kind: 'management' })
  const banned = await f.addMember()
  const removal = await f.removeManager()
  const params = { ...removal, log: await f.denyMember(banned.did), deny: [banned.did] }
  const count = f.hub.commits.length
  f.hub.beforeCommit = async () => {
    f.hub.beforeCommit = async () => {}
    await f.childGroup.renewBinding(binding)
  }
  await expect(f.phoneGroup.revoke(params)).rejects.toMatchObject({
    reason: 'UNEXPECTED_REMOVALS',
    dids: [f.child.did],
    bans: [],
  })
  expect(f.hub.commits).toHaveLength(count + 1)
  expect(await (await f.phone.ports(f.groupID)).commitJournal.get()).toBeNull()
})

test('a known log does not count as revoked while a device named in alsoRemove is still a member', async () => {
  const f = await createControllerTeam({ kinds: ['membership', 'management'], managers: true })
  const group = f.groups[0]
  const dependent = f.members[1]
  if (group == null || dependent == null) throw new Error('Missing member')
  await expect(group.revoke({ log: f.log, alsoRemove: [dependent.did] })).rejects.toMatchObject({
    reason: 'REVOKE_PROOF_INVALID',
    detail: 'no-rev',
  })
  await expect(group.revoke({ log: f.log })).resolves.toBe('already-revoked')
})
