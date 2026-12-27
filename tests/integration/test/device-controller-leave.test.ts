import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import { attestTreeTime, signLedgerEntry } from '@kumiai/mls'
import { afterEach, expect, test, vi } from 'vitest'

import {
  controllerActive,
  controllerHubURL,
  controllerTogether,
  deviceControllerFixture,
} from './fixtures/device-controllers.js'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

async function team() {
  const f = await deviceControllerFixture(cleanup)
  const devices = await Promise.all([0, 1, 2, 3].map((index) => f.open(index)))
  const creator = devices[0]
  if (creator == null) throw new Error('Missing creator')
  const bindings = await Promise.all([0, 1, 2, 3].map((index) => f.bindingFor(index)))
  const creatorBinding = bindings[0]
  if (creatorBinding == null) throw new Error('Missing binding')
  const group = await creator.createGroup({
    hub: controllerHubURL,
    anchored: false,
    controller: { ...creatorBinding, log: f.log },
  })
  await controllerActive(group)
  const groups = [group]
  for (const index of [1, 2, 3]) {
    const device = devices[index]
    const binding = bindings[index]
    if (device == null || binding == null) throw new Error('Missing device')
    const { request } = await device.prepareJoin({
      controller: { ...binding, controllerLog: f.log },
    })
    groups.push(await device.join(await group.invite(request)))
  }
  await controllerTogether(...groups)
  return { ...f, bindings, devices, groups, groupID: group.id }
}

test('an offline leaver remains removable across an unrelated epoch and the last device forgets', async () => {
  const f = await team()
  const [leaver, remover] = f.groups
  const identity = f.identities[1]
  if (leaver == null || remover == null || identity == null) throw new Error('Missing members')
  await leaver.leave()
  await controllerTogether(...f.groups)
  await f.devices[0]?.dispose()
  await remover.commitLedger({
    tokens: [
      await signLedgerEntry({
        identity,
        entry: { type: 'app.note', groupID: f.groupID, subject: identity.id, value: 'later' },
      }),
    ],
  })
  await remover.removeLeaving()
  await controllerTogether(...f.groups.slice(1))
  expect((await remover.snapshot()).members).toHaveLength(3)
  for (const index of [2, 3]) {
    await f.groups[index]?.leave()
    await controllerTogether(...f.groups.slice(1).filter((group) => group.status === 'active'))
    await remover.removeLeaving()
    await vi.waitFor(() => expect(f.groups[index]?.status).toBe('removed'))
  }
  await expect(remover.leave()).rejects.toMatchObject({ reason: 'LAST_MEMBER_CANNOT_LEAVE' })
  await remover.forget()
  expect(f.devices[1]?.group(f.groupID)).toBeUndefined()
})

test('two leaves and two concurrent removers settle once', async () => {
  const f = await team()
  const [first, second, remover, other] = f.groups
  if (first == null || second == null || remover == null || other == null)
    throw new Error('Missing groups')
  await Promise.all([first.leave(), second.leave()])
  await controllerTogether(...f.groups)
  await Promise.all([remover.removeLeaving(), other.removeLeaving()])
  await controllerTogether(remover, other)
  expect((await remover.snapshot()).leaving).toEqual([])
  expect((await remover.snapshot()).members).toHaveLength(2)
  expect(f.lost.flat()).toEqual([])
})

for (const fresh of [false, true]) {
  test(`readmission with ${fresh ? 'fresh' : 'same'} binding closes the old request and a new leave is independent`, async () => {
    const f = await team()
    const [leaver, inviter] = f.groups
    const own = f.devices[0]
    const identity = f.identities[0]
    if (leaver == null || inviter == null || own == null || identity == null)
      throw new Error('Missing members')
    const binding = f.bindings[0]
    if (binding == null) throw new Error('Missing original binding')
    await leaver.leave()
    await controllerTogether(...f.groups)
    const wish = [...(await inviter.snapshot()).registry.leaves.keys()][0]
    await inviter.removeLeaving()
    await vi.waitFor(() => expect(leaver.status).toBe('removed'))
    const { request } = await own.prepareJoin({
      controller: {
        ...(fresh ? await f.bindingFor(0, 'controller') : binding),
        controllerLog: f.log,
      },
    })
    const rejoined = await own.join(await inviter.invite(request))
    await controllerActive(rejoined)
    await controllerTogether(rejoined, ...f.groups.slice(1))
    expect((await rejoined.snapshot()).leaving).toEqual([])
    await rejoined.leave()
    const snapshot = await rejoined.snapshot()
    expect(snapshot.leaving).toEqual([identity.id])
    expect(wish == null ? undefined : snapshot.registry.leaves.get(wish)?.closed).toBe(true)
    expect([...snapshot.registry.leaves.values()].filter(({ closed }) => !closed)).toHaveLength(1)
  })
}

