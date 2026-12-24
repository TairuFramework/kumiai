import { normalizeDID } from '@kokuin/token'
import { createCrashingStorage } from '@kumiai/device-testing'
import { HubClientErrors } from '@kumiai/hub-client'
import { HUB_ENTRY_TYPE, type HubValue, ROLE_ENTRY_TYPE, signLedgerEntry } from '@kumiai/mls'
import { randomDeviceIdentity } from '@kumiai/mls-rpc-testing'
import { defineErrors } from '@sozai/error'
import { expect, test, vi } from 'vitest'

import type { Device, DeviceGroup, GroupMoveStep } from '../src/device-types.js'
import {
  AnchoredHubChangeError,
  GroupForgottenError,
  HubChangeUnsupportedError,
  HubChangingError,
  HubMovePendingError,
} from '../src/errors.js'
import * as registryModule from '../src/group-registry.js'
import { closesLog, nextHubChange } from '../src/hub-move-record.js'
import type { GroupRecord, HubChange } from '../src/records.js'
import {
  active,
  addMember,
  addReceipt,
  commitValue,
  hubURL,
  onHub,
  onOther,
  otherURL,
  type Protocols,
  rejoinInvite,
  type Setup,
  setup,
  values,
  waitFor,
} from './fixtures/hub.js'

type Opened = Awaited<ReturnType<Setup['open']>>
type OpenedGroup = Opened & { group: DeviceGroup<Protocols> }

async function openGroup(f: Setup): Promise<OpenedGroup> {
  const opened = await f.open()
  const group = await opened.device.createGroup({ hub: hubURL, anchored: false })
  await active(group)
  return { ...opened, group }
}
async function reopen(f: Setup, groupID: string): Promise<OpenedGroup> {
  const opened = await f.open()
  const group = opened.device.group(groupID)
  if (group == null) throw new Error('Missing group')
  return { ...opened, group }
}
const target = (f: Setup, changes: Partial<HubValue> = {}): HubValue => ({
  hubURL: otherURL,
  hubStoreID: f.other.storeID,
  serverDID: f.other.serverDID,
  ...changes,
})
type CommitMoveParams = {
  f: Setup
  group: DeviceGroup<Protocols>
  value?: HubValue
}
async function commitMove({ f, group, value = target(f) }: CommitMoveParams) {
  const token = await signLedgerEntry({
    identity: f.identity,
    entry: { type: HUB_ENTRY_TYPE, groupID: group.id, subject: group.id, value },
  })
  await group.commitLedger({ tokens: [token] })
}
const move = (group: DeviceGroup<Protocols>) => group.health().move
const waitForError = (group: DeviceGroup<Protocols>, message: string) =>
  waitFor(() =>
    expect(move(group)?.error).toMatchObject({ message: expect.stringContaining(message) }),
  )
const arrived = (group: DeviceGroup<Protocols>) =>
  waitFor(() => {
    expect(group.hubURL).toBe(otherURL)
    expect(move(group)).toBeNull()
  })

async function blockMessage(f: Setup, group: DeviceGroup<Protocols>) {
  const entered = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  f.faults.put = async () => {
    f.faults.put = async () => {}
    entered.resolve()
    await gate.promise
  }
  const sending = group.protocol('app').dispatch('note', { data: { text: 'slow' } })
  sending.catch(() => {})
  await entered.promise
  return { gate, sending }
}

const groupRecord: GroupRecord = {
  groupID: 'group',
  revision: 3,
  status: 'active',
  membership: 0,
  anchored: false,
  anchor: new Uint8Array(),
  hubStoreID: null,
  designatedHubURL: hubURL,
  source: { hubURL, hubStoreID: 'store', logSource: 'hub:store' },
  hubChange: null,
  installedPublishID: null,
  receipts: [],
}
const entry: HubValue = { hubURL: otherURL, hubStoreID: 'other', serverDID: 'did:key:other' }
const saved: HubChange = { ...entry, readOwed: false }

test('decides the next move from the entry, the one before and the current hub', () => {
  const base = {
    record: groupRecord,
    entry,
    previous: null,
    cause: 'remoteCommit' as const,
    canonical: (url: string) => url,
  }
  const waiting: GroupRecord = { ...groupRecord, hubChange: { ...saved, readOwed: true } }
  const current: HubValue = { hubURL, hubStoreID: 'store', serverDID: 'did:key:hub' }
  expect(nextHubChange(base)).toEqual(saved)
  expect(nextHubChange({ ...base, entry: null })).toBeNull()
  expect(nextHubChange({ ...base, record: waiting, entry: null })).toEqual(waiting.hubChange)
  expect(nextHubChange({ ...base, record: { ...groupRecord, anchored: true } })).toBeNull()
  expect(nextHubChange({ ...base, record: { ...groupRecord, designatedHubURL: null } })).toBeNull()
  expect(nextHubChange({ ...base, previous: { ...entry } })).toBeNull()
  expect(nextHubChange({ ...base, record: waiting, previous: entry })).toEqual(waiting.hubChange)
  expect(nextHubChange({ ...base, record: waiting, entry: current })).toBeNull()
  expect(nextHubChange({ ...base, record: waiting })).toEqual({ ...saved, readOwed: true })
  expect(nextHubChange({ ...base, entry: { ...current, hubStoreID: 'new' } })).toMatchObject({
    hubURL,
    hubStoreID: 'new',
  })
  for (const cause of ['recovery', 'ledgerBootstrap'] as const)
    expect(nextHubChange({ ...base, cause })).toEqual({ ...saved, readOwed: true })
  for (const cause of ['ownCommit', 'create', 'join', 'rejoin'] as const)
    expect(nextHubChange({ ...base, cause })).toEqual(saved)
  expect(nextHubChange({ ...base, canonical: () => null })?.hubURL).toBe(otherURL)
  expect(nextHubChange({ ...base, canonical: () => 'https://canonical.example/' })?.hubURL).toBe(
    'https://canonical.example/',
  )
})

test('only a move to another store of an active group closes the log', () => {
  const moving: GroupRecord = { ...groupRecord, hubChange: saved }
  expect(closesLog(groupRecord)).toBe(false)
  expect(closesLog(moving)).toBe(true)
  expect(closesLog({ ...moving, hubChange: { ...saved, hubStoreID: 'store' } })).toBe(false)
  expect(closesLog({ ...moving, status: 'removed' })).toBe(false)
  expect(closesLog({ ...moving, anchored: true })).toBe(false)
})

