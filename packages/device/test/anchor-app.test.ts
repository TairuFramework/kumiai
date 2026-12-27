import { createCrashingStorage } from '@kumiai/device-testing'
import { MLSErrors } from '@kumiai/mls'
import type { JSONValue } from '@sozai/json'
import { expect, test, vi } from 'vitest'

import { controllerFixture } from './fixtures/controller-team.js'
import { setup } from './fixtures/hub.js'
import { createUnconfirmedStorage } from './fixtures/unconfirmed-storage.js'

test('anchorApp reaches ordinary, creator-managed and controller groups', async () => {
  const f = await controllerFixture()
  const member = await f.addMember()
  const device = await member.open()
  const controller = { ...(await f.bindingFor({ member, kind: 'controller' })), log: f.log }
  for (const options of [{}, { creatorManaged: true as const }, { controller }]) {
    const anchorApp = { nested: ['original'] }
    const creating = device.createGroup({ ...options, anchorApp })
    anchorApp.nested[0] = 'changed'
    const group = await creating
    expect((await group.snapshot()).anchor?.app).toEqual({ nested: ['original'] })
    expect((await member.handle(group.id)).anchor.app).toEqual({ nested: ['original'] })
  }
})

test('invalid anchorApp touches neither hub nor group storage', async () => {
  const f = await controllerFixture()
  const member = await f.addMember()
  const device = await member.open()
  const reads = vi.spyOn(member.base, 'device')
  const groups = vi.spyOn(member.base, 'group')
  const leases = vi.spyOn(f.hub, 'lease')
  for (const anchorApp of [Number.NaN, new Date(), new Array(1), { nested: undefined }]) {
    await expect(
      device.createGroup({
        groupID: 'invalid-app',
        hub: 'https://team.example/',
        anchorApp: anchorApp as JSONValue,
      }),
    ).rejects.toSatisfy((error: unknown) => MLSErrors.isDirect(error, 'ANCHOR_APP_INVALID'))
  }
  expect(reads).not.toHaveBeenCalled()
  expect(groups).not.toHaveBeenCalled()
  expect(leases).not.toHaveBeenCalled()
})

test('appData is independent of anchorApp', async () => {
  const joined = vi.fn(async () => {})
  const f = await setup({ hooks: { joined } })
  const { device } = await f.open()
  const appData = new Uint8Array([1, 2, 3])
  const group = await device.createGroup({ anchorApp: { immutable: true }, appData })
  expect((await group.snapshot()).anchor?.app).toEqual({ immutable: true })
  expect(joined).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ appData }))
})

test('a crash at every creation write keeps the original app or no group', async () => {
  const f = await controllerFixture()
  for (let boundary = 1; ; boundary++) {
    const member = await f.addMember()
    const crash = createCrashingStorage(member.base)
    const device = await member.open({ storage: crash.storage })
    crash.crashAfter(boundary)
    const succeeded = await device
      .createGroup({ groupID: 'crash-app', anchorApp: { original: true } })
      .then(
        () => true,
        () => false,
      )
    await device.dispose().catch(() => {})
    const record = await (await member.base.device(member.base.base)).groups.get('crash-app')
    const row = await (await member.base.store(member.base.base)).get('crash-app')
    expect(record == null).toBe(row == null)
    const restarted = await member.open()
    if (record != null)
      expect((await restarted.group('crash-app')?.snapshot())?.anchor?.app).toEqual({
        original: true,
      })
    else expect(restarted.groups()).toEqual([])
    await restarted.dispose()
    if (succeeded) break
  }
}, 120_000)

test('a rejected joined hook rolls creation metadata back', async () => {
  const f = await controllerFixture()
  const member = await f.addMember()
  const device = await member.open({
    hooks: {
      joined: async () => {
        throw new Error('joined refused')
      },
    },
  })
  await expect(
    device.createGroup({ groupID: 'hook-app', anchorApp: { original: true } }),
  ).rejects.toThrow('joined refused')
  expect(await (await member.base.device(member.base.base)).groups.get('hook-app')).toBeNull()
  expect(await (await member.base.store(member.base.base)).get('hook-app')).toBeUndefined()
})

test('unknown creation outcomes restore exactly the original metadata', async () => {
  const f = await controllerFixture()
  const member = await f.addMember()
  const uncertain = createUnconfirmedStorage(member.base)
  const device = await member.open({ storage: uncertain.storage })
  uncertain.failCommit('applied', new Error('reply lost'))
  await expect(
    device.createGroup({ groupID: 'uncertain-app', anchorApp: { original: [true, null] } }),
  ).rejects.toThrow('reply lost')
  expect(uncertain.faultReached()).toBe(true)
  await device.dispose()
  const restarted = await member.open()
  expect((await restarted.group('uncertain-app')?.snapshot())?.anchor?.app).toEqual({
    original: [true, null],
  })
})