test('a leaver loses MLS state and recovers before removal without cancelling its wish', async () => {
  const f = await team()
  const [leaver, helper] = f.groups
  const identity = f.identities[0]
  if (leaver == null || helper == null || identity == null) throw new Error('Missing groups')
  const storage = f.storage[0]
  if (storage == null) throw new Error('Missing storage')
  const checkpoint = await (await storage.store(storage.base)).get(f.groupID)
  if (checkpoint == null || checkpoint.deleted) throw new Error('Missing checkpoint')
  const records = await storage.device(storage.base)
  const record = await records.groups.get(f.groupID)
  const serverDID = await records.hubs.getServerDID(controllerHubURL)
  if (record == null || serverDID == null) throw new Error('Missing backup metadata')
  await leaver.leave()
  await controllerTogether(...f.groups)
  await f.devices[0]?.dispose()
  await helper.attestTime({ ifOlderThanMs: 0 })
  const backup = await createMemoryDeviceWorld().open()
  const restoredStorage = { ...backup, resolveControllerChain: storage.resolveControllerChain }
  await backup.withTransaction(backup.base, async (tx) => {
    expect(
      await (await backup.store(tx)).save({
        groupID: f.groupID,
        serialized: checkpoint.serialized,
        stateVersion: 0,
        expected: null,
      }),
    ).toBe(true)
    const records = await backup.device(tx)
    expect(await records.groups.insert({ ...record, revision: 0 })).toBe(true)
    expect(
      await records.hubs.setServerDID({ hubURL: controllerHubURL, expected: null, serverDID }),
    ).toBe(true)
  })
  const device = await f.open(0, { storage: restoredStorage })
  const group = device.group(f.groupID)
  if (group == null) throw new Error('Missing recovered group')
  await controllerActive(group)
  await group.recover()
  expect((await group.snapshot()).leaving).toEqual([identity.id])
  await helper.removeLeaving()
  await vi.waitFor(() => expect(group.status).toBe('removed'))
})

test('lapsed and revoked leavers use the existing removal checks and close their wishes', async () => {
  const f = await team()
  const [first, second, lapsed, revoked] = f.groups
  if (first == null || second == null || lapsed == null || revoked == null)
    throw new Error('Missing groups')
  await lapsed.renewBinding(await f.bindingFor(2, 'short'))
  await controllerTogether(...f.groups)
  await lapsed.leave()
  await revoked.leave()
  await controllerTogether(...f.groups)
  const time = Date.now() + 120_000
  for (const index of [0, 1]) {
    const group = f.groups[index]
    const identity = f.identities[index]
    if (group == null || identity == null) throw new Error('Missing manager')
    await group.commit({
      build: async ({ group }) => {
        const result = await attestTreeTime({ group, identity, now: () => time })
        return result == null ? null : { kind: 'ledger', result }
      },
    })
    await controllerTogether(...f.groups)
  }
  await first.removeLapsed({ dids: [f.identities[2]?.id ?? 'missing'] })
  await controllerTogether(first, second, revoked)
  await first.revoke(await f.removeManager(3))
  await controllerTogether(first, second)
  expect((await first.snapshot()).leaving).toEqual([])
  expect((await first.snapshot()).members).toHaveLength(2)
})

test('groups without a controller retain their existing behaviour', async () => {
  const f = await deviceControllerFixture(cleanup)
  const device = await f.open(0)
  const group = await device.createGroup({ hub: controllerHubURL, anchored: false })
  await controllerActive(group)
  await expect(group.leave()).rejects.toMatchObject({ reason: 'GROUP_OPERATION_UNSUPPORTED' })
  await expect(group.removeLeaving()).rejects.toMatchObject({
    reason: 'GROUP_OPERATION_UNSUPPORTED',
  })
  expect((await group.snapshot()).leaving).toEqual([])
  await group.protocol('app').dispatch('note')
  await group.forget()
  expect(device.groups()).toEqual([])
})
