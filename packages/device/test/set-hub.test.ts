import { blake3B64U } from '@kokuin/crypto'
import type { MultiKeyIdentity } from '@kokuin/token'
import { createCrashingStorage, createMemoryDeviceWorld } from '@kumiai/device-testing'
import type { HubLikeEvent, ReconnectingDeviceHub } from '@kumiai/hub-client'
import type { HubConnectionGate, HubPublishParams, LogHub } from '@kumiai/hub-tunnel'
import {
  commitInvite,
  commitLedgerEntries,
  createInvite,
  createKeyPackageBundle,
  processWelcome,
  ROLE_ENTRY_TYPE,
  removeMember,
  signLedgerEntry,
} from '@kumiai/mls'
import { type MemoryScope, randomDeviceIdentity } from '@kumiai/mls-rpc-testing'
import { getErrorDetails } from '@sozai/error'
import { EventEmitter } from '@sozai/event'
import { getLogger, type Logger } from '@sozai/log'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import { encodeCommitRecord } from '../src/commit-record.js'
import * as commitsModule from '../src/commits.js'
import { createDevice } from '../src/device.js'
import type { Device, DeviceGroup, DeviceHandlers, DeviceHooks } from '../src/device-types.js'
import { decodeRequest, signInvite } from '../src/envelope.js'
import {
  AnchoredHubChangeError,
  GroupForgottenError,
  GroupRecordConflictError,
  HubChangeUnsupportedError,
  HubChangingError,
  HubUnavailableError,
  ShutdownError,
} from '../src/errors.js'
import * as runtimeModule from '../src/group-runtime.js'
import * as localLogModule from '../src/local-log-hub.js'
import type { GroupRecord } from '../src/records.js'
import type { DeviceStorage } from '../src/storage.js'

const protocols = {
  app: {
    ping: { type: 'event' as const, retain: 'log' as const },
    note: {
      type: 'event' as const,
      retain: 'log' as const,
      data: {
        type: 'object' as const,
        properties: { text: { type: 'string' as const } },
        required: ['text'] as const,
        additionalProperties: false as const,
      },
    },
  },
}
type Protocols = typeof protocols
type Storage = Awaited<ReturnType<ReturnType<typeof createMemoryDeviceWorld>['open']>>

const hubURL = 'https://hub.example/'
const otherURL = 'https://other.example/'
const cleanup: Array<() => unknown> = []
afterEach(async () => {
  vi.useRealTimers()
  for (const close of cleanup.splice(0).reverse()) await close()
  vi.restoreAllMocks()
})
const waitFor = (callback: () => unknown) => vi.waitFor(callback, { timeout: 20_000 })
const isCommit = (params: HubPublishParams) => 'expectedHead' in params

const noteText = (data: Uint8Array): string | undefined =>
  JSON.parse(new TextDecoder().decode(data)).payload.data?.text

type OpenSubscriptions = { receiving: number; owners: Array<AbortSignal | undefined> }
const noSubscriptions = (): OpenSubscriptions => ({ receiving: 0, owners: [] })
const countOpen = ({ receiving, owners }: OpenSubscriptions) =>
  receiving + owners.filter((signal) => signal?.aborted !== true).length
const trackOpen = (log: LogHub, open: OpenSubscriptions): LogHub => ({
  ...log,
  subscribe: async (params) => {
    open.owners.push(params.ownerSignal)
    await log.subscribe(params)
  },
  receive: (params) => {
    const subscription = log.receive(params)
    open.receiving++
    let closed = false
    return {
      ...subscription,
      return: () => {
        if (!closed) open.receiving--
        closed = true
        subscription.return?.()
      },
    }
  },
})

async function createHub(serverDID: string) {
  const storage = await createMemoryDeviceWorld().open()
  const store = (await storage.group(storage.base, 'hub')).localLog
  const open = noSubscriptions()
  const log = trackOpen(localLogModule.createLocalLogHub({ store }), open)
  const events = new EventEmitter<{ status: HubLikeEvent }>()
  const asked = Promise.withResolvers<void>()
  let back = Promise.withResolvers<void>()
  const hub = {
    storeID: await store.storeID(),
    open,
    down: false,
    unreachable: false,
    commits: 0,
    messages: 0,
    infoCalls: 0,
    asked: asked.promise,
    beforeInfo: async () => {},
    onOpen: () => {},
    onDispose: () => {},
    lose: () => {
      hub.down = true
      back = Promise.withResolvers()
      events.fire('status', { type: 'disconnected' })
    },
    restore: () => {
      hub.down = false
      back.resolve()
      events.fire('status', { type: 'connected' })
    },
    lease: (): ReconnectingDeviceHub => lease,
  }
  const online = async <TValue>(fn: () => Promise<TValue>): Promise<TValue> => {
    if (hub.down) await back.promise
    return fn()
  }
  const refuse = async () => {
    throw new Error('Unexpected chain call')
  }
  let gate: HubConnectionGate | undefined
  const lease: ReconnectingDeviceHub = {
    ...log,
    get connected() {
      return !hub.down
    },
    get connectionGate() {
      return gate
    },
    events,
    chain: {
      audience: serverDID,
      register: refuse,
      bind: refuse,
      prove: refuse,
      info: refuse,
      control: refuse,
    },
    info: async () => {
      hub.infoCalls++
      asked.resolve()
      await hub.beforeInfo()
      if (hub.unreachable) throw new Error('hub connection refused')
      return online(async () => ({ storeID: hub.storeID }))
    },
    publish: (params) =>
      online(async () => {
        const result = await log.publish(params)
        if (isCommit(params)) hub.commits++
        else if ('retain' in params && params.retain === 'log') hub.messages++
        return result
      }),
    fetchTopic: (params) => online(() => log.fetchTopic(params)),
    subscribe: (params) =>
      online(async () => {
        hub.onOpen()
        await log.subscribe(params)
      }),
    receive: (params) => {
      hub.onOpen()
      return log.receive(params)
    },
    pinStoreID: (storeID) => {
      if (storeID !== hub.storeID) throw new Error('Unexpected hub store')
      gate ??= {
        expectedStoreID: storeID,
        ready: () => online(async () => {}),
        drained: async () => {},
      }
    },
    reconnect: async () => !hub.down,
    retryNow: async () => !hub.down,
    dispose: async () => hub.onDispose(),
  }
  return hub
}

