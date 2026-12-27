import { createCrashingStorage } from '@kumiai/device-testing'
import type { HubPublishParams } from '@kumiai/hub-tunnel'
import { isRemovedManager, recordedController } from '@kumiai/mls'
import type { MemoryScope } from '@kumiai/mls-rpc-testing'
import { PeerErrors } from '@kumiai/rpc'
import { expect, test } from 'vitest'

import { decodeCommitRecord } from '../src/commit-record.js'
import type { DeviceStorage } from '../src/storage.js'
import { createControllerTeam } from './fixtures/controller-team.js'
import { active, groupOf, waitFor } from './fixtures/team.js'

const operations = ['revoke', 'applyReset'] as const

test.each(operations)(
  '%s rolls admission effects and the journal back together',
  async (operation) => {
    const f = await createControllerTeam({ kinds: ['membership', 'membership'], managers: true })
    const member = f.members[0]
    const original = f.groups[0]
    const prior = f.devices[0]
    if (member == null || original == null || prior == null) throw new Error('Missing caller')
    const params =
      operation === 'revoke' ? await f.removeManager(f.second) : { log: await f.resetLog(2) }
    if (operation === 'applyReset')
      await original.renewBinding(await f.bindingFor({ member, kind: 'controller' }))
    await prior.dispose()
    const storage = member.base
    const before = await member.read(f.groupID)
    const count = f.hub.commits.length
    const refusal = new Error('admission rolled back')
    let effects = 0
    const device = await member.open({
      hooks: {
        admitCommit: async (tx) => {
          expect(storage.isTransactionBound(tx)).toBe(true)
          await (await storage.device(tx)).hubs.setAddress({
            hubURL: 'rolled-back-effect',
            address: operation,
          })
          storage.onCommit(tx, () => {
            effects++
          })
          throw refusal
        },
      },
    })
    const group = groupOf(device, f.groupID)
    await active(group)
    await expect(
      operation === 'revoke' ? group.revoke(params) : group.applyReset(params),
    ).rejects.toBe(refusal)
    expect(
      await (await storage.device(storage.base)).hubs.getAddress('rolled-back-effect'),
    ).toBeNull()
    expect(await (await member.ports(f.groupID)).commitJournal.get()).toBeNull()
    expect((await member.read(f.groupID)).installedPublishID).toBe(before.installedPublishID)
    expect(f.hub.commits).toHaveLength(count)
    expect(effects).toBe(0)
    await device.dispose()
    const restarted = await member.open()
    await active(groupOf(restarted, f.groupID))
    expect(f.hub.commits).toHaveLength(count)
    expect(member.lost).toEqual([])
  },
)