test('an admin moves a group to another hub and settles there', async () => {
  const f = await setup()
  const { device, group, changed, failed } = await openGroup(f)
  await device.setPresence({ label: 'Alice', availability: 'interactive', capabilities: [] })
  const app = group.protocol('app')
  await app.dispatch('note', { data: { text: 'before' } })
  await waitFor(() => expect(f.delivered).toEqual(['before']))
  await commitValue(f, group, 'old')
  const did = normalizeDID(f.identity.id)
  const presence = (await f.base.device(f.base.base)).presence
  const own = async () =>
    (await presence.listAnnouncements(group.id)).find((item) => item.memberDID === did)
  await waitFor(async () => expect(await own()).toBeDefined())
  f.observed.afterStop = async () => {
    f.other.lose()
  }
  const { runtimes } = f.observed
  await group.setHub({ hub: otherURL })
  expect(await own()).toBeUndefined()
  f.other.restore()
  expect(changed.mock.calls).toEqual([
    [{ groupID: group.id, previousURL: hubURL, hubURL: otherURL }],
  ])
  expect(move(group)).toBeNull()
  expect(runtimes).toHaveLength(2)
  await active(group)
  await app.dispatch('note', { data: { text: 'after' } })
  await waitFor(() => expect(f.delivered).toEqual(['before', 'after']))
  await onOther(f, group)
  expect(await values(group)).toContain('old')
  await waitFor(async () => expect(await own()).toBeDefined())
  const { commits } = f.hub
  await group.setHub({ hub: otherURL })
  expect(f.hub.commits).toBe(commits)
  expect(changed).toHaveBeenCalledOnce()
  await group.setHub({ hub: hubURL })
  await active(group)
  await onHub(f, group)
  expect(failed).not.toHaveBeenCalled()
}, 60_000)

test('a restart and a reconnect do not follow an old entry again', async () => {
  const f = await setup()
  const first = await openGroup(f)
  await first.group.setHub({ hub: otherURL })
  await active(first.group)
  await first.device.dispose()
  const store = { designatedHubURL: hubURL, hubServerDIDHint: f.hub.serverDID }
  await f.base.withTransaction(f.base.base, async (tx) => {
    await f.base.detachSource(tx, first.group.id)
    const { groups } = await f.base.device(tx)
    const record = await groups.get(first.group.id)
    if (record == null) throw new Error('Missing record')
    const source = { hubURL, hubStoreID: f.hub.storeID, logSource: `hub:${f.hub.storeID}` }
    expect(await groups.replace({ ...record, ...store, source })).toBe(true)
  })
  const { device, group, changed } = await reopen(f, first.group.id)
  await active(group)
  f.hub.lose()
  f.hub.restore()
  await device.networkChanged()
  await active(group)
  await onHub(f, group)
  expect((await group.snapshot()).hub?.hubURL).toBe(otherURL)
  expect(changed).not.toHaveBeenCalled()
}, 60_000)

test('an admin resumes the move after a crash at every durable write', async () => {
  for (let write = 1; ; write++) {
    const f = await setup()
    const crash = createCrashingStorage(f.base)
    const { device } = await f.open(crash.storage)
    const { id } = await device.createGroup({ hub: hubURL, anchored: false })
    const group = device.group(id)
    if (group == null) throw new Error('Missing group')
    await active(group)
    const crashed = () =>
      crash.storage.device(crash.storage.base).then(
        () => false,
        () => true,
      )
    crash.crashAfter(write)
    let done = false
    const changing = group.setHub({ hub: otherURL }).then(
      () => {
        done = true
      },
      () => {},
    )
    await waitFor(async () => expect(done || (await crashed())).toBe(true))
    if (!(await crashed())) {
      expect(write).toBeGreaterThan(3)
      await device.dispose()
      return
    }
    await device.dispose().catch(() => {})
    await changing
    const again = await reopen(f, id)
    await active(again.group)
    await waitFor(() => expect(move(again.group)).toBeNull())
    if (again.group.hubURL !== otherURL) await again.group.setHub({ hub: otherURL })
    expect(again.group.hubURL).toBe(otherURL)
    await active(again.group)
    await onOther(f, again.group)
    await again.device.dispose()
  }
}, 120_000)

test('a restart without the commit callbacks continues the saved move', async () => {
  const f = await setup()
  const first = await openGroup(f)
  f.faults.moveCallbacks = false
  void first.group.setHub({ hub: otherURL }).catch(() => {})
  await waitFor(async () => expect((await f.read(first.group.id)).hubChange).not.toBeNull())
  await first.device.dispose()
  expect((await f.read(first.group.id)).designatedHubURL).toBe(hubURL)
  f.faults.moveCallbacks = true
  const { group } = await reopen(f, first.group.id)
  await arrived(group)
  await active(group)
  await onOther(f, group)
}, 60_000)

const refusals: Array<{
  name: string
  message: string
  value?(f: Setup): Partial<HubValue>
  prepare?(f: Setup): Promise<void>
  repair?(f: Setup): Promise<void>
}> = [
  {
    name: 'has another server DID',
    message: 'Hub identity differs',
    prepare: async (f) => {
      f.other.serverDID = (await randomDeviceIdentity()).id
    },
    value: (f) => ({ serverDID: f.hub.serverDID }),
    repair: async (f) => {
      f.other.serverDID = f.hub.serverDID
      await (await f.base.device(f.base.base)).hubs.setServerDID({
        hubURL: otherURL,
        expected: null,
        serverDID: f.hub.serverDID,
      })
    },
  },
  {
    name: 'has another store',
    message: 'store',
    value: () => ({ hubStoreID: 'elsewhere' }),
  },
]
for (const { name, message, value, prepare, repair } of refusals) {
  test(`the group waits while the new hub ${name}`, async () => {
    const f = await setup()
    await prepare?.(f)
    const { device, group, failed } = await openGroup(f)
    await commitMove({ f, group, value: target(f, value?.(f)) })
    await waitForError(group, message)
    expect(move(group)).toMatchObject({ hubURL: otherURL, step: 'checking' })
    const { commits, messages } = f.hub
    await group.protocol('app').dispatch('note', { data: { text: 'held' } })
    await expect(commitValue(f, group, 'refused')).rejects.toBeInstanceOf(HubChangingError)
    expect(f.hub).toMatchObject({ commits, messages })
    expect(f.other).toMatchObject({ commits: 0, messages: 0 })
    expect((await f.read(group.id)).designatedHubURL).toBe(hubURL)
    expect(failed).not.toHaveBeenCalled()
    if (repair == null) return
    await repair(f)
    await device.dispose()
    const again = await reopen(f, group.id)
    await arrived(again.group)
    await active(again.group)
    await onOther(f, again.group)
    await waitFor(() => expect(f.delivered).toEqual(['held']))
  }, 60_000)
}

