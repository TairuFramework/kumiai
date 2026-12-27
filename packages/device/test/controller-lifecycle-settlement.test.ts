import { HubClientErrors } from '@kumiai/hub-client'
import type { HubPublishParams } from '@kumiai/hub-tunnel'
import type { GroupPeerCommitParams } from '@kumiai/rpc'
import { createRuntime } from '@sozai/runtime'
import { expect, test } from 'vitest'

import type { DeviceCommitNotice } from '../src/commit-journal.js'
import { createDeviceGroupCommits } from '../src/commits.js'
import { createDeviceGroupRegistry } from '../src/group-registry.js'
import { createControllerTeam } from './fixtures/controller-team.js'
import { active, groupOf, waitFor } from './fixtures/team.js'

async function parked(operation: 'revoke' | 'applyReset') {
  const f = await createControllerTeam({ kinds: ['membership', 'membership'], managers: true })
  const own = f.members[0]
  const initial = f.groups[0]
  const prior = f.devices[0]
  if (own == null || initial == null || prior == null) throw new Error('Missing caller')
  const knownLog = structuredClone(f.log)
  const params =
    operation === 'revoke' ? await f.removeManager(f.second) : { log: await f.resetLog(2) }
  if (operation === 'applyReset')
    await initial.renewBinding(await f.bindingFor({ member: own, kind: 'controller' }))
  await prior.dispose()
  let admissions = 0
  let captured: HubPublishParams | undefined
  f.hub.beforeCommit = async (input) => {
    captured = structuredClone(input)
    throw HubClientErrors.create('HUB_UNREACHABLE')
  }
  const device = await own.open({
    hooks: {
      admitCommit: async () => {
        if (++admissions > 1) throw HubClientErrors.create('HUB_UNREACHABLE')
      },
    },
  })
  const group = groupOf(device, f.groupID)
  const epoch = (await group.snapshot()).epoch
  await (operation === 'revoke' ? group.revoke(params) : group.applyReset(params)).catch(() => {})
  const journal = (await own.ports(f.groupID)).commitJournal
  await waitFor(async () => expect(await journal.get()).not.toBeNull())
  const entry = await journal.get()
  if (entry == null || captured == null) throw new Error('Missing stored publication')
  await device.dispose()
  f.hub.beforeCommit = async () => {}
  return { ...f, own, params, entry, captured, journal, epoch, knownLog }
}

const operations = ['revoke', 'applyReset'] as const

test.each(operations)(
  '%s keeps an unreadable stored attempt and settles an accepted one without asking',
  async (operation) => {
    const f = await parked(operation)
    let admissions = 0
    const count = f.hub.commits.length
    f.hub.down.add(f.own.did)
    const blocked = await f.own.open({
      hooks: {
        admitCommit: async () => {
          admissions++
        },
      },
    })
    await new Promise<void>((resolve) => setTimeout(resolve, 300))
    expect(admissions).toBe(0)
    expect((await f.journal.get())?.publishID).toBe(f.entry.publishID)
    expect(f.hub.commits).toHaveLength(count)
    await blocked.dispose()
    f.hub.down.delete(f.own.did)
    const lease = f.hub.lease(f.own.did)
    await lease.publish(f.captured)
    await lease.dispose()
    const restarted = await f.own.open({
      hooks: {
        admitCommit: async () => {
          admissions++
          throw new Error('consent changed after acceptance')
        },
      },
    })
    const group = groupOf(restarted, f.groupID)
    await active(group)
    expect(admissions).toBe(0)
    expect((await group.snapshot()).epoch).toBe(f.epoch + 1)
    expect((await f.own.read(f.groupID)).installedPublishID).toBe(f.entry.publishID)
    expect(f.hub.commits).toHaveLength(count + 1)
    expect(f.own.lost).toEqual([])
    expect(await f.journal.get()).toBeNull()
  },
)

