import { blake3B64U } from '@kokuin/crypto'
import type { MultiKeyIdentity } from '@kokuin/token'
import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import { HubClientErrors, type HubLikeEvent, type ReconnectingDeviceHub } from '@kumiai/hub-client'
import type {
  HubBaseSubscribeParams,
  HubConnectionGate,
  HubPublishParams,
  HubReceiveSubscription,
  LogHub,
} from '@kumiai/hub-tunnel'
import {
  commitInvite,
  createInvite,
  createKeyPackageBundle,
  processWelcome,
  ROLE_ENTRY_TYPE,
  removeMember,
  signLedgerEntry,
} from '@kumiai/mls'
import { type MemoryScope, randomDeviceIdentity } from '@kumiai/mls-rpc-testing'
import type { ControllerSigner } from '@kumiai/rpc'
import { EventEmitter } from '@sozai/event'
import type { Logger } from '@sozai/log'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, type Mock, vi } from 'vitest'

import { encodeCommitRecord } from '../../src/commit-record.js'
import * as commitsModule from '../../src/commits.js'
import { createDevice } from '../../src/device.js'
import type {
  Device,
  DeviceGroup,
  DeviceHandlers,
  DeviceHooks,
  ServicesFor,
} from '../../src/device-types.js'
import { decodeRequest, signInvite } from '../../src/envelope.js'
import { HubChangingError } from '../../src/errors.js'
import * as runtimeModule from '../../src/group-runtime.js'
import * as localLogModule from '../../src/local-log-hub.js'
import type { GroupRecord } from '../../src/records.js'
import type { DeviceStorage } from '../../src/storage.js'
import type { TunnelDefinitions } from '../../src/tunnel-types.js'

export const protocols = {
  app: {
    ping: { type: 'event' as const, retain: 'log' as const },
    live: { type: 'event' as const },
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
export type Protocols = typeof protocols
export type Storage = Awaited<ReturnType<ReturnType<typeof createMemoryDeviceWorld>['open']>>

export const hubURL = 'https://hub.example/'
export const otherURL = 'https://other.example/'
export const cleanup: Array<() => unknown> = []
afterEach(async () => {
  vi.useRealTimers()
  for (const close of cleanup.splice(0).reverse()) await close()
  vi.restoreAllMocks()
})
export const waitFor = (callback: () => unknown) => vi.waitFor(callback, { timeout: 20_000 })
const isCommit = (params: HubPublishParams) => 'expectedHead' in params

const noteText = (data: Uint8Array): string | undefined =>
  JSON.parse(new TextDecoder().decode(data)).payload.data?.text

type OpenSubscriptions = { receiving: number; owners: Array<AbortSignal | undefined> }
const noSubscriptions = (): OpenSubscriptions => ({ receiving: 0, owners: [] })
export const countOpen = ({ receiving, owners }: OpenSubscriptions) =>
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
  const status = new EventEmitter<{ status: HubLikeEvent }>()
  const asked = Promise.withResolvers<void>()
  let back = Promise.withResolvers<void>()
  const hub = {
    storeID: await store.storeID(),
    serverDID,
    calls: 0,
    repliesLost: false,
    lostReply: (): Error =>
      HubClientErrors.create('HUB_REQUEST_INTERRUPTED', { message: 'hub connection lost' }),
    open,
    down: false,
    unreachable: false,
    commits: 0,
    messages: 0,
    infoCalls: 0,
    asked: asked.promise,
    beforeInfo: async () => {},
    beforeLive: async (_params: HubPublishParams): Promise<void> => {},
    beforeSubscribe: async (_params: HubBaseSubscribeParams): Promise<void> => {},
    onOpen: () => {},
    refuse: (error: Error) => status.fire('status', { type: 'disconnected', error }),
    lose: () => {
      hub.down = true
      back = Promise.withResolvers()
      status.fire('status', { type: 'disconnected' })
    },
    restore: () => {
      hub.down = false
      back.resolve()
      status.fire('status', { type: 'connected' })
    },
    leases: [] as Array<string>,
    released: [] as Array<string>,
    onDispose: () => {},
    beforeReleased: async () => {},
    lease: (_url: string): ReconnectingDeviceHub => {
      throw new Error('Hub is not ready')
    },
  }
  const answer = async <TValue>(fn: () => Promise<TValue>): Promise<TValue> => {
    hub.calls++
    if (hub.down) await back.promise
    return fn()
  }
  const refuse = async () => {
    throw new Error('Unexpected chain call')
  }
  let replyLost = false
  hub.lease = (url) => {
    let gate: HubConnectionGate | undefined
    let released = false
    const events = new EventEmitter<{ status: HubLikeEvent }>()
    const stopEvents = status.on('status', (event) => events.fire('status', event))
    const subscriptions = new Set<HubReceiveSubscription>()
    const online = async <TValue>(fn: () => Promise<TValue>): Promise<TValue> => {
      if (released) throw new Error('Hub lease disposed')
      return answer(fn)
    }
    hub.leases.push(url)
    return {
      ...log,
      get connected() {
        return !released && !hub.down
      },
      get connectionGate() {
        return gate
      },
      events,
      chain: {
        get audience() {
          return hub.serverDID
        },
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
          if (!('retain' in params) || params.retain !== 'log') await hub.beforeLive(params)
          const result = await log.publish(params)
          replyLost = isCommit(params) && hub.repliesLost
          if (replyLost) throw hub.lostReply()
          if (isCommit(params)) hub.commits++
          else if ('retain' in params && params.retain === 'log') hub.messages++
          return result
        }),
      fetchTopic: (params) =>
        online(async () => {
          if (hub.repliesLost && replyLost) throw hub.lostReply()
          return log.fetchTopic(params)
        }),
      subscribe: (params) =>
        online(async () => {
          hub.onOpen()
          await hub.beforeSubscribe(params)
          await log.subscribe(params)
        }),
      receive: (params) => {
        if (released) throw new Error('Hub lease disposed')
        hub.calls++
        hub.onOpen()
        const subscription = log.receive(params)
        subscriptions.add(subscription)
        return subscription
      },
      pinStoreID: (storeID) => {
        if (storeID !== hub.storeID) throw new Error('Unexpected hub store')
        if (gate?.expectedStoreID === storeID) return
        gate = {
          expectedStoreID: storeID,
          ready: () => online(async () => {}),
          drained: async () => {},
        }
      },
      reconnect: async () => !hub.down,
      retryNow: async () => !hub.down,
      dispose: async () => {
        if (released) return
        released = true
        stopEvents()
        for (const subscription of subscriptions) subscription.return?.()
        hub.leases.splice(hub.leases.indexOf(url), 1)
        hub.released.push(url)
        await hub.beforeReleased()
        hub.onDispose()
      },
    }
  }
  return hub
}