test('a saved server DID that differs from the entry is kept and stops the switch', async () => {
  const f = await setup()
  const { group } = await openGroup(f)
  const { hubs } = await f.base.device(f.base.base)
  const savedDID = (await randomDeviceIdentity()).id
  f.other.serverDID = savedDID
  await hubs.setServerDID({ hubURL: otherURL, expected: null, serverDID: savedDID })
  await commitMove({ f, group, value: target(f, { serverDID: f.hub.serverDID }) })
  await waitForError(group, 'Hub identity differs')
  expect(await hubs.getServerDID(otherURL)).toBe(savedDID)
  expect((await f.read(group.id)).designatedHubURL).toBe(hubURL)
}, 60_000)

test('an address the device refuses keeps the group waiting', async () => {
  const f = await setup()
  const { group } = await openGroup(f)
  await commitMove({ f, group, value: target(f, { hubURL: 'http://other.example/' }) })
  await waitForError(group, 'requires HTTPS')
  expect(f.other.calls).toBe(0)
}, 60_000)

test('a network change retries at once and the switch happens when the hub is right', async () => {
  const f = await setup()
  const { device, group, changed } = await openGroup(f)
  const { storeID } = f.other
  await commitMove({ f, group, value: target(f, { hubStoreID: 'expected' }) })
  await waitForError(group, 'store')
  expect(f.other.storeID).toBe(storeID)
  f.other.storeID = 'expected'
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  await device.networkChanged()
  await waitFor(() => expect(group.hubURL).toBe(otherURL))
  vi.useRealTimers()
  expect(changed).toHaveBeenCalledOnce()
  await active(group)
  await onOther(f, group)
}, 60_000)

const pauses: Array<{ step: GroupMoveStep | 'waiting'; start(f: Setup): () => void }> = [
  {
    step: 'checking',
    start: (f) => {
      const gate = Promise.withResolvers<void>()
      f.other.beforeInfo = () => gate.promise
      return gate.resolve
    },
  },
  {
    step: 'switching',
    start: (f) => {
      const gate = Promise.withResolvers<void>()
      f.faults.detach = () => gate.promise
      return gate.resolve
    },
  },
  { step: 'waiting', start: () => () => {} },
]
for (const { step, start } of pauses) {
  for (const action of ['forget', 'rejoin', 'dispose'] as const) {
    test(`${action} while a move is ${step}`, async () => {
      const f = await setup()
      const { device, group, changed } = await openGroup(f)
      const invite =
        action === 'rejoin' ? await rejoinInvite({ f, device, group, url: hubURL }) : undefined
      const release = start(f)
      const { commits } = f.other
      await commitMove({
        f,
        group,
        ...(step === 'waiting' ? { value: target(f, { hubStoreID: 'elsewhere' }) } : {}),
      })
      if (step === 'waiting') await waitForError(group, 'store')
      else await waitFor(() => expect(move(group)?.step).toBe(step))
      if (step === 'checking') await f.other.asked
      if (step === 'switching')
        await waitFor(() => expect(f.observed.stops.length).toBeGreaterThan(0))
      const acting = {
        forget: () => group.forget(),
        rejoin: async () => {
          if (invite != null) await device.join(invite)
        },
        dispose: () => device.dispose(),
      }[action]()
      if (step === 'switching') release()
      await acting
      release()
      const record = await f.read(group.id)
      const calls = f.other.infoCalls
      if (action === 'forget') {
        expect(record).toMatchObject({ status: 'forgotten', hubChange: null })
        expect(f.observed.running()).toEqual([])
      }
      if (action === 'rejoin') {
        expect(record).toMatchObject({ membership: 1, hubChange: null, designatedHubURL: hubURL })
        await active(group)
        await onHub(f, group)
        expect(move(group)).toBeNull()
      }
      if (action === 'dispose') {
        expect(f.observed.running()).toEqual([])
        if (step !== 'switching') expect(record.hubChange).not.toBeNull()
      }
      if (step !== 'switching') {
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
        await vi.advanceTimersByTimeAsync(120_000)
        vi.useRealTimers()
        expect(f.other.infoCalls).toBe(calls)
        expect(changed).not.toHaveBeenCalled()
      }
      expect(f.other.commits).toBe(commits)
    }, 60_000)
  }
}

type OwedMoveParams = { f: Setup; device: Device<Protocols>; groupID: string; readOwed: boolean }
async function saveMove({ f, device, groupID, readOwed }: OwedMoveParams) {
  await device.dispose()
  await f.write(groupID, { hubChange: { ...target(f), readOwed } })
}

test('a saved move with nothing to read never calls the old hub', async () => {
  const f = await setup()
  const first = await openGroup(f)
  await first.group.protocol('app').dispatch('note', { data: { text: 'one' } })
  await saveMove({ f, device: first.device, groupID: first.group.id, readOwed: false })
  f.hub.lose()
  const { calls } = f.hub
  const started = performance.now()
  const { group, failed } = await reopen(f, first.group.id)
  await arrived(group)
  expect(performance.now() - started).toBeLessThan(10_000)
  expect(f.hub.calls).toBe(calls)
  await active(group)
  await onOther(f, group)
  expect(failed).not.toHaveBeenCalled()
}, 60_000)

for (const action of ['restore', 'forget', 'rejoin', 'dispose'] as const) {
  test(`${action} while the old hub does not answer an owed read`, async () => {
    const f = await setup()
    const first = await openGroup(f)
    const invite = await rejoinInvite({ ...first, f, url: hubURL })
    await saveMove({ f, device: first.device, groupID: first.group.id, readOwed: true })
    f.hub.lose()
    const { calls } = f.hub
    const { device, group } = await reopen(f, first.group.id)
    await waitFor(() => expect(f.hub.calls).toBeGreaterThan(calls))
    expect(move(group)).toEqual({ hubURL: otherURL, step: 'leaving' })
    expect(f.other.calls).toBe(0)
    if (action === 'forget') await group.forget()
    if (action === 'rejoin') await device.join(invite)
    if (action === 'dispose') await device.dispose()
    const record = await f.read(group.id)
    f.hub.restore()
    if (action === 'restore') {
      await arrived(group)
      await active(group)
      await onOther(f, group)
      return
    }
    if (action === 'rejoin') {
      expect(record).toMatchObject({ membership: 1, hubChange: null, receipts: [] })
      await active(group)
      await onHub(f, group)
      return
    }
    expect(f.observed.running()).toEqual([])
    expect(await f.read(group.id)).toEqual(record)
  }, 60_000)
}