function observe() {
  const runtimes: Array<Pick<runtimeModule.GroupRuntime<Protocols>, 'status'>> = []
  const holds: Array<Error> = []
  const refusals: Array<Error> = []
  const stops: Array<unknown> = []
  const local = noSubscriptions()
  const observed = {
    runtimes,
    holds,
    refusals,
    stops,
    local,
    fail: (_error: Error) => {},
    afterStop: async () => {},
    afterSettle: async () => {},
    beforeStopped: async () => {},
    running: () => runtimes.filter((runtime) => !runtime.status().stopped),
  }
  const createLog = localLogModule.createLocalLogHub
  vi.spyOn(localLogModule, 'createLocalLogHub').mockImplementation((params) =>
    trackOpen(createLog(params), local),
  )
  const createRuntime = runtimeModule.createGroupRuntime
  vi.spyOn(runtimeModule, 'createGroupRuntime').mockImplementation((params) => {
    const runtime = createRuntime({
      ...params,
      settle: async (peer, signal) => {
        await params.settle?.(peer, signal)
        await observed.afterSettle()
      },
      stopped: async () => {
        await params.stopped?.()
        await observed.beforeStopped()
      },
    })
    observed.fail = (error) => params.onFailure?.(error)
    const stop = runtime.stop
    runtime.stop = async (error, options) => {
      stops.push(error)
      await stop(error, options)
      if (error instanceof HubChangingError) await observed.afterStop()
    }
    runtimes.push(runtime)
    return runtime
  })
  const createCommits = commitsModule.createDeviceGroupCommits
  vi.spyOn(commitsModule, 'createDeviceGroupCommits').mockImplementation((params) => {
    const commits = createCommits(params)
    return {
      ...commits,
      hold: (error) => {
        const release = commits.hold(error)
        holds.push(error)
        return release
      },
      refuseSends: (error) => {
        const refusal = commits.refuseSends(error)
        refusals.push(error)
        return refusal
      },
    }
  })
  return observed
}

type SetupParams = {
  storage?: Storage
  handlers?: DeviceHandlers<Protocols>
  hooks?: DeviceHooks<MemoryScope>
  logger?: Logger
}
async function setup(params: SetupParams = {}) {
  const base = params.storage ?? (await createMemoryDeviceWorld().open())
  const identity = await randomDeviceIdentity()
  const serverDID = (await randomDeviceIdentity()).id
  const hub = await createHub(serverDID)
  const other = await createHub(serverDID)
  const observed = observe()
  const faults = {
    messages: false,
    commitReply: false,
    records: false,
    put: async () => {},
    detach: async () => {},
  }
  const delivered: Array<string> = []
  let lost = false
  const wrap = (storage: Storage): DeviceStorage<MemoryScope> => ({
    ...storage,
    device: async (scope) => {
      if (faults.records && scope === storage.base) throw new Error('record read failed')
      return storage.device(scope)
    },
    group: async (scope, groupID) => {
      const ports = await storage.group(scope, groupID)
      return {
        ...ports,
        appOutbox: {
          ...ports.appOutbox,
          put: async (entry) => {
            await faults.put()
            await ports.appOutbox.put(entry)
          },
          remove: async (seq) => {
            const entry = (await ports.appOutbox.list()).find((entry) => entry.seq === seq)
            await ports.appOutbox.remove(seq)
            const text = entry?.protocol === 'app' ? noteText(entry.data) : undefined
            if (text != null) delivered.push(text)
          },
        },
        localLog: {
          ...ports.localLog,
          publish: async (input) => {
            if (faults.messages && !('expectedHead' in input))
              throw new Error('local connection lost')
            const result = await ports.localLog.publish(input)
            lost = faults.commitReply && 'expectedHead' in input
            if (lost) throw new Error('local connection lost')
            return result
          },
          fetchTopic: async (input) => {
            if (faults.commitReply && lost) throw new Error('local connection lost')
            return ports.localLog.fetchTopic(input)
          },
        },
      }
    },
    detachSource: async (tx, groupID) => {
      await faults.detach()
      await storage.detachSource(tx, groupID)
    },
  })
  const open = async (storage: Storage = base) => {
    const device = await createDevice({
      identity,
      storage: wrap(storage),
      runtime: createRuntime({
        fetch: async () => Response.json({ did: serverDID, protocols: {} }),
      }),
      protocols,
      handlers:
        params.handlers ?? (() => ({ app: { ping: async () => {}, note: async () => {} } })),
      hooks: params.hooks,
      logger: params.logger,
      hubs: { acquire: (input) => (input.hubURL === hubURL ? hub.lease() : other.lease()) },
    })
    const events = { changed: vi.fn(), failed: vi.fn() }
    device.events.on('hubChanged', events.changed)
    device.events.on('groupFailed', events.failed)
    if (storage === base) cleanup.push(() => device.dispose())
    return { device, ...events }
  }
  const read = async (groupID: string): Promise<GroupRecord> => {
    const record = await (await base.device(base.base)).groups.get(groupID)
    if (record == null) throw new Error('Missing record')
    return record
  }
  return {
    base,
    identity,
    hub,
    other,
    observed,
    faults,
    delivered,
    open,
    read,
    write: async (groupID: string, changes: Partial<GroupRecord>) => {
      const records = (await base.device(base.base)).groups
      expect(await records.replace({ ...(await read(groupID)), ...changes })).toBe(true)
    },
    ports: (groupID: string) => base.group(base.base, groupID),
    unsent: async (groupID: string) =>
      (await (await base.group(base.base, groupID)).appOutbox.list())
        .filter((entry) => entry.protocol === 'app')
        .map((entry) => noteText(entry.data)),
    token: (groupID: string, value: string) =>
      signLedgerEntry({
        identity,
        entry: { type: 'app.value', groupID, subject: identity.id, value },
      }),
  }
}
type Setup = Awaited<ReturnType<typeof setup>>

