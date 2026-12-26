import { createCrashingStorage } from '@kumiai/device-testing'
import { signLedgerEntry } from '@kumiai/mls'
import { expect, test, vi } from 'vitest'

import type { CreateDeviceGroupParams } from '../src/device-types.js'
import { DeviceErrors } from '../src/error-registry.js'
import { controllerFixture } from './fixtures/controller-team.js'
import { active, teamURL } from './fixtures/team.js'

test.each(['controller', 'management', 'membership'] as const)(
  'creates a controller group with each kind of binding: %s',
  async (kind) => {
    const f = await controllerFixture()
    const member = await f.addMember()
    const controller = {
      ...(await f.bindingFor({ member, kind })),
      log: f.log,
      leafLifetime: 7200,
      trustedGrantLifetime: 14400,
    }
    const device = await member.open()
    for (const withHub of [false, true]) {
      const group = await device.createGroup({
        ...(withHub ? { hub: teamURL } : {}),
        anchored: false,
        controller,
      })
      await active(group)
      const snapshot = await group.snapshot()
      expect(snapshot.anchor).toMatchObject({
        controller: f.controllerID,
        directGrantsOnly: true,
        leafLifetime: 7200,
        trustedGrantLifetime: 14400,
      })
      expect((await member.handle(group.id)).bindingOfDID(member.did)).toMatchObject({
        controller: f.controllerID,
        head: controller.binding.head,
        ...(controller.binding.member == null
          ? { capabilityDigest: controller.binding.capabilityDigest }
          : { member: controller.binding.member, iat: controller.binding.iat }),
      })
      expect(snapshot.bindings.get(member.did)).toMatchObject({ controller: f.controllerID })
    }
  },
)

test('a delegated grant is refused by default and accepted with directGrantsOnly false', async () => {
  const f = await controllerFixture()
  const member = await f.addMember()
  const device = await member.open()
  const controller = { ...(await f.bindingFor({ member, kind: 'delegated' })), log: f.log }
  await expect(device.createGroup({ controller })).rejects.toThrow('chain-depth')
  expect(await (await member.base.device(member.base.base)).groups.list()).toEqual([])
  const group = await device.createGroup({ controller: { ...controller, directGrantsOnly: false } })
  expect((await group.snapshot()).anchor?.directGrantsOnly).toBeUndefined()
})

test.each(['creatorManaged', 'anchored', 'resolver', 'log'] as const)(
  'invalid parameters touch neither storage nor hub: %s',
  async (kind) => {
    const f = await controllerFixture()
    const member = await f.addMember()
    const controller = { ...(await f.bindingFor({ member, kind: 'controller' })), log: f.log }
    const storage = { ...member.base }
    if (kind === 'resolver') storage.resolveControllerChain = undefined
    const device = await member.open({ storage })
    const reads = vi.spyOn(storage, 'device')
    const groupReads = vi.spyOn(storage, 'group')
    const leases = vi.spyOn(f.hub, 'lease')
    const input = {
      groupID: 'invalid-controller',
      hub: teamURL,
      anchored: kind === 'anchored' ? undefined : false,
      controller: kind === 'log' ? { ...controller, log: undefined } : controller,
      ...(kind === 'creatorManaged' ? { creatorManaged: true } : {}),
    } as CreateDeviceGroupParams
    const error =
      kind === 'resolver'
        ? 'CONTROLLER_CHAINS_MISSING'
        : kind === 'log'
          ? 'CONTROLLER_LOG_MISSING'
          : 'GROUP_OPERATION_UNSUPPORTED'
    const failure = await device.createGroup(input).then(
      () => null,
      (error: unknown) => error,
    )
    expect(DeviceErrors.isDirect(failure, error)).toBe(true)
    expect(reads).not.toHaveBeenCalled()
    expect(groupReads).not.toHaveBeenCalled()
    expect(leases).not.toHaveBeenCalled()
  },
)