test('a failed group with a saved move is built again and switches', async () => {
  const f = await setup()
  const first = await openGroup(f)
  await saveMove({ f, device: first.device, groupID: first.group.id, readOwed: true })
  f.hub.lose()
  const { device, group } = await reopen(f, first.group.id)
  const failed = new Promise((resolve) => device.events.on('groupFailed', resolve))
  f.observed.fail(new Error('runtime failed'))
  await failed
  expect(device.failedGroups()).toHaveLength(1)
  f.hub.restore()
  await arrived(group)
  expect(device.failedGroups()).toEqual([])
  await active(group)
  await onOther(f, group)
}, 90_000)

test('a removed or forgotten group with a saved move is never built again', async () => {
  for (const status of ['removed', 'forgotten'] as const) {
    const f = await setup()
    const first = await openGroup(f)
    await first.device.dispose()
    await f.write(first.group.id, { status, hubChange: { ...target(f), readOwed: false } })
    const { device } = await f.open()
    await device.networkChanged()
    await device.retryHubs()
    expect(f.observed.running()).toEqual([])
    expect(f.other.infoCalls).toBe(0)
    await device.dispose()
  }
}, 60_000)

test('commands of a closed group that is still starting are refused at once', async () => {
  const f = await setup()
  const first = await openGroup(f)
  await saveMove({ f, device: first.device, groupID: first.group.id, readOwed: true })
  f.hub.lose()
  f.other.beforeInfo = () => new Promise(() => {})
  const { group } = await reopen(f, first.group.id)
  const started = performance.now()
  const calls = [
    commitValue(f, group, 'refused'),
    group.invite(new Uint8Array([1])),
    group.remove(f.identity.id),
    group.commit({
      build: async () => {
        throw new Error('built')
      },
    }),
    group.recover(),
  ]
  for (const result of await Promise.allSettled(calls))
    expect(result).toMatchObject({
      status: 'rejected',
      reason: { name: 'HubChangingError', reason: 'HUB_CHANGING' },
    })
  expect(performance.now() - started).toBeLessThan(10_000)
}, 60_000)

test('the old hub refusing the device after the move does not fail the group', async () => {
  const f = await setup()
  const { group, failed } = await openGroup(f)
  const gate = Promise.withResolvers<void>()
  f.other.beforeInfo = () => gate.promise
  await commitMove({ f, group })
  await f.other.asked
  f.hub.refuse(new Error('Access denied'))
  await waitFor(() => expect(move(group)?.step).toBe('checking'))
  gate.resolve()
  await arrived(group)
  expect(failed).not.toHaveBeenCalled()
  await active(group)
  await onOther(f, group)
}, 60_000)

test('a new address of the same store keeps the log, its position and an open commit', async () => {
  const f = await setup()
  const { group, changed } = await openGroup(f)
  f.faults.alias = true
  const detach = vi.fn(async () => {})
  f.faults.detach = detach
  await commitValue(f, group, 'one')
  const ports = await f.ports(group.id)
  const gate = Promise.withResolvers<void>()
  f.hub.beforeInfo = () => gate.promise
  await commitMove({ f, group, value: target(f, { hubStoreID: f.hub.storeID }) })
  expect(move(group)?.step).toBe('checking')
  f.hub.repliesLost = true
  await expect(commitValue(f, group, 'two')).rejects.toThrow()
  const open = await ports.commitJournal.get()
  expect(open).not.toBeNull()
  f.observed.afterStop = async () => {
    expect(await ports.commitJournal.get()).toEqual(open)
    f.hub.repliesLost = false
  }
  gate.resolve()
  await arrived(group)
  expect(detach).not.toHaveBeenCalled()
  expect((await f.read(group.id)).source).toEqual({
    hubURL: otherURL,
    hubStoreID: f.hub.storeID,
    logSource: `hub:${f.hub.storeID}`,
  })
  expect(changed).toHaveBeenCalledOnce()
  await active(group)
  await commitValue(f, group, 'three')
  expect(await values(group)).toEqual(['one', 'two', 'three'])
}, 60_000)

test('the newest of two address changes counts', async () => {
  const f = await setup()
  const { group, changed } = await openGroup(f)
  f.faults.alias = true
  const gate = Promise.withResolvers<void>()
  f.hub.beforeInfo = () => gate.promise
  const hubStoreID = f.hub.storeID
  await commitMove({
    f,
    group,
    value: target(f, { hubURL: 'https://third.example/', hubStoreID }),
  })
  await commitMove({ f, group, value: target(f, { hubStoreID }) })
  gate.resolve()
  await arrived(group)
  expect(changed.mock.calls).toEqual([
    [{ groupID: group.id, previousURL: hubURL, hubURL: otherURL }],
  ])
}, 60_000)

test('setHub is refused without a commit when the group cannot move', async () => {
  const f = await setup()
  const { group } = await openGroup(f)
  const { commits } = f.hub
  const refused = async (changes: Partial<GroupRecord>, error: unknown) => {
    const record = await f.read(group.id)
    await f.write(group.id, changes)
    await expect(group.setHub({ hub: otherURL })).rejects.toMatchObject(error as object)
    await f.write(group.id, {
      anchored: record.anchored,
      status: record.status,
      hubChange: record.hubChange,
    })
  }
  await refused({ anchored: true }, { name: AnchoredHubChangeError.name })
  await refused({ status: 'forgotten' }, { name: GroupForgottenError.name })
  await refused(
    { hubChange: { ...target(f), hubURL: 'https://third.example/', readOwed: false } },
    {
      name: HubMovePendingError.name,
      reason: 'HUB_MOVE_ACTIVE',
      category: 'unavailable',
      hubURL: 'https://third.example/',
    },
  )
  await group.setHub({ hub: hubURL })
  expect(f.other.infoCalls).toBe(0)
  expect(f.hub.commits).toBe(commits)
}, 60_000)

test('setHub is refused for a member without the admin role', async () => {
  const f = await setup()
  const { group } = await openGroup(f)
  await addMember({ group, identity: f.identity })
  const token = await signLedgerEntry({
    identity: f.identity,
    entry: { type: ROLE_ENTRY_TYPE, groupID: group.id, subject: f.identity.id, value: 'member' },
  })
  await group.commitLedger({ tokens: [token] })
  await expect(group.setHub({ hub: otherURL })).rejects.toMatchObject({
    reason: 'HUB_CHANGE_DENIED',
  })
  expect(f.other.infoCalls).toBe(0)
}, 60_000)