test.each(operations)(
  '%s loss hook effects commit with receipt deletion and survive restart once',
  async (operation) => {
    const f = await parked(operation)
    const storage = f.own.base
    const runtime = createRuntime()
    const registry = createDeviceGroupRegistry({ storage, runtime })
    let fail = true
    const notices: Array<DeviceCommitNotice> = []
    const commits = createDeviceGroupCommits({
      device: {
        identity: f.own.identity,
        storage,
        runtime,
        protocols: {},
        handlers: () => ({}),
        hooks: {
          commitLost: async (tx, notice) => {
            expect(storage.isTransactionBound(tx)).toBe(true)
            await (await storage.device(tx)).hubs.setAddress({
              hubURL: 'lost-effect',
              address: notice.publishID,
            })
            storage.onCommit(tx, () => {
              notices.push(notice)
            })
            if (fail) throw new Error('loss effect rolled back')
          },
        },
      },
      registry,
      groupID: f.groupID,
      controlled: true,
    })
    await commits.journal.clear({ publishID: f.entry.publishID, outcome: 'lost' })
    expect((await f.own.read(f.groupID)).receipts[0]?.bodies).toEqual([])
    await expect(commits.settle()).rejects.toThrow('loss effect rolled back')
    expect(await (await storage.device(storage.base)).hubs.getAddress('lost-effect')).toBeNull()
    expect((await f.own.read(f.groupID)).receipts).toHaveLength(1)
    expect(notices).toEqual([])
    fail = false
    await commits.settle()
    expect(notices).toHaveLength(1)
    expect(notices[0]).toMatchObject({
      publishID: f.entry.publishID,
      kind: 'remove',
      droppedTokens: [],
    })
    if (operation === 'revoke')
      expect(notices[0]?.removal?.remove).toEqual('remove' in f.params ? f.params.remove : [])
    else expect(notices[0]?.reset?.generation).toBe(2)
    expect(await (await storage.device(storage.base)).hubs.getAddress('lost-effect')).toBe(
      f.entry.publishID,
    )
    expect((await f.own.read(f.groupID)).receipts).toEqual([])
    await registry.registry.dispose()
    const restarted = await f.own.open()
    await active(groupOf(restarted, f.groupID))
    expect(f.own.lost).toEqual([])
    expect(notices).toHaveLength(1)
  },
)

test.each(operations)(
  '%s is refused on restart before publishing when consent changes',
  async (operation) => {
    const f = await parked(operation)
    const count = f.hub.commits.length
    const restarted = await f.own.open({
      hooks: {
        admitCommit: async () => {
          throw new Error('consent changed')
        },
      },
    })
    const group = groupOf(restarted, f.groupID)
    await active(group)
    await waitFor(() => expect(f.own.lost).toHaveLength(1))
    expect(f.hub.commits).toHaveLength(count)
    expect((await group.snapshot()).epoch).toBe(f.epoch)
    expect(await f.journal.get()).toBeNull()
    expect((await f.journal.listRefused())[0]?.publishID).toBe(f.entry.publishID)
    await group.forget()
    expect(await f.journal.listRefused()).toEqual([])
    expect((await f.own.read(f.groupID)).receipts).toEqual([])
    expect(f.own.lost).toHaveLength(1)
  },
)

test.each(operations)(
  '%s old membership journal is cleared by rejoin and reports its loss once',
  async (operation) => {
    const f = await parked(operation)
    const helper = f.groups[1]
    if (helper == null) throw new Error('Missing inviter')
    f.hub.muted.add(f.own.did)
    f.hub.beforeFetch = async (did) => {
      if (did === f.own.did) throw HubClientErrors.create('HUB_UNREACHABLE')
    }
    const device = await f.own.open()
    await new Promise<void>((resolve) => setTimeout(resolve, 1100))
    const prior = f.bindings[0]
    if (prior == null) throw new Error('Missing membership')
    const binding = { ...prior, binding: { ...prior.binding, iat: Math.floor(Date.now() / 1000) } }
    const { request } = await device.prepareJoin({
      controller: { ...binding, controllerLog: f.knownLog },
    })
    const invite = await helper.invite(request)
    const joined = await device.join(invite)
    f.hub.beforeFetch = async () => {}
    f.hub.muted.delete(f.own.did)
    await active(joined)
    expect(await f.journal.get()).toBeNull()
    expect(await f.journal.listRefused()).toEqual([])
    expect((await f.own.read(f.groupID)).receipts).toEqual([])
    await waitFor(() => expect(f.own.lost).toHaveLength(1))
    expect(f.own.lost[0]).toMatchObject({
      kind: 'remove',
      publishID: f.entry.publishID,
      droppedTokens: [],
    })
    await device.dispose()
    const restarted = await f.own.open()
    await active(groupOf(restarted, f.groupID))
    expect(f.own.lost).toHaveLength(1)
  },
)