test.each(operations)('%s survives a crash at every durable write', async (operation) => {
  const boundaries: Array<{ write: number; pending: boolean; installed: boolean }> = []
  for (let write = 1; ; write++) {
    const f = await createControllerTeam({ kinds: ['membership', 'membership'], managers: true })
    const member = f.members[0]
    const original = f.groups[0]
    const device = f.devices[0]
    if (member == null || original == null || device == null) throw new Error('Missing caller')
    const params =
      operation === 'revoke' ? await f.removeManager(f.second) : { log: await f.resetLog(2) }
    if (operation === 'applyReset')
      await original.renewBinding(await f.bindingFor({ member, kind: 'controller' }))
    for (const opened of f.devices) await opened.dispose()
    const crash = createCrashingStorage(member.base)
    const storage = { ...crash.storage, resolveControllerChain: member.base.resolveControllerChain }
    let admitted = 0
    let installedEffects = 0
    const hooks = {
      admitCommit: async (tx: typeof member.base.base) => {
        expect(storage.isTransactionBound(tx)).toBe(true)
        await (await storage.device(tx)).hubs.setAddress({
          hubURL: 'lifecycle-effect',
          address: operation,
        })
        storage.onCommit(tx, () => {
          admitted++
        })
      },
      stateChanged: async (tx: typeof member.base.base) => {
        await (await storage.device(tx)).hubs.setAddress({
          hubURL: 'installed-effect',
          address: operation,
        })
        storage.onCommit(tx, () => {
          installedEffects++
        })
      },
    }
    const crashing = await member.open({ storage, hooks })
    const group = groupOf(crashing, f.groupID)
    await active(group)
    const publications: Array<HubPublishParams> = []
    f.hub.beforeCommit = async (input) => {
      publications.push(structuredClone(input))
    }
    const epoch = (await group.snapshot()).epoch
    const initialPublications = f.hub.commits.length
    const start = crash.writes()
    crash.crashAfter(write)
    let ended = false
    const running = (operation === 'revoke' ? group.revoke(params) : group.applyReset(params))
      .catch(() => {})
      .finally(() => {
        ended = true
      })
    await waitFor(() => expect(ended || crash.writes() - start >= write).toBe(true))
    const crashed = crash.writes() - start >= write
    await crashing.dispose().catch(() => {})
    await running
    const journal = (await member.ports(f.groupID)).commitJournal
    const pending = await journal.get()
    boundaries.push({
      write,
      pending: pending != null,
      installed: Number((await member.handle(f.groupID)).epoch) > epoch,
    })
    if (pending != null) {
      expect(pending.replay).toBe(false)
      const record = decodeCommitRecord(pending.journal)
      expect(record.replay).toBe(false)
      expect(record.kind).toBe('remove')
      if (operation === 'revoke')
        expect(record.removal?.remove).toEqual('remove' in params ? params.remove : [])
      else expect(record.reset?.generation).toBe(2)
    }
    const restarted = await member.open({
      hooks: {
        admitCommit: async (tx) => {
          await (await member.base.device(tx)).hubs.setAddress({
            hubURL: 'lifecycle-effect',
            address: operation,
          })
          member.base.onCommit(tx, () => {
            admitted++
          })
        },
        stateChanged: async (tx) => {
          await (await member.base.device(tx)).hubs.setAddress({
            hubURL: 'installed-effect',
            address: operation,
          })
          member.base.onCommit(tx, () => {
            installedEffects++
          })
        },
      },
    })
    const restored = groupOf(restarted, f.groupID)
    await active(restored)
    await waitFor(async () => expect(await journal.get()).toBeNull())
    if ((await restored.snapshot()).epoch === epoch) {
      if (operation === 'revoke') await restored.revoke(params)
      else await restored.applyReset(params)
    }
    const state = await restored.snapshot()
    expect(state.epoch).toBe(epoch + 1)
    expect(f.hub.commits).toHaveLength(initialPublications + 1)
    for (const publication of publications) {
      expect(publication.publishID).toBe(publications[0]?.publishID)
      expect(publication.payload).toEqual(publications[0]?.payload)
    }
    expect(
      await (await member.base.device(member.base.base)).hubs.getAddress('lifecycle-effect'),
    ).toBe(operation)
    expect(admitted).toBeGreaterThan(0)
    expect(installedEffects).toBe(1)
    expect(
      await (await member.base.device(member.base.base)).hubs.getAddress('installed-effect'),
    ).toBe(operation)
    expect((await member.read(f.groupID)).receipts).toEqual([])
    expect(member.lost).toEqual([])
    if (operation === 'revoke')
      expect(
        await isRemovedManager({
          registry: state.registry,
          controller: f.controllerID,
          did: f.second.member.did,
        }),
      ).toBe(true)
    else expect((await recordedController(await member.handle(f.groupID)))?.generation).toBe(2)
    await restarted.dispose()
    const again = await member.open()
    await active(groupOf(again, f.groupID))
    expect((await groupOf(again, f.groupID).snapshot()).epoch).toBe(epoch + 1)
    expect(member.lost).toEqual([])
    await again.dispose()
    if (!crashed) break
    expect(write).toBeLessThan(20)
  }
  expect(boundaries.some(({ pending }) => pending)).toBe(true)
  expect(boundaries.some(({ installed }) => installed)).toBe(true)
})

test.each(operations)(
  '%s decides unknown put and install acknowledgements from storage',
  async (operation) => {
    for (const point of ['put', 'install'] as const) {
      const f = await createControllerTeam({ kinds: ['membership', 'membership'], managers: true })
      const member = f.members[0]
      const original = f.groups[0]
      const previous = f.devices[0]
      if (member == null || original == null || previous == null) throw new Error('Missing caller')
      const params =
        operation === 'revoke' ? await f.removeManager(f.second) : { log: await f.resetLog(2) }
      if (operation === 'applyReset')
        await original.renewBinding(await f.bindingFor({ member, kind: 'controller' }))
      await previous.dispose()
      const base = member.base
      let armed = false
      let unknown = 0
      const storage: DeviceStorage<MemoryScope> = {
        ...base,
        withTransaction: async (scope, fn) => {
          const before = await member.read(f.groupID)
          const pending = await (await member.ports(f.groupID)).commitJournal.get()
          const value = await base.withTransaction(scope, fn)
          if (armed && unknown === 0) {
            const after = await member.read(f.groupID)
            const next = await (await member.ports(f.groupID)).commitJournal.get()
            if (
              (point === 'put' && pending == null && next != null) ||
              (point === 'install' && after.installedPublishID !== before.installedPublishID)
            ) {
              unknown++
              throw PeerErrors.create('COMMIT_OUTCOME_UNKNOWN')
            }
          }
          return value
        },
      }
      const device = await member.open({ storage })
      const group = groupOf(device, f.groupID)
      await active(group)
      const epoch = (await group.snapshot()).epoch
      const count = f.hub.commits.length
      armed = true
      await (operation === 'revoke' ? group.revoke(params) : group.applyReset(params)).catch(
        (error: unknown) => {
          expect(error).toMatchObject({ reason: 'COMMIT_OUTCOME_UNKNOWN' })
        },
      )
      await device.dispose()
      const restarted = await member.open()
      const restored = groupOf(restarted, f.groupID)
      await active(restored)
      expect(unknown).toBe(1)
      expect((await restored.snapshot()).epoch).toBe(epoch + 1)
      expect(f.hub.commits).toHaveLength(count + 1)
      expect(await (await member.ports(f.groupID)).commitJournal.get()).toBeNull()
      expect((await member.read(f.groupID)).receipts).toEqual([])
      expect(member.lost).toEqual([])
      await restarted.dispose()
    }
  },
)