test('setHub is refused for a group with a controller', async () => {
  const f = await setup()
  const createRegistry = registryModule.createDeviceGroupRegistry
  let controller: string | undefined
  vi.spyOn(registryModule, 'createDeviceGroupRegistry').mockImplementation((params) => {
    const registry = createRegistry(params)
    return {
      ...registry,
      snapshot: async (groupID) => {
        const snapshot = await registry.snapshot(groupID)
        if (controller == null || snapshot.anchor == null) return snapshot
        return { ...snapshot, anchor: { ...snapshot.anchor, controller } }
      },
    }
  })
  const { group } = await openGroup(f)
  controller = f.identity.id
  await expect(group.setHub({ hub: otherURL })).rejects.toBeInstanceOf(HubChangeUnsupportedError)
  expect(f.other.infoCalls).toBe(0)
}, 60_000)

test('a new hub that cannot be reached is reported and followed when it answers', async () => {
  const f = await setup()
  const { device, group } = await openGroup(f)
  f.other.unreachable = true
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  await commitMove({ f, group })
  await f.other.asked
  await vi.advanceTimersByTimeAsync(30_000)
  await waitFor(() => expect(move(group)?.error).toMatchObject({ name: 'HubUnavailableError' }))
  vi.useRealTimers()
  f.other.unreachable = false
  await device.networkChanged()
  await arrived(group)
  await active(group)
  await onOther(f, group)
}, 60_000)

test('setHub changes nothing when the hub cannot be checked', async () => {
  const f = await setup()
  const { group } = await openGroup(f)
  f.other.unreachable = true
  const { commits } = f.hub
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const refused = expect(group.setHub({ hub: otherURL })).rejects.toMatchObject({
    name: 'HubUnavailableError',
  })
  await f.other.asked
  await vi.advanceTimersByTimeAsync(30_000)
  await refused
  vi.useRealTimers()
  expect(f.hub.commits).toBe(commits)
  expect((await f.read(group.id)).hubChange).toBeNull()
  await onHub(f, group)
}, 60_000)

test('setHub reports a hub that is lost after the commit and the group still arrives', async () => {
  const f = await setup()
  const { device, group } = await openGroup(f)
  const { storeID } = f.other
  let checks = 0
  f.other.beforeInfo = async () => {
    if (++checks === 2) f.other.storeID = 'elsewhere'
  }
  await expect(group.setHub({ hub: otherURL })).rejects.toMatchObject({
    name: 'HubMovePendingError',
    reason: 'HUB_MOVE_PENDING',
    category: 'outcomeUnknown',
    groupID: group.id,
    hubURL: otherURL,
    cause: { name: 'HubStoreMismatchError' },
  })
  await expect(group.setHub({ hub: otherURL })).rejects.toMatchObject({
    name: HubMovePendingError.name,
    reason: 'HUB_MOVE_ACTIVE',
  })
  f.other.storeID = storeID
  await device.networkChanged()
  await arrived(group)
  await active(group)
  await onOther(f, group)
}, 60_000)

test('setHub resolves when the move finishes before its commit returns', async () => {
  const f = await setup()
  const { device, group } = await openGroup(f)
  const switched = new Promise((resolve) => device.events.on('hubChanged', resolve))
  f.observed.afterCommit = async () => {
    await switched
  }
  await group.setHub({ hub: otherURL })
  f.observed.afterCommit = async () => {}
  await active(group)
  await onOther(f, group)
}, 60_000)

const StorageErrors = defineErrors('ST', {
  CONNECTION_DOWN: 'unavailable',
  REPLY_LOST: 'outcomeUnknown',
})

test('setHub reports a pending move when the read after its commit fails', async () => {
  const f = await setup()
  const { device, group, changed } = await openGroup(f)
  const checking = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  let checks = 0
  f.other.beforeInfo = async () => {
    if (++checks !== 2) return
    checking.resolve()
    await gate.promise
  }
  const failure = StorageErrors.create('CONNECTION_DOWN')
  f.observed.afterCommit = async () => {
    f.observed.afterCommit = async () => {}
    await checking.promise
    f.faults.records = failure
  }
  await expect(group.setHub({ hub: otherURL })).rejects.toMatchObject({
    reason: 'HUB_MOVE_PENDING',
    category: 'outcomeUnknown',
    hubURL: otherURL,
    cause: failure,
  })
  f.faults.records = false
  gate.resolve()
  await device.networkChanged()
  await arrived(group)
  await active(group)
  await onOther(f, group)
  expect(changed).toHaveBeenCalledOnce()
}, 60_000)

test('setHub resolves for a finished move when its record can no longer be read', async () => {
  const f = await setup()
  const { device, group, changed, failed } = await openGroup(f)
  device.events.on('hubChanged', () => {
    f.faults.records = StorageErrors.create('CONNECTION_DOWN')
  })
  await group.setHub({ hub: otherURL })
  await waitFor(() => expect(failed).toHaveBeenCalledOnce())
  f.faults.records = false
  await device.retryHubs()
  await arrived(group)
  await active(group)
  expect(changed).toHaveBeenCalledOnce()
}, 60_000)

for (const cause of ['a commit', 'setHub', 'setHub on a local group'] as const) {
  test(`hubChanged waits for the restart that works after ${cause} has moved the group`, async () => {
    const f = await setup()
    const { device, changed, failed } = await f.open()
    const local = cause === 'setHub on a local group'
    const group = await device.createGroup(local ? {} : { hub: hubURL, anchored: false })
    await active(group)
    const token = await f.token(group.id, 'moved')
    const outcomes: Array<Promise<PromiseSettledResult<unknown>>> = []
    device.events.on('hubChanged', () => {
      outcomes.push(
        Promise.allSettled([group.commitLedger({ tokens: [token] })]).then(([outcome]) => outcome),
      )
    })
    f.faults.detach = async () => {
      f.faults.records = true
    }
    if (cause === 'a commit') await commitMove({ f, group })
    else await group.setHub({ hub: otherURL })
    await waitFor(() => expect(failed).toHaveBeenCalledOnce())
    expect(group.hubURL).toBe(otherURL)
    await device.retryHubs()
    expect(changed).not.toHaveBeenCalled()
    f.faults.records = false
    if (cause !== 'a commit') await device.retryHubs()
    await waitFor(() => expect(device.failedGroups()).toEqual([]))
    await active(group)
    await waitFor(() => expect(outcomes).toHaveLength(1))
    expect(await outcomes[0]).toMatchObject({ status: 'fulfilled' })
    await device.retryHubs()
    await onOther(f, group)
    expect(changed.mock.calls).toEqual([
      [{ groupID: group.id, previousURL: local ? null : hubURL, hubURL: otherURL }],
    ])
  }, 60_000)
}