const active = (group: DeviceGroup<Protocols>) =>
  waitFor(() => expect(group.health()).toMatchObject({ running: true, activation: 'active' }))
const values = async (group: DeviceGroup<Protocols>) =>
  (await group.snapshot()).ledger
    .filter((entry) => entry.verified.entry.type === 'app.value')
    .map((entry) => entry.verified.entry.value)
const commitValue = async (f: Setup, group: DeviceGroup<Protocols>, value: string) =>
  group.commitLedger({ tokens: [await f.token(group.id, value)] })

async function onLocalLog(f: Setup, group: DeviceGroup<Protocols>) {
  expect(group.hubURL).toBeNull()
  expect(await f.read(group.id)).toMatchObject({
    designatedHubURL: null,
    source: { hubURL: null, hubStoreID: null },
  })
  const commits = f.hub.commits
  await commitValue(f, group, `local-${crypto.randomUUID()}`)
  expect(f.hub.commits).toBe(commits)
}
async function onHub(f: Setup, group: DeviceGroup<Protocols>) {
  expect(group.hubURL).toBe(hubURL)
  expect(await f.read(group.id)).toMatchObject({
    designatedHubURL: hubURL,
    source: { hubURL, hubStoreID: f.hub.storeID, logSource: `hub:${f.hub.storeID}` },
  })
  const commits = f.hub.commits
  await commitValue(f, group, `hub-${crypto.randomUUID()}`)
  expect(f.hub.commits).toBeGreaterThan(commits)
}

async function addReceipt(f: Setup, groupID: string, input: { token?: string; removed?: string }) {
  const state = await (await f.base.store(f.base.base)).get(groupID)
  if (state == null || state.deleted) throw new Error('Missing state')
  const kind = input.token == null ? ('remove' as const) : ('ledger' as const)
  await f.write(groupID, {
    receipts: [
      {
        publishID: 'owed',
        outcome: 'recovered',
        kind,
        bodies: input.token == null ? [] : [input.token],
        journal: encodeCommitRecord({
          kind,
          candidate: state.serialized,
          added: [],
          removed: input.removed == null ? [] : [input.removed],
        }),
      },
    ],
  })
}

type AddMemberParams = {
  group: DeviceGroup<Protocols>
  identity: MultiKeyIdentity
  before?: Promise<void>
}
async function addMember({ group, identity, before }: AddMemberParams) {
  const member = await randomDeviceIdentity()
  const keyPackageBundle = await createKeyPackageBundle({ identity: member, now: Date.now })
  let added: Awaited<ReturnType<typeof commitInvite>> | undefined
  await group.commit({
    build: async ({ group }) => {
      await before
      const { invite } = await createInvite({
        group,
        identity,
        recipientDID: member.id,
        permission: 'admin',
      })
      added = await commitInvite({
        group,
        identity,
        invite,
        keyPackage: keyPackageBundle.publicPackage,
        now: Date.now,
      })
      return { kind: 'invite', result: added, invite: new Uint8Array([1]) }
    },
  })
  if (added == null) throw new Error('Missing invite')
  const { group: handle } = await processWelcome({
    identity: member,
    invite: added.invite,
    welcome: added.welcomeMessage,
    keyPackageBundle,
  })
  return { member, handle }
}

test('moves kept state to the hub and keeps messages that were not sent', async () => {
  const f = await setup()
  const { device, changed, failed } = await f.open()
  const group = await device.createGroup()
  const app = group.protocol('app')
  await app.dispatch('note', { data: { text: 'sent' } })
  await commitValue(f, group, 'before')
  await waitFor(() => expect(f.delivered).toEqual(['sent']))
  f.faults.messages = true
  await app.dispatch('note', { data: { text: 'first' } })
  await app.dispatch('note', { data: { text: 'second' } })
  expect(await f.unsent(group.id)).toEqual(['first', 'second'])
  const seen: Array<string | null> = []
  device.events.on('hubChanged', () => {
    seen.push(group.hubURL)
    f.hub.lose()
  })
  await group.setHub({ hub: 'HTTPS://hub.example:443' })
  expect(changed.mock.calls).toEqual([[{ groupID: group.id, previousURL: null, hubURL }]])
  expect(seen).toEqual([hubURL])
  expect(await f.unsent(group.id)).toEqual(['first', 'second'])
  f.hub.restore()
  await waitFor(() => expect(group.health()).toMatchObject({ hub: 'connected', blocked: null }))
  await active(group)
  await onHub(f, group)
  expect(await values(group)).toContain('before')
  await waitFor(() => expect(f.delivered).toEqual(['sent', 'first', 'second']))
  expect(f.hub.messages).toBeGreaterThanOrEqual(2)
  expect((await f.read(group.id)).hubServerDIDHint).toBe(
    await (await f.base.device(f.base.base)).hubs.getServerDID(hubURL),
  )
  expect(failed).not.toHaveBeenCalled()
}, 60_000)

test('changes the hub of a group that is still starting without reporting a failure', async () => {
  const f = await setup()
  const gate = Promise.withResolvers<void>()
  const settling = Promise.withResolvers<void>()
  f.observed.afterSettle = () => {
    f.observed.afterSettle = async () => {}
    settling.resolve()
    return gate.promise
  }
  const { device, failed } = await f.open()
  const group = await device.createGroup()
  await settling.promise
  await group.setHub({ hub: hubURL })
  gate.resolve()
  await active(group)
  await onHub(f, group)
  expect(failed).not.toHaveBeenCalled()
}, 30_000)

