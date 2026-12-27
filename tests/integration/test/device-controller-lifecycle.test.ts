import {
  createAdd,
  createRotate,
  digestOf,
  epochHeads,
  foldLog,
  snapshotOf,
} from '@kokuin/controller'
import { encodePublicKey } from '@kokuin/token'
import {
  attestTreeTime,
  commitLedgerEntries,
  isRemovedManager,
  managerEntries,
  restoreGroupState,
  signLedgerEntry,
} from '@kumiai/mls'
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
  vi.restoreAllMocks()
})

async function team() {
  const f = await deviceControllerFixture(cleanup, { initialMembers: 3 })
  const devices = await Promise.all([0, 1, 2, 3].map((index) => f.open(index)))
  const desktop = devices[0]
  if (desktop == null) throw new Error('Missing desktop')
  const group = await desktop.createGroup({
    hub: controllerHubURL,
    anchored: false,
    controller: { ...(await f.bindingFor(0)), log: f.log },
  })
  await controllerActive(group)
  const groups = [group]
  for (const index of [1, 2]) {
    const device = devices[index]
    if (device == null) throw new Error('Missing device')
    const { request } = await device.prepareJoin({
      controller: {
        ...(await f.bindingFor(index, index === 2 ? 'management' : 'membership')),
        controllerLog: f.log,
      },
    })
    groups.push(await device.join(await group.invite(request)))
  }
  await controllerTogether(...groups)
  const handle = async (index: number) => {
    const storage = f.storage[index]
    if (storage == null) throw new Error('Missing storage')
    const saved = await (await storage.store(storage.base)).get(group.id)
    if (saved == null || saved.deleted) throw new Error('Missing group')
    return restoreGroupState({
      serialized: saved.serialized,
      resolveControllerChain: storage.resolveControllerChain?.(storage.base),
    })
  }
  return { ...f, devices, groups, groupID: group.id, handle }
}

test('the phone replaces a lost desktop, preserves its dependent, and agrees with late receivers and Welcome', async () => {
  const f = await team()
  const desktop = f.devices[0]
  const child = f.devices[2]
  const phone = f.groups[1]
  const replacement = f.devices[3]
  const desktopID = f.identities[0]?.id
  const childID = f.identities[2]?.id
  const desktopAdd = f.members[0]
  if (
    desktop == null ||
    child == null ||
    phone == null ||
    replacement == null ||
    desktopID == null ||
    childID == null ||
    desktopAdd == null
  )
    throw new Error('Missing devices')
  expect((await phone.dependentsOf(desktopAdd)).map(({ did }) => did)).toContain(childID)
  const before = await phone.snapshot()
  const key = before.bindings.get(childID)?.leafKey
  const survivors = (await f.bindingFor(2, 'survivor')).capabilityTokens
  const old = await desktop.prepareJoin({
    controller: { ...(await f.bindingFor(0, 'controller')), controllerLog: structuredClone(f.log) },
  })
  await desktop.dispose()
  await child.dispose()
  const removal = await f.removeManager(0)
  await expect(phone.revoke({ ...removal, survivors })).resolves.toBe('revoked')
  expect((await phone.snapshot()).bindings.get(childID)?.leafKey).toEqual(key)
  expect((await phone.snapshot()).members.map(({ id }) => id)).not.toContain(desktopID)
  const removedDevice = await f.open(0)
  await expect(
    removedDevice.prepareJoin({
      controller: { ...(await f.bindingFor(0, 'controller')), controllerLog: f.log },
    }),
  ).rejects.toMatchObject({ reason: 'LEAF_BINDING_INVALID', detail: 'member-removed' })
  await expect(phone.invite(old.request)).rejects.toMatchObject({
    reason: 'LEAF_BINDING_INVALID',
    detail: 'member-removed',
  })
  const folded = await foldLog({ did: f.controllerID, input: f.log })
  const identity = f.identities[3]
  if (!folded.ok || identity == null) throw new Error('Missing controller')
  const add = await createAdd({
    seed: f.seed,
    profile: 0,
    did: f.controllerID,
    head: folded.head,
    parents: await epochHeads({ did: f.controllerID, log: f.log }),
    member: {
      did: identity.longForm,
      key: encodePublicKey({ publicKey: identity.writeKey.publicKey, alg: 'EdDSA' }),
      lease: Math.floor(Date.now() / 1000) + 86_400,
    },
  })
  f.members[3] = digestOf(add.event)
  f.log.events.push(add)
  await phone.publishLog({ log: f.log })
  const request = await replacement.prepareJoin({
    controller: { ...(await f.bindingFor(3)), controllerLog: f.log },
  })
  const newcomer = await replacement.join(await phone.invite(request.request))
  const late = (await f.open(2)).group(f.groupID)
  if (late == null) throw new Error('Missing late receiver')
  await controllerActive(late, newcomer)
  await controllerTogether(phone, late, newcomer)
  const handles = await Promise.all([1, 2, 3].map(f.handle))
  const classifications = await Promise.all(handles.map(managerEntries))
  expect(classifications[0]?.size).toBeGreaterThan(0)
  expect(classifications[1]).toEqual(classifications[0])
  expect(classifications[2]).toEqual(classifications[0])
  for (const group of handles)
    expect(
      await isRemovedManager({
        registry: group.registry,
        controller: f.controllerID,
        did: desktopID,
      }),
    ).toBe(true)
  await late.renewBinding(await f.bindingFor(2, 'survivor'))
  await controllerTogether(phone, late, newcomer)
})