for (const cause of ['a commit', 'setHub', 'setHub on a local group'] as const) {
  test(`a listener may send and commit when ${cause} has moved the group`, async () => {
    const f = await setup()
    const { device } = await f.open()
    const local = cause === 'setHub on a local group'
    const group = await device.createGroup(local ? {} : { hub: hubURL, anchored: false })
    await active(group)
    const token = await f.token(group.id, 'moved')
    const outcomes = Promise.withResolvers<Array<PromiseSettledResult<unknown>>>()
    device.events.on('hubChanged', () => {
      outcomes.resolve(
        Promise.allSettled([
          group.protocol('app').dispatch('note', { data: { text: 'moved' } }),
          group.commitLedger({ tokens: [token] }),
        ]),
      )
    })
    if (cause === 'a commit') await commitMove({ f, group })
    else await group.setHub({ hub: otherURL })
    expect(await outcomes.promise).toEqual([
      expect.objectContaining({ status: 'fulfilled' }),
      expect.objectContaining({ status: 'fulfilled' }),
    ])
    await waitFor(() => expect(f.delivered).toContain('moved'))
    await onOther(f, group)
  }, 60_000)
}

test('a move to another store at the same address is reported once', async () => {
  const f = await setup()
  const { group, changed } = await openGroup(f)
  f.faults.alias = true
  f.hub.storeID = 'new'
  const value = target(f, { hubURL, hubStoreID: 'new' })
  await commitMove({ f, group, value })
  await waitFor(async () => expect((await f.read(group.id)).source?.hubStoreID).toBe('new'))
  await waitFor(() => expect(move(group)).toBeNull())
  await active(group)
  expect(changed.mock.calls).toEqual([[{ groupID: group.id, previousURL: hubURL, hubURL }]])
}, 60_000)

for (const from of ['the local log', 'another hub'] as const) {
  test(`a switch from ${from} that is confirmed later is reported once`, async () => {
    const f = await setup()
    const { device, changed, failed } = await f.open()
    const local = from === 'the local log'
    const group = await device.createGroup(local ? {} : { hub: hubURL, anchored: false })
    await active(group)
    f.faults.switchReply = StorageErrors.create('REPLY_LOST')
    const changing = group.setHub({ hub: otherURL }).then(
      () => undefined,
      (error: unknown) => error,
    )
    await waitFor(() => expect(failed).toHaveBeenCalledOnce())
    expect((await f.read(group.id)).designatedHubURL).toBe(otherURL)
    expect(changed).not.toHaveBeenCalled()
    f.faults.records = false
    await device.networkChanged()
    await device.retryHubs()
    await arrived(group)
    await active(group)
    const outcome = await changing
    if (outcome !== undefined) expect(outcome).toMatchObject({ category: 'outcomeUnknown' })
    await device.retryHubs()
    await onOther(f, group)
    expect(changed.mock.calls).toEqual([
      [{ groupID: group.id, previousURL: local ? null : hubURL, hubURL: otherURL }],
    ])
  }, 60_000)
}

test('a move replaced while the group stops is not written over the newer one', async () => {
  const f = await setup()
  const { group, changed } = await openGroup(f)
  f.observed.afterStop = async () => {
    f.observed.afterStop = async () => {}
    const hubChange = { ...target(f), serverDID: 'did:key:newer', readOwed: false }
    await f.write(group.id, { hubChange })
  }
  await commitMove({ f, group })
  await waitForError(group, 'Hub identity differs')
  expect(await f.read(group.id)).toMatchObject({
    designatedHubURL: hubURL,
    hubChange: { serverDID: 'did:key:newer' },
  })
  expect(changed).not.toHaveBeenCalled()
}, 60_000)

test('a closed group whose move is gone starts again on its hub', async () => {
  const f = await setup()
  const { group, changed } = await openGroup(f)
  f.observed.afterLeave = () => f.write(group.id, { hubChange: null })
  await commitMove({ f, group })
  await waitFor(() => expect(f.observed.runtimes).toHaveLength(2))
  await active(group)
  await onHub(f, group)
  expect(changed).not.toHaveBeenCalled()
  expect(f.observed.running()).toHaveLength(1)
}, 60_000)

test('a read that ends in another membership is not saved for it', async () => {
  const f = await setup()
  const first = await openGroup(f)
  await saveMove({ f, device: first.device, groupID: first.group.id, readOwed: true })
  f.observed.afterLeave = async () => {
    f.observed.afterLeave = async () => {}
    await f.write(first.group.id, { membership: 1 })
  }
  const { group } = await reopen(f, first.group.id)
  await arrived(group)
  expect(f.observed.leaves).toBe(2)
  await active(group)
  await onOther(f, group)
}, 60_000)

test('the switch waits while the recovery journal holds an entry', async () => {
  const f = await setup()
  const { group, changed } = await openGroup(f)
  const { recoveryJournal } = await f.ports(group.id)
  f.observed.afterStop = async () => {
    f.observed.afterStop = async () => {}
    const bytes = new Uint8Array([1])
    await recoveryJournal.put({ publishID: 'open', identity: bytes, content: bytes })
  }
  await commitMove({ f, group })
  await waitFor(() => expect(move(group)?.error).toBeDefined())
  expect((await f.read(group.id)).designatedHubURL).toBe(hubURL)
  expect(changed).not.toHaveBeenCalled()
  await recoveryJournal.clear('open')
  await arrived(group)
  await active(group)
  await onOther(f, group)
}, 60_000)

test('setHub ends when another move replaces its own', async () => {
  const f = await setup()
  const { group } = await openGroup(f)
  f.faults.alias = true
  const gate = Promise.withResolvers<void>()
  let checks = 0
  f.hub.beforeInfo = async () => {
    if (++checks > 1) await gate.promise
  }
  const refused = expect(group.setHub({ hub: otherURL })).rejects.toMatchObject({
    name: HubChangingError.name,
    reason: 'HUB_CHANGE_INTERRUPTED',
  })
  await waitFor(() => expect(checks).toBe(2))
  const hubStoreID = f.hub.storeID
  await commitMove({ f, group, value: target(f, { hubURL: 'https://third.example/', hubStoreID }) })
  await refused
  gate.resolve()
  await waitFor(() => expect(group.hubURL).toBe('https://third.example/'))
}, 60_000)