test('a locally empty lifecycle build still settles a stored attempt before skipping hub work', async () => {
  const f = await parked('revoke')
  const storage = f.own.base
  const runtime = createRuntime()
  const registry = createDeviceGroupRegistry({ storage, runtime })
  const notices: Array<DeviceCommitNotice> = []
  const commits = createDeviceGroupCommits({
    device: {
      identity: f.own.identity,
      storage,
      runtime,
      protocols: {},
      handlers: () => ({}),
      hooks: {
        commitLost: async (tx, notice) => {
          storage.onCommit(tx, () => {
            notices.push(notice)
          })
        },
      },
    },
    registry,
    groupID: f.groupID,
    controlled: true,
  })
  let calls = 0
  const peer = {
    catchUpCommits: async () => 'current' as const,
    releaseReenact: async () => {},
    commit: async () => {
      calls++
      await commits.journal.clear({ publishID: f.entry.publishID, outcome: 'lost' })
      return { lost: { kind: 'remove' as const, journal: f.entry.journal } }
    },
  }
  const known = (await registry.snapshot(f.groupID)).registry.controllers.get(
    f.controllerID,
  )?.recordedLog
  if (known == null) throw new Error('Missing recorded log')
  await commits.publishLog(peer, { log: known })
  expect(calls).toBe(1)
  expect(notices).toHaveLength(1)
  expect(notices[0]?.removal?.remove).toEqual('remove' in f.params ? f.params.remove : [])
  expect(await f.journal.get()).toBeNull()
  expect((await f.own.read(f.groupID)).receipts).toEqual([])
  await registry.registry.dispose()
})

test('a consent-changing race leaves the stored revoke lost on restart', async () => {
  const f = await parked('revoke')
  const helper = f.groups[1]
  if (helper == null) throw new Error('Missing helper')
  const child = await f.addMember()
  const binding = await f.bindingFor({ member: child, kind: 'management', manager: f.second })
  const joining = await child.open()
  const { request } = await joining.prepareJoin({
    controller: { ...binding, controllerLog: f.knownLog },
  })
  const joined = await joining.join(await helper.invite(request))
  await active(joined)
  const count = f.hub.commits.length
  const device = await f.own.open()
  const group = groupOf(device, f.groupID)
  await active(group)
  await waitFor(() => expect(f.own.lost).toHaveLength(1))
  expect(f.hub.commits).toHaveLength(count)
  expect((await group.snapshot()).members.map(({ id }) => id)).toContain(child.did)
  expect((await group.snapshot()).members.map(({ id }) => id)).toContain(f.second.member.did)
  expect(f.own.lost[0]).toMatchObject({
    kind: 'remove',
    publishID: f.entry.publishID,
    droppedTokens: [],
    removal: { remove: 'remove' in f.params ? f.params.remove : [] },
  })
  expect(await f.journal.get()).toBeNull()
  await expect(group.revoke(f.params)).rejects.toMatchObject({
    reason: 'UNEXPECTED_REMOVALS',
    dids: [child.did],
  })
  expect(f.hub.commits).toHaveLength(count)
  await device.dispose()
  const restarted = await f.own.open()
  await active(groupOf(restarted, f.groupID))
  expect(f.own.lost).toHaveLength(1)
})

test('a failed no-op storage check falls back to the normal commit path', async () => {
  const f = await createControllerTeam({ kinds: ['membership'], managers: true })
  const member = f.members[0]
  const device = f.devices[0]
  if (member == null || device == null) throw new Error('Missing caller')
  await device.dispose()
  const base = member.base
  let failed = false
  const storage = {
    ...base,
    group: async (scope: typeof base.base, groupID: string) => {
      const ports = await base.group(scope, groupID)
      return {
        ...ports,
        recoveryJournal: {
          ...ports.recoveryJournal,
          getIntent: async () => {
            if (!failed) {
              failed = true
              throw new Error('preview read unavailable')
            }
            return ports.recoveryJournal.getIntent()
          },
        },
      }
    },
  }
  const runtime = createRuntime()
  const registry = createDeviceGroupRegistry({ storage, runtime })
  const commits = createDeviceGroupCommits({
    device: { identity: member.identity, storage, runtime, protocols: {}, handlers: () => ({}) },
    registry,
    groupID: f.groupID,
    controlled: true,
  })
  let calls = 0
  const peer = {
    catchUpCommits: async () => 'current' as const,
    releaseReenact: async () => {},
    commit: async ({ build }: GroupPeerCommitParams) => {
      calls++
      expect(await build()).toBeNull()
      return {}
    },
  }
  try {
    await commits.publishLog(peer, { log: f.log })
    expect(failed).toBe(true)
    expect(calls).toBe(1)
  } finally {
    await registry.registry.dispose()
  }
})