test('keeps an owed ledger entry and a message that was opened but not handled', async () => {
  let ready = false
  const handled = vi.fn()
  const attempted = vi.fn()
  const f = await setup({
    handlers: () => ({
      app: {
        ping: async () => {
          attempted()
          if (!ready) throw new Error('not ready')
          handled()
        },
        note: async () => {},
      },
    }),
  })
  const first = await f.open()
  const { id } = await first.device.createGroup()
  await first.device.dispose()
  const store = await f.base.store(f.base.base)
  const state = await store.get(id)
  if (state == null || state.deleted) throw new Error('Missing state')
  const source = (await f.read(id)).source?.logSource
  expect(
    await store.saveOpened({
      groupID: id,
      serialized: state.serialized,
      stateVersion: state.stateVersion + 1,
      expected: { epoch: state.serialized.epoch, stateVersion: state.stateVersion },
      record: {
        frame: { id: 'opened', topicID: 'topic', protocol: 'app', segment: 0, position: '5' },
        payload: new TextEncoder().encode(
          JSON.stringify({ payload: { typ: 'event', prc: 'ping' } }),
        ),
        senderDID: (await randomDeviceIdentity()).id,
      },
    }),
  ).toBe(true)
  const { device } = await f.open()
  const group = device.group(id)
  if (group == null) throw new Error('Missing group')
  await active(group)
  await waitFor(() => expect(attempted).toHaveBeenCalled())
  await addReceipt(f, id, { token: await f.token(id, 'owed') })
  await group.setHub({ hub: hubURL })
  expect((await f.read(id)).receipts).toEqual([])
  expect(await values(group)).toEqual(['owed'])
  const ports = await f.ports(id)
  expect(await ports.pendingFrames.listDetached()).toEqual([
    { id: 'opened', source, position: '5' },
  ])
  expect(handled).not.toHaveBeenCalled()
  ready = true
  await group.retryDelivery()
  await waitFor(async () => expect(await ports.pendingFrames.list()).toEqual([]))
  expect(handled).toHaveBeenCalledOnce()
}, 60_000)

test('a hub lost right after the switch leaves a group that works when it returns', async () => {
  const f = await setup()
  const { device } = await f.open()
  const group = await device.createGroup()
  await active(group)
  device.events.on('hubChanged', () => f.hub.lose())
  await group.setHub({ hub: hubURL })
  await group.protocol('app').dispatch('ping')
  expect(group.health()).toMatchObject({ hub: 'connecting', activation: 'pending' })
  expect(await (await f.ports(group.id)).appOutbox.list()).toHaveLength(1)
  f.hub.restore()
  await waitFor(() => expect(group.health()).toMatchObject({ hub: 'connected', blocked: null }))
  await onHub(f, group)
  await waitFor(async () => expect(await (await f.ports(group.id)).appOutbox.list()).toEqual([]))
}, 60_000)

test('a storage error in the restart is reported and retryHubs starts the group', async () => {
  const f = await setup()
  const { device, changed, failed } = await f.open()
  const group = await device.createGroup()
  await active(group)
  f.faults.messages = true
  await group.protocol('app').dispatch('ping')
  device.events.on('hubChanged', () => {
    f.faults.records = true
  })
  await group.setHub({ hub: hubURL })
  expect(changed).toHaveBeenCalledOnce()
  expect(failed).toHaveBeenCalledOnce()
  expect(device.failedGroups()).toEqual([{ groupID: group.id, error: expect.any(Error) }])
  expect(group.hubURL).toBe(hubURL)
  expect(group.health()).toMatchObject({ running: false, blocked: { reason: 'failed' } })
  expect(await (await f.ports(group.id)).appOutbox.list()).toHaveLength(1)
  f.faults.records = false
  await device.retryHubs()
  await active(group)
  expect(device.failedGroups()).toEqual([])
  await onHub(f, group)
  await waitFor(async () => expect(await (await f.ports(group.id)).appOutbox.list()).toEqual([]))
}, 60_000)

type RejoinParams = {
  f: Setup
  device: Device<Protocols>
  group: DeviceGroup<Protocols>
}
async function signRejoin({ f, device, group }: RejoinParams): Promise<Uint8Array> {
  const { member, handle } = await addMember({ group, identity: f.identity })
  const leafIndex = handle.findMemberLeafIndex(f.identity.id)
  if (leafIndex == null) throw new Error('Missing leaf')
  const { newGroup } = await removeMember({
    group: handle,
    identity: member,
    leafIndex,
    ledgerEntries: [
      await signLedgerEntry({
        identity: member,
        entry: {
          type: ROLE_ENTRY_TYPE,
          groupID: group.id,
          subject: f.identity.id,
          value: 'member',
        },
      }),
    ],
  })
  const { request } = await device.prepareJoin()
  const { invite } = await createInvite({
    group: newGroup,
    identity: member,
    recipientDID: f.identity.id,
    permission: 'admin',
  })
  const added = await commitInvite({
    group: newGroup,
    identity: member,
    invite,
    keyPackage: decodeRequest(request),
    now: Date.now,
  })
  return signInvite({
    identity: member,
    recipient: f.identity.id,
    requestDigest: await blake3B64U({ input: request }),
    body: {
      groupID: group.id,
      anchored: false,
      hubURL,
      hubServerDID: member.id,
      hubStoreID: 'store',
      inviter: member.id,
      invite: added.invite,
      welcome: added.welcomeMessage,
    },
  })
}

test('an invite used to rejoin while the hub is checked is respected', async () => {
  const f = await setup()
  const { device } = await f.open()
  const group = await device.createGroup()
  const bytes = await signRejoin({ f, device, group })
  const gate = Promise.withResolvers<void>()
  f.hub.beforeInfo = () => gate.promise
  const changing = group.setHub({ hub: hubURL })
  const refused = expect(changing).rejects.toBeInstanceOf(HubChangeUnsupportedError)
  await f.hub.asked
  await device.join(bytes)
  gate.resolve()
  await refused
  expect((await f.read(group.id)).membership).toBe(1)
  expect(f.observed.running()).toHaveLength(1)
  await active(group)
  await onLocalLog(f, group)
}, 60_000)

test('network events and retries during the change leave one peer on the saved source', async () => {
  const entered = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  const f = await setup({
    hooks: {
      commitLost: async () => {
        entered.resolve()
        await gate.promise
      },
    },
  })
  const { device, failed } = await f.open()
  const group = await device.createGroup()
  await active(group)
  await addReceipt(f, group.id, { removed: f.identity.id })
  const work: Array<Promise<void>> = []
  const disturb = () => {
    work.push(device.networkChanged(), device.retryHubs())
  }
  f.observed.afterStop = async () => disturb()
  f.faults.detach = async () => disturb()
  device.events.on('hubChanged', disturb)
  const changing = group.setHub({ hub: hubURL })
  await entered.promise
  disturb()
  gate.resolve()
  await changing
  await Promise.all(work)
  expect(work).toHaveLength(8)
  expect(f.observed.running()).toHaveLength(1)
  await active(group)
  await onHub(f, group)
  expect(failed).not.toHaveBeenCalled()
}, 60_000)