test('two setHub calls at once run one after the other', async () => {
  const f = await setup()
  const { group, changed } = await openGroup(f)
  const { commits } = f.hub
  await Promise.all([group.setHub({ hub: otherURL }), group.setHub({ hub: otherURL })])
  expect(f.hub.commits).toBe(commits + 1)
  expect(changed).toHaveBeenCalledOnce()
  await Promise.all([group.setHub({ hub: hubURL }), group.setHub({ hub: otherURL })])
  expect(changed).toHaveBeenCalledTimes(3)
  await active(group)
  await onOther(f, group)
}, 60_000)

for (const lost of ['the reply of the hub', 'the acceptance in storage'] as const) {
  test(`setHub reports an unknown result when ${lost} is lost and the group moves`, async () => {
    const f = await setup()
    const { device, group } = await openGroup(f)
    const failure =
      lost === 'the reply of the hub'
        ? HubClientErrors.create('HUB_UNREACHABLE')
        : StorageErrors.create('CONNECTION_DOWN')
    if (lost === 'the reply of the hub') {
      f.hub.repliesLost = true
      f.hub.lostReply = () => failure
    } else f.faults.markAccepted = failure
    await expect(group.setHub({ hub: otherURL })).rejects.toMatchObject({
      reason: 'COMMIT_OUTCOME_UNKNOWN',
      category: 'outcomeUnknown',
      cause: failure,
    })
    f.hub.repliesLost = false
    f.faults.markAccepted = null
    await device.networkChanged()
    await arrived(group)
    await active(group)
    await onOther(f, group)
  }, 90_000)
}

for (const outcome of ['forgotten', 'rejoined', 'disposed'] as const) {
  test(`setHub ends when the group is ${outcome} while the move waits`, async () => {
    const f = await setup()
    const { device, group } = await openGroup(f)
    const invite =
      outcome === 'rejoined' ? await rejoinInvite({ f, device, group, url: otherURL }) : undefined
    const gate = Promise.withResolvers<void>()
    const waiting = Promise.withResolvers<void>()
    let checks = 0
    f.other.beforeInfo = async () => {
      if (++checks === 1) return
      waiting.resolve()
      await gate.promise
    }
    const [reason, act] = {
      forgotten: ['GROUP_FORGET_INTERRUPTED', () => group.forget()] as const,
      rejoined: [
        'GROUP_REJOIN_INTERRUPTED',
        async () => {
          if (invite != null) await device.join(invite)
        },
      ] as const,
      disposed: ['DEVICE_DISPOSED', () => device.dispose()] as const,
    }[outcome]
    const refused = expect(group.setHub({ hub: otherURL })).rejects.toMatchObject({ reason })
    await waiting.promise
    await act()
    await refused
    gate.resolve()
    if (outcome !== 'rejoined') return
    await active(group)
    await onOther(f, group)
  }, 60_000)
}

test('an owed entry is committed once on the new hub', async () => {
  const f = await setup()
  const first = await openGroup(f)
  await saveMove({ f, device: first.device, groupID: first.group.id, readOwed: false })
  await addReceipt(f, first.group.id, { token: await f.token(first.group.id, 'owed') })
  const { group } = await reopen(f, first.group.id)
  await arrived(group)
  await active(group)
  await waitFor(async () => expect((await f.read(group.id)).receipts).toEqual([]))
  expect(await values(group)).toEqual(['owed'])
  expect(f.other.commits).toBe(1)
}, 60_000)

test('a rejoin takes the hub from the invite', async () => {
  const f = await setup()
  const { device, group, changed } = await openGroup(f)
  const invite = await rejoinInvite({ f, device, group, url: otherURL })
  const joined = await device.join(invite)
  expect(joined.hubURL).toBe(otherURL)
  expect(changed.mock.calls).toEqual([
    [{ groupID: group.id, previousURL: hubURL, hubURL: otherURL }],
  ])
  expect(await f.read(group.id)).toMatchObject({
    membership: 1,
    hubServerDIDHint: f.other.serverDID,
  })
  await active(group)
  await onOther(f, group)
}, 60_000)

for (const installs of [true, false]) {
  test(`a restart that fails after a rejoin lists the group until retryHubs starts it, installed ${installs}`, async () => {
    const refused = new Error('joined refused')
    let rejoining = false
    const f: Setup = await setup({
      hooks: {
        joined: async () => {
          if (!rejoining) return
          rejoining = false
          f.faults.records = true
          if (!installs) throw refused
        },
      },
    })
    const { device, group, changed, failed } = await openGroup(f)
    const invite = await rejoinInvite({ f, device, group, url: otherURL })
    rejoining = true
    const joining = device.join(invite)
    if (installs) expect(await joining).toBe(group)
    else await expect(joining).rejects.toBe(refused)
    expect(failed).toHaveBeenCalledOnce()
    expect(device.failedGroups()).toEqual([{ groupID: group.id, error: expect.any(Error) }])
    expect(changed).not.toHaveBeenCalled()
    f.faults.records = false
    await device.retryHubs()
    await active(group)
    expect(device.failedGroups()).toEqual([])
    if (installs) await onOther(f, group)
    else await onHub(f, group)
    expect(changed.mock.calls).toEqual(
      installs ? [[{ groupID: group.id, previousURL: hubURL, hubURL: otherURL }]] : [],
    )
  }, 60_000)
}

test('a restart that fails after a rolled-back forget lists the group until retryHubs starts it', async () => {
  const refused = new Error('forgotten refused')
  let refuses = true
  const f: Setup = await setup({
    hooks: {
      forgotten: async () => {
        if (!refuses) return
        refuses = false
        f.faults.records = true
        throw refused
      },
    },
  })
  const { device, group, changed, failed } = await openGroup(f)
  await expect(device.forget(group.id)).rejects.toBe(refused)
  expect(failed).toHaveBeenCalledOnce()
  expect(device.failedGroups()).toEqual([{ groupID: group.id, error: expect.any(Error) }])
  f.faults.records = false
  await device.retryHubs()
  await active(group)
  await onHub(f, group)
  expect(device.failedGroups()).toEqual([])
  expect(changed).not.toHaveBeenCalled()
  await device.forget(group.id)
  expect(device.group(group.id)).toBeUndefined()
}, 60_000)

test('the connection to the old hub closes when its last group has moved', async () => {
  const f = await setup()
  const { device, group } = await openGroup(f)
  const second = await device.createGroup({ hub: hubURL, anchored: false })
  await active(second)
  expect(f.leases()).toEqual([hubURL])
  await group.setHub({ hub: otherURL })
  await active(group)
  expect(f.leases()).toEqual([hubURL, otherURL])
  expect(f.other.released).toEqual([])
  await onHub(f, second)
  await second.setHub({ hub: otherURL })
  await active(second)
  expect(f.leases()).toEqual([otherURL])
  expect(f.hub.released).toEqual([hubURL])
  await onOther(f, group)
  await onOther(f, second)
  await group.setHub({ hub: hubURL })
  await active(group)
  await onHub(f, group)
  expect(f.leases()).toEqual([hubURL, otherURL])
}, 60_000)