function observe() {
  vi.restoreAllMocks()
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
    beforeStopped: async () => {},
    afterStop: async () => {},
    afterSettle: async () => {},
    afterCommit: async () => {},
    leaves: 0,
    afterLeave: async () => {},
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
      stopped: async () => {
        await observed.beforeStopped()
        await params.stopped?.()
      },
      settle: async (peer, signal) => {
        await params.settle?.(peer, signal)
        await observed.afterSettle()
      },
    })
    observed.fail = (error) => params.onFailure?.(error)
    const { commit, stop } = runtime
    runtime.commit = (fn) =>
      commit(async (peer, signal) => {
        const value = await fn(peer, signal)
        await observed.afterCommit()
        return value
      })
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
      leaveLog: async (params) => {
        observed.leaves++
        await commits.leaveLog(params)
        await observed.afterLeave()
      },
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

export type SetupParams = {
  servicesFor?: ServicesFor<Protocols>
  storage?: Storage
  handlers?: DeviceHandlers<Protocols>
  hooks?: DeviceHooks<MemoryScope>
  logger?: Logger
  controllerSigner?: ControllerSigner
  tunnels?: TunnelDefinitions<Protocols>
}
export async function setup(params: SetupParams = {}) {
  const base = params.storage ?? (await createMemoryDeviceWorld().open())
  const identity = await randomDeviceIdentity()
  const serverDID = (await randomDeviceIdentity()).id
  const hub = await createHub(serverDID)
  const other = await createHub(serverDID)
  const observed = observe()
  const faults = {
    messages: false,
    commitReply: false,
    records: false as boolean | Error,
    markAccepted: null as Error | null,
    cursor: null as Error | null,
    switchReply: null as Error | null,
    put: async () => {},
    detach: async () => {},
    moveCallbacks: true,
    alias: false,
  }
  const delivered: Array<string> = []
  let lost = false
  const silent = new Set<MemoryScope>()
  const switching = new Set<MemoryScope>()
  const wrap = (storage: Storage): DeviceStorage<MemoryScope> => ({
    ...storage,
    withTransaction: async (scope, fn) => {
      let current: MemoryScope | undefined
      const result = await storage.withTransaction(scope, async (tx) => {
        current = tx
        return fn(tx)
      })
      if (current != null && switching.delete(current) && faults.switchReply != null) {
        const error = faults.switchReply
        faults.switchReply = null
        faults.records = error
        throw error
      }
      return result
    },
    onCommit: (scope, callback) => {
      storage.onCommit(scope, () => {
        if (!silent.has(scope)) callback()
      })
    },
    device: async (scope) => {
      if (faults.records !== false && scope === storage.base)
        throw faults.records === true ? new Error('record read failed') : faults.records
      const device = await storage.device(scope)
      return {
        ...device,
        groups: {
          ...device.groups,
          replace: async (record) => {
            if (record.hubChange != null && !faults.moveCallbacks) silent.add(scope)
            const before = await device.groups.get(record.groupID)
            if (
              faults.switchReply != null &&
              before != null &&
              before.designatedHubURL !== record.designatedHubURL
            ) {
              silent.add(scope)
              switching.add(scope)
            }
            return device.groups.replace(record)
          },
        },
      }
    },
    group: async (scope, groupID) => {
      const ports = await storage.group(scope, groupID)
      return {
        ...ports,
        commitJournal: {
          ...ports.commitJournal,
          markAccepted: async (input) => {
            if (faults.markAccepted != null) throw faults.markAccepted
            await ports.commitJournal.markAccepted(input)
          },
        },
        appOutbox: {
          ...ports.appOutbox,
          getCommitCursor: async () => {
            if (faults.cursor != null) throw faults.cursor
            return ports.appOutbox.getCommitCursor()
          },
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
    const runtime = createRuntime({
      fetch: async (input) => {
        const url = input instanceof Request ? input.url : String(input)
        const { serverDID } = url.startsWith(otherURL) ? other : hub
        return Response.json({ did: serverDID, protocols: {} })
      },
    })
    const device = await createDevice({
      identity,
      storage: wrap(storage),
      runtime,
      protocols,
      handlers:
        params.handlers ??
        (() => ({ app: { ping: async () => {}, live: async () => {}, note: async () => {} } })),
      hooks: params.hooks,
      tunnels: params.tunnels,
      servicesFor: params.servicesFor,
      logger: params.logger,
      controllerSigner: params.controllerSigner,
      hubs: {
        acquire: (input) =>
          (input.hubURL === hubURL || faults.alias ? hub : other).lease(input.hubURL),
      },
    })
    const events: { changed: Mock; failed: Mock } = { changed: vi.fn(), failed: vi.fn() }
    device.events.on('hubChanged', events.changed)
    device.events.on('groupFailed', events.failed)
    if (storage === base) cleanup.push(() => device.dispose())
    return { runtime, device, ...events }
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
    leases: () => [...hub.leases, ...other.leases].sort(),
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
export type Setup = Awaited<ReturnType<typeof setup>>

export const active = (group: DeviceGroup<Protocols>) =>
  waitFor(() => expect(group.health()).toMatchObject({ running: true, activation: 'active' }))
export const values = async (group: DeviceGroup<Protocols>) =>
  (await group.snapshot()).ledger
    .filter((entry) => entry.verified.entry.type === 'app.value')
    .map((entry) => entry.verified.entry.value)
export const commitValue = async (f: Setup, group: DeviceGroup<Protocols>, value: string) =>
  group.commitLedger({ tokens: [await f.token(group.id, value)] })

export async function onLocalLog(f: Setup, group: DeviceGroup<Protocols>) {
  expect(group.hubURL).toBeNull()
  expect(await f.read(group.id)).toMatchObject({
    designatedHubURL: null,
    source: { hubURL: null, hubStoreID: null },
  })
  const commits = f.hub.commits
  await commitValue(f, group, `local-${crypto.randomUUID()}`)
  expect(f.hub.commits).toBe(commits)
}
type OnHubParams = { f: Setup; group: DeviceGroup<Protocols>; url: string }
async function usesHub({ f, group, url }: OnHubParams) {
  const hub = url === hubURL ? f.hub : f.other
  expect(group.hubURL).toBe(url)
  expect(await f.read(group.id)).toMatchObject({
    designatedHubURL: url,
    source: { hubURL: url, hubStoreID: hub.storeID, logSource: `hub:${hub.storeID}` },
    hubChange: null,
  })
  const commits = hub.commits
  await commitValue(f, group, `hub-${crypto.randomUUID()}`)
  expect(hub.commits).toBeGreaterThan(commits)
}
export const onHub = (f: Setup, group: DeviceGroup<Protocols>) => usesHub({ f, group, url: hubURL })
export const onOther = (f: Setup, group: DeviceGroup<Protocols>) =>
  usesHub({ f, group, url: otherURL })

export async function addReceipt(
  f: Setup,
  groupID: string,
  input: { token?: string; removed?: string },
) {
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
export async function addMember({ group, identity, before }: AddMemberParams) {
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

type RejoinInviteParams = {
  f: Setup
  device: Device<Protocols>
  group: DeviceGroup<Protocols>
  url: string
}
export async function rejoinInvite({ f, device, group, url }: RejoinInviteParams) {
  const { member, handle } = await addMember({ group, identity: f.identity })
  const leafIndex = handle.findMemberLeafIndex(f.identity.id)
  if (leafIndex == null) throw new Error('Missing leaf')
  const role = await signLedgerEntry({
    identity: member,
    entry: {
      type: ROLE_ENTRY_TYPE,
      groupID: group.id,
      subject: f.identity.id,
      value: 'member',
    },
  })
  const { newGroup } = await removeMember({
    group: handle,
    identity: member,
    leafIndex,
    ledgerEntries: [role],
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
  const hub = url === hubURL ? f.hub : f.other
  return signInvite({
    identity: member,
    recipient: f.identity.id,
    requestDigest: await blake3B64U({ input: request }),
    body: {
      groupID: group.id,
      anchored: false,
      hubURL: url,
      hubServerDID: hub.serverDID,
      hubStoreID: hub.storeID,
      inviter: member.id,
      invite: added.invite,
      welcome: added.welcomeMessage,
    },
  })
}