test('admitCommit covers lifecycle methods and non-null custom commits over the real hub', async () => {
  const f = await team()
  const member = f.devices[1]
  if (member == null) throw new Error('Missing phone')
  await member.dispose()
  let refuse = true
  const refusal = new Error('app consent refused')
  const admitCommit = vi.fn(async () => {
    if (refuse) throw refusal
  })
  const phone = (await f.open(1, { hooks: { admitCommit } })).group(f.groupID)
  if (phone == null) throw new Error('Missing phone')
  await controllerActive(phone)
  const short = await f.bindingFor(2, 'short')
  const folded = await foldLog({ did: f.controllerID, input: f.log })
  const prior = f.log.chain.at(-1)
  if (!folded.ok || prior == null) throw new Error('Missing head')
  f.log.chain.push(
    await createRotate({
      seed: f.seed,
      profile: 0,
      did: f.controllerID,
      prior: prior.event,
      state: folded.head,
      snapshot: snapshotOf({ state: folded.head }),
    }),
  )
  f.log.events = []
  const effectFree = structuredClone(f.log)
  const removal = await f.removeManager(0)
  const survivors = (await f.bindingFor(2, 'survivor')).capabilityTokens
  const reset = await f.resetLog(2)
  refuse = false
  await phone.renewBinding(await f.bindingFor(1, 'controller'))
  await controllerTogether(...f.groups.filter((_, index) => index !== 1), phone)
  refuse = true
  const identity = f.identities[1]
  if (identity == null) throw new Error('Missing signer')
  const token = await signLedgerEntry({
    identity,
    entry: { type: 'app', groupID: f.groupID, subject: identity.id, value: 'custom' },
  })
  for (const action of [
    () => phone.publishLog({ log: effectFree }),
    () => phone.attestTime({ ifOlderThanMs: 0 }),
    () => phone.revoke({ ...removal, survivors }),
    () => phone.applyReset({ log: reset }),
    () =>
      phone.commit({
        build: async ({ group }) => ({
          kind: 'ledger',
          result: await commitLedgerEntries({ group, identity, tokens: [token] }),
        }),
      }),
  ]) {
    const count = f.wire.publicationAttempts.length
    const calls = admitCommit.mock.calls.length
    await expect(action()).rejects.toBe(refusal)
    expect(admitCommit).toHaveBeenCalledTimes(calls + 1)
    expect(f.wire.publicationAttempts).toHaveLength(count)
    const storage = f.storage[1]
    if (storage == null) throw new Error('Missing storage')
    expect(await (await storage.group(storage.base, f.groupID)).commitJournal.get()).toBeNull()
  }
  refuse = false
  const child = f.groups[2]
  const desktop = f.groups[0]
  const childIdentity = f.identities[2]
  const desktopIdentity = f.identities[0]
  if (child == null || desktop == null || childIdentity == null || desktopIdentity == null)
    throw new Error('Missing attesters')
  await child.renewBinding(short)
  await controllerTogether(desktop, child, phone)
  const time = Date.now() + 61_000
  for (const [group, signer] of [
    [desktop, desktopIdentity],
    [phone, identity],
  ] as const) {
    await group.commit({
      build: async ({ group }) => {
        const result = await attestTreeTime({ group, identity: signer, now: () => time })
        return result == null ? null : { kind: 'ledger', result }
      },
    })
    await controllerTogether(desktop, child, phone)
  }
  refuse = true
  const lapsedID = f.identities[2]?.id
  if (lapsedID == null) throw new Error('Missing lapsed member')
  const refusedCount = f.wire.publicationAttempts.length
  const refusedCalls = admitCommit.mock.calls.length
  await expect(phone.removeLapsed({ dids: [lapsedID] })).rejects.toBe(refusal)
  expect(admitCommit).toHaveBeenCalledTimes(refusedCalls + 1)
  expect(f.wire.publicationAttempts).toHaveLength(refusedCount)
  const calls = admitCommit.mock.calls.length
  const count = f.wire.publicationAttempts.length
  await phone.commit({ build: async () => null })
  await phone.removeLapsed({ dids: [] })
  expect(admitCommit).toHaveBeenCalledTimes(calls)
  expect(f.wire.publicationAttempts).toHaveLength(count)
})