test('a hub connection stays open until the group that leaves it has stopped', async () => {
  const f = await setup()
  const { group } = await openGroup(f)
  let atStop: Array<string> = []
  f.observed.beforeStopped = async () => {
    atStop = f.leases()
  }
  await group.forget()
  expect(atStop).toEqual([hubURL])
  expect(f.leases()).toEqual([])
}, 60_000)

test('a failed group and a move that waits keep their connections', async () => {
  const f = await setup()
  const { device, group, failed } = await openGroup(f)
  f.observed.fail(new Error('broken'))
  await waitFor(() => expect(failed).toHaveBeenCalledOnce())
  await waitFor(() => expect(f.observed.stops).toHaveLength(1))
  await device.retryHubs()
  await active(group)
  expect(f.hub.released).toEqual([])
  await commitMove({ f, group, value: target(f, { hubStoreID: 'elsewhere' }) })
  await waitForError(group, 'store')
  expect(f.leases()).toEqual([hubURL, otherURL])
  await device.networkChanged()
  await waitFor(() => expect(f.other.infoCalls).toBeGreaterThan(1))
  expect(f.other.released).toEqual([])
  await group.forget()
  await waitFor(() => expect(f.leases()).toEqual([]))
}, 60_000)

test('a rejoin to another hub closes the connection to the old one', async () => {
  const f = await setup()
  const { device, group } = await openGroup(f)
  await device.join(await rejoinInvite({ f, device, group, url: otherURL }))
  await active(group)
  expect(f.leases()).toEqual([otherURL])
  await onOther(f, group)
}, 60_000)

test('a hub that failed its check or lost its commit keeps no connection', async () => {
  const f = await setup()
  const { device, group } = await openGroup(f)
  const local = await device.createGroup()
  await active(local)
  f.other.unreachable = true
  for (const moving of [group, local]) {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const calls = f.other.infoCalls
    const refused = expect(moving.setHub({ hub: otherURL })).rejects.toMatchObject({
      name: 'HubUnavailableError',
    })
    await waitFor(() => expect(f.other.infoCalls).toBeGreaterThan(calls))
    await vi.advanceTimersByTimeAsync(30_000)
    await refused
    vi.useRealTimers()
    await waitFor(() => expect(f.leases()).toEqual([hubURL]))
  }
  f.other.unreachable = false
  let after = 0
  f.other.beforeInfo = async () => {
    f.other.beforeInfo = async () => {}
    after = f.other.infoCalls
    await f.write(group.id, { membership: 1 })
  }
  await expect(group.setHub({ hub: otherURL })).rejects.toBeInstanceOf(Error)
  expect(after).toBeGreaterThan(0)
  await waitFor(() => expect(f.leases()).toEqual([hubURL]))
}, 60_000)

test('a group that cannot be created on a hub keeps no connection to it', async () => {
  const f = await setup({
    controllerSigner: {
      controllerKey: async () => {
        throw new Error('Unexpected key request')
      },
      signController: async () => null,
    },
  })
  const { device } = await f.open()
  await expect(device.createGroup({ hub: hubURL })).rejects.toThrow('chain')
  expect(f.hub.released).toEqual([hubURL])
  expect(f.leases()).toEqual([])
}, 60_000)

test('a hub used again while its connection closes gets a new one', async () => {
  const f = await setup()
  const { device, group } = await openGroup(f)
  const closing = Promise.withResolvers<void>()
  f.hub.beforeReleased = () => closing.promise
  await group.forget()
  expect(f.hub.released).toEqual([hubURL])
  await device.retryHubs()
  const next = await device.createGroup({ hub: hubURL, anchored: false })
  expect(f.leases()).toEqual([])
  closing.resolve()
  await active(next)
  expect(f.leases()).toEqual([hubURL])
  await onHub(f, next)
}, 60_000)

for (const action of ['forget', 'rejoin'] as const) {
  test(`${action} finishes while a move waits for a message`, async () => {
    const f = await setup()
    const { device, group } = await openGroup(f)
    const invite = await rejoinInvite({ f, device, group, url: hubURL })
    f.faults.alias = true
    const checked = Promise.withResolvers<void>()
    const checking = Promise.withResolvers<void>()
    f.hub.beforeInfo = () => {
      checking.resolve()
      return checked.promise
    }
    await commitMove({ f, group, value: target(f, { hubStoreID: f.hub.storeID }) })
    await checking.promise
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    f.hub.beforeLive = async () => {
      f.hub.beforeLive = async () => {}
      entered.resolve()
      await gate.promise
    }
    const sending = expect(group.protocol('app').dispatch('live', {})).rejects.toThrow()
    await entered.promise
    checked.resolve()
    await waitFor(() => expect(f.observed.refusals).toHaveLength(1))
    expect(f.observed.stops).toEqual([])
    if (action === 'forget') await group.forget()
    else await device.join(invite)
    await sending
    gate.resolve()
    expect(f.observed.stops[0]).toMatchObject({
      message: expect.stringContaining(action === 'forget' ? 'forgotten' : 'rejoining'),
    })
    const record = await f.read(group.id)
    if (action === 'forget') {
      expect(record.status).toBe('forgotten')
      return
    }
    expect(record).toMatchObject({ membership: 1, hubChange: null, designatedHubURL: hubURL })
    await active(group)
    await onHub(f, group)
    await group.protocol('app').dispatch('note', { data: { text: 'later' } })
    await waitFor(() => expect(f.delivered).toContain('later'))
  }, 60_000)
}

test('a message that is never accepted delays a move for 30 seconds', async () => {
  const f = await setup()
  const { group } = await openGroup(f)
  const { gate, sending } = await blockMessage(f, group)
  const refused = expect(sending).rejects.toMatchObject({
    name: 'HubUnavailableError',
    reason: 'HUB_CALL_INTERRUPTED',
  })
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  await commitMove({ f, group })
  await waitFor(() => expect(f.observed.refusals).toHaveLength(1))
  await vi.advanceTimersByTimeAsync(29_000)
  expect(f.observed.stops).toEqual([])
  await vi.advanceTimersByTimeAsync(1000)
  await waitFor(() => expect(f.observed.stops).toHaveLength(1))
  vi.useRealTimers()
  await refused
  gate.resolve()
  await arrived(group)
  await active(group)
  await onOther(f, group)
}, 60_000)