test('ledgerEntries are committed with the creation and a refused entry creates nothing', async () => {
  const f = await controllerFixture()
  const member = await f.addMember()
  const device = await member.open()
  const controller = { ...(await f.bindingFor({ member, kind: 'controller' })), log: f.log }
  const token = await signLedgerEntry({
    identity: member.identity,
    entry: { groupID: 'created', type: 'app', subject: member.did, value: 'initial' },
  })
  const group = await device.createGroup({
    groupID: 'created',
    controller,
    ledgerEntries: async () => [token],
  })
  expect((await group.snapshot()).ledger.map(({ token }) => token)).toContain(token)
  await expect(
    device.createGroup({ groupID: 'refused', controller, ledgerEntries: async () => [token] }),
  ).rejects.toThrow()
  expect(await (await member.base.device(member.base.base)).groups.get('refused')).toBeNull()
  expect(await (await member.base.store(member.base.base)).get('refused')).toBeUndefined()
})

test('a crash at every write creates the group once or not at all', async () => {
  const f = await controllerFixture()
  for (let boundary = 1; ; boundary++) {
    const member = await f.addMember()
    const controller = { ...(await f.bindingFor({ member, kind: 'membership' })), log: f.log }
    const crash = createCrashingStorage(member.base)
    const storage = { ...crash.storage, resolveControllerChain: member.base.resolveControllerChain }
    const device = await member.open({ storage })
    crash.crashAfter(boundary)
    const result = await device.createGroup({ groupID: 'crash-create', controller }).then(
      () => true,
      () => false,
    )
    await device.dispose().catch(() => {})
    const record = await (await member.base.device(member.base.base)).groups.get('crash-create')
    const row = await (await member.base.store(member.base.base)).get('crash-create')
    expect(record == null).toBe(row == null)
    const restarted = await member.open()
    if (record != null) {
      expect(restarted.groups()).toHaveLength(1)
      expect((await restarted.group('crash-create')?.snapshot())?.anchor?.controller).toBe(
        f.controllerID,
      )
    } else expect(restarted.groups()).toEqual([])
    await restarted.dispose()
    if (result) {
      expect(boundary).toBeGreaterThan(1)
      break
    }
  }
}, 120_000)

test('controller creation resolves chains on the base scope before its transaction', async () => {
  const f = await controllerFixture()
  const member = await f.addMember()
  const controller = { ...(await f.bindingFor({ member, kind: 'controller' })), log: f.log }
  let transaction = false
  let opened = false
  const resolve = vi.fn(member.base.resolveControllerChain)
  const storage = {
    ...member.base,
    resolveControllerChain: (scope: typeof member.base.base) => {
      expect(scope).toBe(member.base.base)
      expect(transaction).toBe(false)
      return resolve(scope)
    },
    withTransaction: async <TValue>(
      scope: typeof member.base.base,
      fn: (tx: typeof member.base.base) => Promise<TValue>,
    ): Promise<TValue> => {
      opened = true
      transaction = true
      try {
        return await member.base.withTransaction(scope, fn)
      } finally {
        transaction = false
      }
    },
  }
  const device = await member.open({ storage })
  opened = false
  await device.createGroup({ controller })
  expect(resolve).toHaveBeenCalled()
  expect(opened).toBe(true)
})

test('a refused local binding leaves a store ID that a valid retry reuses', async () => {
  const f = await controllerFixture()
  const member = await f.addMember()
  const device = await member.open()
  const groupID = 'refused-local-binding'
  const refused = { ...(await f.bindingFor({ member, kind: 'delegated' })), log: f.log }
  await expect(device.createGroup({ groupID, controller: refused })).rejects.toThrow('chain-depth')
  expect(await (await member.base.device(member.base.base)).groups.get(groupID)).toBeNull()
  expect(await (await member.base.store(member.base.base)).get(groupID)).toBeUndefined()
  const storeID = await (await member.ports(groupID)).localLog.storeID()
  await device.dispose()
  const restarted = await member.open()
  const controller = { ...(await f.bindingFor({ member, kind: 'controller' })), log: f.log }
  const group = await restarted.createGroup({ groupID, controller })
  await active(group)
  expect((await member.read(groupID)).source?.logSource).toBe(`loopback:${storeID}`)
  expect(await group.catchUp()).toBe('current')
})