for (const step of ['settle', 'send', 'start'] as const) {
  test(`a runtime failure in the ${step} step during a retry leaves one peer`, async () => {
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    const pause = async () => {
      entered.resolve()
      await gate.promise
    }
    const f = await setup({ hooks: { commitLost: pause } })
    const { device } = await f.open()
    const group = await device.createGroup()
    await active(group)
    expect(f.observed.local.receiving).toBe(1)
    const failure = new Error(step === 'start' ? 'record read failed' : 'runtime failed')
    const retries: Array<Promise<void>> = []
    device.events.on('groupFailed', ({ error }) => {
      expect(error).toEqual(failure)
      f.faults.records = false
      retries.push(device.retryHubs())
    })
    if (step === 'settle') await addReceipt(f, group.id, { removed: f.identity.id })
    if (step === 'send') f.faults.put = pause
    if (step === 'start')
      device.events.on('hubChanged', () => {
        f.faults.records = true
      })
    const sending = Promise.allSettled(
      step === 'send' ? [group.protocol('app').dispatch('note', { data: { text: 'held' } })] : [],
    )
    if (step === 'send') await entered.promise
    const changing = Promise.allSettled([group.setHub({ hub: hubURL })])
    if (step === 'settle') await entered.promise
    if (step === 'send') await waitFor(() => expect(f.observed.refusals).toHaveLength(1))
    if (step !== 'start') {
      f.observed.fail(failure)
      await waitFor(() => expect(retries).toHaveLength(1))
    }
    gate.resolve()
    const [result] = await changing
    if (step === 'send') expect(await sending).toEqual([{ status: 'rejected', reason: failure }])
    await waitFor(() => expect(retries).toHaveLength(1))
    await Promise.all(retries)
    await active(group)
    expect(device.failedGroups()).toEqual([])
    expect(f.observed.running()).toHaveLength(1)
    if (step === 'settle') {
      expect(result).toEqual({ status: 'rejected', reason: failure })
      expect(f.observed.local.receiving).toBe(1)
      expect(countOpen(f.hub.open)).toBe(0)
      await onLocalLog(f, group)
      await group.setHub({ hub: hubURL })
      await active(group)
    } else {
      expect(result.status).toBe('fulfilled')
    }
    expect(f.observed.running()).toHaveLength(1)
    expect(countOpen(f.observed.local)).toBe(0)
    expect(f.hub.open.receiving).toBe(1)
    await onHub(f, group)
  }, 60_000)
}

test('an admitted message is accepted before the group stops and is sent once', async () => {
  const f = await setup()
  const { device } = await f.open()
  const group = await device.createGroup()
  await active(group)
  const app = group.protocol('app')
  const entered = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  f.faults.messages = true
  f.faults.put = async () => {
    entered.resolve()
    await gate.promise
  }
  const sending = app.dispatch('note', { data: { text: 'held' } })
  await entered.promise
  f.faults.put = async () => {}
  const changing = group.setHub({ hub: hubURL })
  await waitFor(() => expect(f.observed.refusals).toHaveLength(1))
  await expect(app.dispatch('note', { data: { text: 'refused' } })).rejects.toMatchObject({
    name: HubChangingError.name,
    reason: 'HUB_CHANGING',
  })
  expect(f.observed.stops).toEqual([])
  expect(await f.unsent(group.id)).toEqual([])
  gate.resolve()
  await sending
  await changing
  await app.dispatch('note', { data: { text: 'after' } })
  expect(f.observed.stops[0]).toMatchObject({
    name: HubChangingError.name,
    reason: 'HUB_CHANGE_INTERRUPTED',
  })
  await waitFor(() => expect(f.delivered).toEqual(['held', 'after']))
  expect(await f.unsent(group.id)).toEqual([])
  await onHub(f, group)
}, 60_000)

test('a message during the switch is refused, leaves no entry and can be sent again', async () => {
  const f = await setup()
  const { device } = await f.open()
  const group = await device.createGroup()
  await active(group)
  const app = group.protocol('app')
  f.faults.detach = async () => {
    await expect(app.dispatch('note', { data: { text: 'again' } })).rejects.toMatchObject({
      name: HubChangingError.name,
      reason: 'HUB_CHANGING',
    })
    expect(await f.unsent(group.id)).toEqual([])
  }
  await group.setHub({ hub: hubURL })
  await app.dispatch('note', { data: { text: 'again' } })
  await waitFor(() => expect(f.delivered).toEqual(['again']))
  await onHub(f, group)
}, 60_000)

async function expectRefused(group: DeviceGroup<Protocols>, reason: string) {
  const build = vi.fn(async () => {
    throw new Error('The commit was built')
  })
  const calls = {
    commit: group.commit({ build }),
    recover: group.recover(),
    retryDelivery: group.retryDelivery(),
  }
  for (const [name, call] of Object.entries(calls)) {
    const error = await call.catch((error: unknown) => error)
    expect({ name, details: getErrorDetails(error) }).toMatchObject({
      name,
      details: { reason, category: 'unavailable' },
    })
  }
  expect(build).not.toHaveBeenCalled()
}

test('calls made while the hub switches are refused and build nothing', async () => {
  const f = await setup()
  const { device } = await f.open()
  const group = await device.createGroup()
  await active(group)
  const detached = vi.fn(() => expectRefused(group, 'HUB_CHANGING'))
  f.faults.detach = detached
  await group.setHub({ hub: hubURL })
  expect(detached).toHaveBeenCalledOnce()
  await onHub(f, group)
}, 60_000)