test('one controller grant resets two real groups and retained snapshot memberships rejoin', async () => {
  const f = await team()
  const device = f.devices[1]
  const first = f.groups[1]
  const desktop = f.devices[0]
  const desktopGroup = f.groups[0]
  if (device == null || first == null || desktop == null || desktopGroup == null)
    throw new Error('Missing devices')
  const second = await device.createGroup({
    hub: controllerHubURL,
    anchored: false,
    controller: { ...(await f.bindingFor(1)), log: f.log },
  })
  await controllerActive(second)
  const log = await f.resetLog(2)
  const count = f.wire.publicationAttempts.length
  await expect(first.applyReset({ log })).rejects.toMatchObject({
    reason: 'CONTROLLER_GRANT_REQUIRED',
  })
  expect(f.wire.publicationAttempts).toHaveLength(count)
  const grant = await f.bindingFor(1, 'controller')
  const phoneID = f.identities[1]?.id
  if (phoneID == null) throw new Error('Missing phone')
  for (const group of [first, second]) {
    await group.renewBinding(grant)
    await group.applyReset({ log })
    const state = await group.snapshot()
    expect(state.members.map(({ id }) => id)).toEqual([phoneID])
    expect(state.bindings.get(phoneID)?.capabilityDigest).toBe(grant.binding.capabilityDigest)
    const requests = f.wire.requests.length
    await group.applyReset({ log })
    expect(f.wire.requests).toHaveLength(requests)
  }
  await vi.waitFor(() => expect(desktopGroup.status).toBe('removed'))
  const { request } = await desktop.prepareJoin({
    controller: { ...(await f.bindingFor(0)), controllerLog: log },
  })
  const rejoined = await desktop.join(await first.invite(request))
  await first.renewBinding(await f.bindingFor(1))
  await controllerTogether(first, rejoined)
  expect((await rejoined.snapshot()).bindings.get(f.identities[0]?.id ?? '')?.member?.g).toBe(2)
  expect(f.lost.flat()).toEqual([])
})
