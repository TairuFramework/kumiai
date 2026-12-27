import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import { randomDeviceIdentity } from '@kumiai/mls-rpc-testing'
import { createRuntime } from '@sozai/runtime'
import { expect, test } from 'vitest'

import { createDevice } from '../src/device.js'
import { createHostCalls, trackHooks } from '../src/host-calls.js'
import type { GroupSnapshot } from '../src/snapshot.js'
import { createControllerTeam } from './fixtures/controller-team.js'
import { active, groupOf, together } from './fixtures/team.js'

for (const removed of [false, true]) {
  test(`forget passes final bindings, registry, revocation reasons and leaving: removed=${removed}`, async () => {
    const f = await createControllerTeam()
    const [own, other] = f.members
    if (own == null || other == null) throw new Error('Missing members')
    await f.groups[0]?.leave()
    await together(...f.groups)
    if (removed) {
      await f.groups[1]?.removeLeaving()
      await together(...f.groups.slice(1))
    } else {
      await f.groups[0]?.revoke({ log: await f.denyMember(other.did), deny: [other.did] })
      await together(...f.groups.filter((_, index) => index !== 1))
    }
    await f.devices[0]?.dispose()
    let last: GroupSnapshot | undefined
    const device = await own.open({
      hooks: {
        forgotten: async (tx, groupID, snapshot) => {
          expect(own.base.isTransactionBound(tx)).toBe(true)
          expect((await (await own.base.device(tx)).groups.get(groupID))?.status).toBe('forgotten')
          last = snapshot
        },
      },
    })
    const group = groupOf(device, f.groupID)
    const before = await group.snapshot()
    await group.forget()
    expect(last).toEqual(before)
    expect(last).toBeDefined()
    if (!removed) {
      expect(last?.leaving).toEqual([own.did])
      expect(last?.terminalRevokedDIDs.has(other.did)).toBe(true)
      expect(last?.bindings.size).toBeGreaterThan(0)
    }
  })
}

test('unavailable controller resolver still permits the recorded final snapshot', async () => {
  const f = await createControllerTeam()
  const own = f.members[0]
  if (own == null) throw new Error('Missing member')
  await f.groups[0]?.leave()
  await together(...f.groups)
  const before = await f.groups[0]?.snapshot()
  await f.devices[0]?.dispose()
  f.chains.available = false
  let last: GroupSnapshot | undefined
  const device = await own.open({
    hooks: {
      forgotten: async (_tx, _id, snapshot) => {
        last = snapshot
      },
    },
  })
  await device.forget(f.groupID)
  expect(last).toEqual(before)
})

for (const missing of [false, true]) {
  test(`ordinary groups pass final snapshot, missing MLS row passes undefined: missing=${missing}`, async () => {
    const storage = await createMemoryDeviceWorld().open()
    let last: GroupSnapshot | undefined
    let called = false
    const device = await createDevice({
      identity: await randomDeviceIdentity(),
      storage,
      runtime: createRuntime(),
      protocols: {},
      handlers: () => ({}),
      hooks: {
        forgotten: async (_tx, _id, snapshot) => {
          called = true
          last = snapshot
        },
      },
    })
    try {
      const group = await device.createGroup()
      const before = await group.snapshot()
      if (missing) {
        const store = await storage.store(storage.base)
        const row = await store.get(group.id)
        if (row == null || row.deleted) throw new Error('Missing row')
        await store.delete({
          groupID: group.id,
          expected: { epoch: row.serialized.epoch, stateVersion: row.stateVersion },
        })
      }
      await group.forget()
      expect(called).toBe(true)
      expect(last).toEqual(missing ? undefined : before)
    } finally {
      await device.dispose()
    }
  })
}

test('hook failure rolls back erasure and restarts the group with a detached last snapshot', async () => {
  const f = await createControllerTeam()
  const own = f.members[0]
  if (own == null) throw new Error('Missing member')
  await f.groups[0]?.leave()
  await together(...f.groups)
  await f.devices[0]?.dispose()
  let fail = true
  const lasts: Array<GroupSnapshot> = []
  const device = await own.open({
    hooks: {
      forgotten: async (_tx, _id, last) => {
        if (last == null) throw new Error('Missing last snapshot')
        lasts.push(structuredClone(last))
        last.leaving.length = 0
        if (last.registry.leaves instanceof Map) last.registry.leaves.clear()
        if (fail) throw new Error('rolled back')
      },
    },
  })
  const group = groupOf(device, f.groupID)
  await active(group)
  await expect(group.forget()).rejects.toThrow('rolled back')
  await active(group)
  expect(group.status).toBe('active')
  expect((await group.snapshot()).leaving).toEqual([own.did])
  fail = false
  await group.forget()
  expect(lasts).toHaveLength(2)
  expect(lasts[1]).toEqual(lasts[0])
})