test('calls made while a group rejoins are refused, and a running call reports an unknown outcome', async () => {
  let rejoining: (() => Promise<void>) | undefined
  const joined = vi.fn(async () => {
    await rejoining?.()
  })
  const f = await setup({ hooks: { joined } })
  const { device } = await f.open()
  const group = await device.createGroup()
  await active(group)
  const invite = await signRejoin({ f, device, group })
  const entered = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  const running = group
    .commit({
      build: async () => {
        entered.resolve()
        await released.promise
        throw new Error('The commit was stopped')
      },
    })
    .catch((error: unknown) => {
      released.resolve()
      return error
    })
  await entered.promise
  const refused = vi.fn(() => expectRefused(group, 'GROUP_REJOINING'))
  rejoining = refused
  await device.join(invite)
  expect(refused).toHaveBeenCalledOnce()
  expect(getErrorDetails(await running)).toMatchObject({
    reason: 'GROUP_REJOIN_INTERRUPTED',
    category: 'outcomeUnknown',
  })
  await active(group)
  await onLocalLog(f, group)
}, 60_000)

test('a message that is never accepted ends the change before the group stops', async () => {
  const f = await setup()
  const { device } = await f.open()
  const group = await device.createGroup()
  await active(group)
  const entered = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  f.faults.put = async () => {
    entered.resolve()
    await gate.promise
  }
  const sending = group.protocol('app').dispatch('note', { data: { text: 'slow' } })
  await entered.promise
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const refused = expect(group.setHub({ hub: hubURL })).rejects.toMatchObject({
    reason: 'GROUP_SENDS_PENDING',
  })
  await waitFor(() => expect(f.observed.refusals).toHaveLength(1))
  await vi.advanceTimersByTimeAsync(30_000)
  await refused
  vi.useRealTimers()
  expect(f.observed.stops).toEqual([])
  expect(f.observed.running()).toHaveLength(1)
  f.faults.put = async () => {}
  await onLocalLog(f, group)
  f.faults.messages = true
  await group.protocol('app').dispatch('note', { data: { text: 'next' } })
  const changing = group.setHub({ hub: hubURL })
  await waitFor(() => expect(f.observed.refusals).toHaveLength(2))
  expect(f.observed.stops).toEqual([])
  gate.resolve()
  await sending
  await changing
  await waitFor(() => expect([...f.delivered].sort()).toEqual(['next', 'slow']))
  await onHub(f, group)
}, 60_000)

test('a started commit finishes before the change and a later one is refused', async () => {
  const f = await setup()
  const { device } = await f.open()
  const group = await device.createGroup()
  const built = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  const token = await f.token(group.id, 'started')
  const started = group.commit({
    build: async ({ group }) => {
      built.resolve()
      await gate.promise
      return {
        kind: 'ledger',
        result: await commitLedgerEntries({ group, identity: f.identity, tokens: [token] }),
      }
    },
  })
  await built.promise
  const changing = group.setHub({ hub: hubURL })
  await waitFor(() => expect(f.observed.holds).toHaveLength(1))
  const refusal = commitValue(f, group, 'refused')
  await expect(refusal).rejects.toBeInstanceOf(HubChangingError)
  await expect(refusal).rejects.toMatchObject({ groupID: group.id, reason: 'HUB_CHANGING' })
  expect((await f.read(group.id)).designatedHubURL).toBeNull()
  gate.resolve()
  await Promise.all([started, changing])
  expect(await values(group)).toEqual(['started'])
  expect(f.hub.commits).toBe(0)
  await onHub(f, group)
}, 60_000)

test('settles a commit with an unknown publish result before the change', async () => {
  const f = await setup()
  const { device } = await f.open()
  const group = await device.createGroup()
  await active(group)
  f.faults.commitReply = true
  await expect(commitValue(f, group, 'unknown')).rejects.toThrow()
  const { commitJournal } = await f.ports(group.id)
  expect(await commitJournal.get()).not.toBeNull()
  f.observed.afterStop = async () => {
    expect(await commitJournal.get()).toBeNull()
  }
  f.faults.commitReply = false
  await group.setHub({ hub: hubURL })
  expect(await values(group)).toEqual(['unknown'])
  await onHub(f, group)
}, 60_000)

test('refuses other states without a write and with the same runtime', async () => {
  const crash = createCrashingStorage(await createMemoryDeviceWorld().open())
  const f = await setup({ storage: crash.storage })
  const { device, changed } = await f.open()
  const group = await device.createGroup()
  await active(group)
  const source = (await f.read(group.id)).source
  const kept = { anchored: false, designatedHubURL: null, status: 'active' as const, source }
  const refused = async (changes: Partial<GroupRecord>, error: unknown) => {
    await f.write(group.id, changes)
    const writes = crash.writes()
    const change = group.setHub({ hub: hubURL })
    if (error == null) await change
    else await expect(change).rejects.toMatchObject(error)
    expect(crash.writes()).toBe(writes)
    await f.write(group.id, kept)
  }
  await refused({ anchored: true }, { name: AnchoredHubChangeError.name, groupID: group.id })
  await refused({ designatedHubURL: otherURL }, { name: HubChangeUnsupportedError.name })
  await refused({ designatedHubURL: hubURL }, null)
  await refused({ status: 'removed' }, { message: 'Group is not active' })
  await refused({ status: 'forgotten' }, { name: GroupForgottenError.name })
  await expect(group.setHub({ hub: 'http://hub.example/' })).rejects.toThrow('requires HTTPS')
  expect(f.hub.infoCalls).toBe(0)
  expect(changed).not.toHaveBeenCalled()
  expect(f.observed.runtimes).toHaveLength(1)
  expect(f.observed.running()).toHaveLength(1)
  await onLocalLog(f, group)
}, 30_000)

test('refuses a group with other members without stopping it', async () => {
  const f = await setup()
  const { device } = await f.open()
  const group = await device.createGroup()
  await addMember({ group, identity: f.identity })
  await expect(group.setHub({ hub: hubURL })).rejects.toBeInstanceOf(HubChangeUnsupportedError)
  expect(f.observed.runtimes).toHaveLength(1)
  expect(f.observed.running()).toHaveLength(1)
  await onLocalLog(f, group)
}, 30_000)

test('refuses the change when a started commit adds a member', async () => {
  const f = await setup()
  const { device, changed } = await f.open()
  const group = await device.createGroup()
  await active(group)
  const gate = Promise.withResolvers<void>()
  const adding = addMember({ group, identity: f.identity, before: gate.promise })
  const changing = group.setHub({ hub: hubURL })
  const refused = expect(changing).rejects.toBeInstanceOf(HubChangeUnsupportedError)
  await waitFor(() => expect(f.observed.holds).toHaveLength(1))
  gate.resolve()
  await adding
  await refused
  expect(changed).not.toHaveBeenCalled()
  expect((await group.snapshot()).members).toHaveLength(2)
  await onLocalLog(f, group)
}, 30_000)

test('refuses the change when the membership changed after the group stopped', async () => {
  const f = await setup()
  const { device, changed } = await f.open()
  const group = await device.createGroup()
  await active(group)
  f.observed.afterStop = () =>
    f.write(group.id, { membership: 1 }).finally(() => {
      f.observed.afterStop = async () => {}
    })
  await expect(group.setHub({ hub: hubURL })).rejects.toBeInstanceOf(GroupRecordConflictError)
  expect(changed).not.toHaveBeenCalled()
  await onLocalLog(f, group)
  await group.setHub({ hub: hubURL })
  await onHub(f, group)
}, 30_000)

test('refuses the change while the commit journal holds an entry', async () => {
  const f = await setup()
  const { device, changed } = await f.open()
  const group = await device.createGroup()
  await active(group)
  f.faults.commitReply = true
  await expect(commitValue(f, group, 'journalled')).rejects.toThrow()
  const { commitJournal } = await f.ports(group.id)
  const entry = await commitJournal.get()
  if (entry == null) throw new Error('Missing journal entry')
  f.faults.commitReply = false
  f.observed.afterStop = async () => {
    f.observed.afterStop = async () => {}
    await commitJournal.put(entry)
  }
  await expect(group.setHub({ hub: hubURL })).rejects.toBeInstanceOf(GroupRecordConflictError)
  expect(changed).not.toHaveBeenCalled()
  await onLocalLog(f, group)
  await group.setHub({ hub: hubURL })
  await onHub(f, group)
}, 30_000)

test('an unreachable hub rejects after the limit and leaves the local log in use', async () => {
  const f = await setup()
  const { device } = await f.open()
  const group = await device.createGroup()
  await active(group)
  f.hub.unreachable = true
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const settled = vi.fn()
  const changing = group.setHub({ hub: hubURL })
  void changing.then(settled, settled)
  await f.hub.asked
  await vi.advanceTimersByTimeAsync(29_999)
  expect(settled).not.toHaveBeenCalled()
  const refused = expect(changing).rejects.toMatchObject({
    name: HubUnavailableError.name,
    reason: 'HUB_UNAVAILABLE',
  })
  await vi.advanceTimersByTimeAsync(1)
  await refused
  const calls = f.hub.infoCalls
  await vi.advanceTimersByTimeAsync(30_000)
  expect(f.hub.infoCalls).toBe(calls)
  vi.useRealTimers()
  expect(f.observed.runtimes).toHaveLength(1)
  await onLocalLog(f, group)
}, 30_000)

test('a throwing commitLost hook leaves the running group and a second call succeeds', async () => {
  let refuse = true
  const f = await setup({
    hooks: {
      commitLost: async () => {
        if (refuse) throw new Error('hook refused')
      },
    },
  })
  const { device, failed } = await f.open()
  const group = await device.createGroup()
  await active(group)
  await addReceipt(f, group.id, { removed: f.identity.id })
  await expect(group.setHub({ hub: hubURL })).rejects.toThrow('hook refused')
  expect(f.observed.runtimes).toHaveLength(1)
  expect(f.observed.running()).toHaveLength(1)
  expect((await f.read(group.id)).receipts).toHaveLength(1)
  refuse = false
  await onLocalLog(f, group)
  await group.setHub({ hub: hubURL })
  await onHub(f, group)
  expect(failed).not.toHaveBeenCalled()
}, 30_000)

test('a throwing detachSource restarts the group on the local log', async () => {
  const f = await setup()
  const { device, changed, failed } = await f.open()
  const group = await device.createGroup()
  await active(group)
  f.faults.detach = async () => {
    throw new Error('detach refused')
  }
  await expect(group.setHub({ hub: hubURL })).rejects.toThrow('detach refused')
  expect(changed).not.toHaveBeenCalled()
  expect(f.observed.running()).toHaveLength(1)
  await onLocalLog(f, group)
  f.faults.detach = async () => {}
  await group.setHub({ hub: hubURL })
  await onHub(f, group)
  expect(failed).not.toHaveBeenCalled()
}, 30_000)

for (const step of ['failed', 'finished'] as const) {
  test(`a throwing logger does not hide a restart failure after a ${step} switch`, async () => {
    const logger = getLogger('set-hub-restart')
    vi.spyOn(logger, 'warn').mockImplementation(() => {
      throw new Error('logger failed')
    })
    const f = await setup({ logger })
    const { device, failed } = await f.open()
    const group = await device.createGroup()
    await active(group)
    f.faults.detach = async () => {
      f.faults.records = true
      if (step === 'failed') throw new Error('detach refused')
    }
    const changing = group.setHub({ hub: hubURL })
    if (step === 'failed') await expect(changing).rejects.toThrow('detach refused')
    else await changing
    expect(device.failedGroups()).toEqual([
      { groupID: group.id, error: expect.objectContaining({ message: 'record read failed' }) },
    ])
    expect(failed).toHaveBeenCalledOnce()
    expect(group.hubURL).toBe(step === 'failed' ? null : hubURL)
    f.faults.records = false
    f.faults.detach = async () => {}
    await device.retryHubs()
    await active(group)
    if (step === 'failed') await onLocalLog(f, group)
    else await onHub(f, group)
  }, 60_000)
}