test('tracked hooks forward detached last and keep two-argument hosts compatible', async () => {
  const f = await createControllerTeam()
  const last = await f.groups[0]?.snapshot()
  const calls = createHostCalls()
  const release = Promise.withResolvers<void>()
  let received: GroupSnapshot | undefined
  const tracked = trackHooks({
    calls,
    hooks: {
      forgotten: async (_tx: unknown, _id, value) => {
        received = value
        await release.promise
      },
    },
  })
  const result = tracked.forgotten({}, f.groupID, last)
  expect(calls.isRunning()).toBe(true)
  expect(received).toEqual(last)
  release.resolve()
  await result
  expect(calls.isRunning()).toBe(false)
  const old = trackHooks({
    calls,
    hooks: {
      forgotten: async (_tx: unknown, id) => {
        expect(id).toBe(f.groupID)
      },
    },
  })
  await old.forgotten({}, f.groupID, last)
})

for (const outcome of ['rolled back', 'applied'] as const) {
  test(`forget reloads an unknown transaction outcome: ${outcome}`, async () => {
    const f = await createControllerTeam()
    const own = f.members[0]
    if (own == null) throw new Error('Missing member')
    await f.devices[0]?.dispose()
    const { createUnconfirmedStorage } = await import('./fixtures/unconfirmed-storage.js')
    const { PeerErrors } = await import('@kumiai/rpc')
    const fault = createUnconfirmedStorage(own.base)
    let armed = true
    const device = await own.open({
      storage: fault.storage,
      hooks: {
        forgotten: async (tx, _id, last) => {
          expect(last).toBeDefined()
          await (await own.base.device(tx)).hubs.setAddress({
            hubURL: 'forgotten-effect',
            address: f.groupID,
          })
          if (armed) {
            armed = false
            fault.failCommit(outcome, PeerErrors.create('COMMIT_OUTCOME_UNKNOWN'))
          }
        },
      },
    })
    const group = groupOf(device, f.groupID)
    await active(group)
    await expect(group.forget()).rejects.toMatchObject({ reason: 'COMMIT_OUTCOME_UNKNOWN' })
    expect(fault.faultReached()).toBe(true)
    await device.dispose()
    const restarted = await own.open()
    const record = await own.read(f.groupID)
    expect(record.status).toBe(outcome === 'applied' ? 'forgotten' : 'active')
    expect(await (await own.base.device(own.base.base)).hubs.getAddress('forgotten-effect')).toBe(
      outcome === 'applied' ? f.groupID : null,
    )
    if (outcome === 'applied') {
      expect(restarted.group(f.groupID)).toBeUndefined()
      await expect(restarted.forget(f.groupID)).rejects.toMatchObject({ reason: 'GROUP_FORGOTTEN' })
    } else await active(groupOf(restarted, f.groupID))
  })
}

test('forget takes the stored transaction snapshot instead of the cached state', async () => {
  const f = await createControllerTeam()
  const own = f.members[0]
  if (own == null) throw new Error('Missing member')
  for (const device of f.devices) await device.dispose()
  const { requestLeave, serializeGroupState } = await import('@kumiai/mls')
  const result = await requestLeave({ group: await own.handle(f.groupID), identity: own.identity })
  if (result == null) throw new Error('Missing new state')
  let armed = false
  const base = own.base
  const storage = {
    ...base,
    withTransaction: async <TValue>(
      scope: typeof base.base,
      fn: (tx: typeof base.base) => Promise<TValue>,
    ): Promise<TValue> =>
      base.withTransaction(scope, async (tx) => {
        if (armed) {
          armed = false
          const store = await base.store(tx)
          const row = await store.get(f.groupID)
          if (row == null || row.deleted) throw new Error('Missing row')
          expect(
            await store.save({
              groupID: f.groupID,
              serialized: serializeGroupState(result.newGroup),
              stateVersion: row.stateVersion + 1,
              expected: { epoch: row.serialized.epoch, stateVersion: row.stateVersion },
            }),
          ).toBe(true)
        }
        return fn(tx)
      }),
  }
  let last: GroupSnapshot | undefined
  const device = await own.open({
    storage,
    hooks: {
      forgotten: async (_tx, _id, snapshot) => {
        last = snapshot
      },
    },
  })
  const group = groupOf(device, f.groupID)
  await active(group)
  const cached = await group.snapshot()
  expect(cached.leaving).toEqual([])
  armed = true
  await group.forget()
  expect(last?.epoch).toBe(cached.epoch + 1)
  expect(last?.leaving).toEqual([own.did])
})