for (const action of ['forget', 'dispose'] as const) {
  for (const step of ['check', 'settle', 'switch'] as const) {
    test(`${action} during the ${step} step settles and leaves no peer`, async () => {
      const entered = Promise.withResolvers<void>()
      const gate = Promise.withResolvers<void>()
      const pause = async () => {
        entered.resolve()
        await gate.promise
      }
      const f = await setup({ hooks: { commitLost: pause } })
      const { device } = await f.open()
      const group = await device.createGroup()
      await active(group)
      if (step === 'check') f.hub.beforeInfo = pause
      if (step === 'settle') await addReceipt(f, group.id, { removed: f.identity.id })
      if (step === 'switch') f.faults.detach = pause
      const changing = Promise.allSettled([group.setHub({ hub: hubURL })])
      await entered.promise
      const ending = action === 'forget' ? group.forget() : device.dispose()
      if (step === 'check' && action === 'forget') await ending
      gate.resolve()
      const [result] = await changing
      await ending
      expect(f.observed.running()).toEqual([])
      const record = await f.read(group.id)
      if (action === 'forget') {
        expect(record.status).toBe('forgotten')
        expect(device.groups()).toEqual([])
        expect(f.observed.stops.at(-1)).toMatchObject({ reason: 'GROUP_FORGET_INTERRUPTED' })
        if (step === 'check')
          expect(result).toMatchObject({
            reason: { name: GroupForgottenError.name, reason: 'GROUP_FORGOTTEN' },
          })
        else expect(result.status).toBe('fulfilled')
      } else if (step === 'switch') {
        expect(result.status).toBe('fulfilled')
        expect(record).toMatchObject({ designatedHubURL: hubURL, source: { hubURL } })
      } else {
        expect(result).toMatchObject({ reason: { name: 'DeviceDisposedError' } })
        expect(record).toMatchObject({ designatedHubURL: null, source: { hubURL: null } })
      }
    }, 30_000)
  }
}

test('two calls for the same hub change it once and another hub is refused', async () => {
  const f = await setup()
  const { device, changed } = await f.open()
  const group = await device.createGroup()
  await active(group)
  await Promise.all([group.setHub({ hub: hubURL }), group.setHub({ hub: hubURL })])
  expect(changed).toHaveBeenCalledOnce()
  expect(f.observed.runtimes).toHaveLength(2)
  await onHub(f, group)
  const second = await device.createGroup()
  await active(second)
  const gate = Promise.withResolvers<void>()
  f.other.beforeInfo = () => gate.promise
  const refused = expect(second.setHub({ hub: otherURL })).rejects.toBeInstanceOf(
    HubChangeUnsupportedError,
  )
  await f.other.asked
  await second.setHub({ hub: hubURL })
  gate.resolve()
  await refused
  await onHub(f, second)
  expect(changed).toHaveBeenCalledTimes(2)
}, 60_000)

test('the old peer has no open subscription when the new one starts', async () => {
  const f = await setup()
  const { device } = await f.open()
  const group = await device.createGroup()
  await active(group)
  expect(f.observed.local.owners.length).toBeGreaterThan(0)
  expect(f.observed.local.receiving).toBe(1)
  const open: Array<number> = []
  f.hub.onOpen = () => {
    open.push(countOpen(f.observed.local))
  }
  await group.setHub({ hub: hubURL })
  await active(group)
  expect(open.length).toBeGreaterThan(0)
  expect(open.every((count) => count === 0)).toBe(true)
}, 30_000)

test('a crash after any write leaves one log source and loses no message', async () => {
  let boundaries = 0
  for (let boundary = 0; boundary <= boundaries; boundary++) {
    const f = await setup()
    const crash = createCrashingStorage(f.base)
    const crashed = await f.open(crash.storage)
    const group = await crashed.device.createGroup()
    await active(group)
    f.faults.messages = true
    await group.protocol('app').dispatch('note', { data: { text: 'first' } })
    await group.protocol('app').dispatch('note', { data: { text: 'second' } })
    await addReceipt(f, group.id, { token: await f.token(group.id, 'owed') })
    const initial = crash.writes()
    if (boundary > 0) crash.crashAfter(boundary)
    await group.setHub({ hub: hubURL }).catch(() => {})
    if (boundary === 0) boundaries = crash.writes() - initial
    await crashed.device.dispose().catch(() => {})
    const record = await f.read(group.id)
    if (record.designatedHubURL == null)
      expect(record.source).toMatchObject({ hubURL: null, hubStoreID: null })
    else
      expect(record).toMatchObject({
        designatedHubURL: hubURL,
        source: { hubURL, hubStoreID: f.hub.storeID },
      })
    expect(new Set([...f.delivered, ...(await f.unsent(group.id))])).toEqual(
      new Set(['first', 'second']),
    )
    const { device } = await f.open()
    const reopened = device.group(group.id)
    if (reopened == null) throw new Error('Missing group')
    await reopened.setHub({ hub: hubURL })
    await onHub(f, reopened)
    expect(await values(reopened)).toContain('owed')
    await waitFor(async () => expect(await f.unsent(group.id)).toEqual([]))
    expect(new Set(f.delivered)).toEqual(new Set(['first', 'second']))
    expect(f.hub.messages).toBeGreaterThanOrEqual(2)
    await device.dispose()
    vi.restoreAllMocks()
  }
  expect(boundaries).toBeGreaterThan(2)
}, 120_000)

test('a failed device shutdown lists every group and hub failure in one place', async () => {
  const f = await setup()
  const { device } = await f.open()
  const first = await device.createGroup()
  const second = await device.createGroup()
  await Promise.all([active(first), active(second)])
  await first.setHub({ hub: hubURL })
  await second.setHub({ hub: otherURL })
  await Promise.all([active(first), active(second)])
  const failures = ['hub', 'other', 'group'].map((name) => new Error(`${name} failed to close`))
  const [hubFailure, otherFailure, groupFailure] = failures
  f.hub.onDispose = () => {
    throw hubFailure
  }
  f.other.onDispose = () => {
    throw otherFailure
  }
  f.observed.beforeStopped = async () => {
    f.observed.beforeStopped = async () => {}
    throw groupFailure
  }
  cleanup.length = 0
  const error = await device.dispose().catch((error: unknown) => error)
  expect(error).toBeInstanceOf(ShutdownError)
  if (!(error instanceof ShutdownError)) return
  expect(getErrorDetails(error)).toMatchObject({ code: 'KM01', reason: 'SHUTDOWN_FAILED' })
  expect(new Set(error.errors)).toEqual(new Set(failures))
  expect(error.errors).toHaveLength(3)
}, 60_000)
