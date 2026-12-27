import { type MultiKeyIdentity, normalizeDID } from '@kokuin/token'
import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import type { HubLikeEvent, ReconnectingDeviceHub } from '@kumiai/hub-client'
import type { StoredMessage } from '@kumiai/hub-protocol'
import { createMemoryStore } from '@kumiai/hub-server'
import type {
  HubConnectionGate,
  HubPublishParams,
  HubReceiveSubscription,
} from '@kumiai/hub-tunnel'
import {
  type LedgerEntry,
  type ResolveControllerChain,
  restoreGroupState,
  signLedgerEntry,
} from '@kumiai/mls'
import {
  createGroupCrypto,
  type RecoveryBinding,
  type RecoveryPolicy,
  simpleHandleAccess,
} from '@kumiai/mls-rpc'
import { type MemoryScope, randomDeviceIdentity } from '@kumiai/mls-rpc-testing'
import {
  decodeCommitFrame,
  decodeHandshakeFrame,
  decodeLedgerEntries,
  encodeCommitFrame,
  encodeHandshakeFrame,
  encodeLedgerEntries,
  HANDSHAKE_KIND,
} from '@kumiai/rpc'
import { toB64U } from '@sozai/codec'
import { EventEmitter } from '@sozai/event'
import type { Logger } from '@sozai/log'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, vi } from 'vitest'

import type { DeviceCommitNotice } from '../../src/commit-journal.js'
import { createDevice } from '../../src/device.js'
import type { Device, DeviceGroup, DeviceHooks } from '../../src/device-types.js'
import { createLocalLogHub } from '../../src/local-log-hub.js'
import type { GroupRecord } from '../../src/records.js'
import type { DeviceStorage } from '../../src/storage.js'

export const teamURL = 'https://team.example/'
export const nextURL = 'https://next.example/'
export const teamProtocols = {
  app: { note: { type: 'event' as const, retain: 'log' as const } },
}
export type TeamProtocols = typeof teamProtocols
export type TeamDevice = Device<TeamProtocols>
export type TeamGroup = DeviceGroup<TeamProtocols>
type MemoryStorage = Awaited<ReturnType<ReturnType<typeof createMemoryDeviceWorld>['open']>>
type RequestKind = 'info' | 'publish' | 'fetch'

export const cleanup: Array<() => unknown> = []
afterEach(async () => {
  vi.useRealTimers()
  for (const close of cleanup.splice(0).reverse()) await close()
  vi.restoreAllMocks()
})
export const waitFor = (callback: () => unknown) => vi.waitFor(callback, { timeout: 25_000 })

const kindOf = (payload: Uint8Array): number | undefined => {
  try {
    return decodeHandshakeFrame(payload).kind
  } catch {
    return undefined
  }
}
type StripParams = { did: string; payload: Uint8Array }

export async function createTeamHub(serverDID: string) {
  const store = createMemoryStore()
  const log = createLocalLogHub({ store })
  const storeID = await store.storeID()
  const unread = new Map<string, { readers: Set<string>; payload: Uint8Array }>()
  const requests: Array<{ did: string; kind: RequestKind }> = []
  const commits: Array<{ did: string; topicID: string; sequenceID: string }> = []
  const recoveryRequests: Array<string> = []
  const recoveryReplies: Array<string> = []
  const hub = {
    storeID,
    serverDID,
    blind: new Set<string>(),
    down: new Set<string>(),
    muted: new Set<string>(),
    commits,
    recoveryRequests,
    recoveryReplies,
    withoutEntries: async (_params: StripParams): Promise<Uint8Array> => {
      throw new Error('Unknown committer')
    },
    beforeCommit: async (_params: HubPublishParams): Promise<void> => {},
    beforeInfo: async (_did: string): Promise<void> => {},
    onReceive: (_did: string) => {},
    receiving: new Map<string, number>(),
    targets: new Map<string, { lease(did: string): ReconnectingDeviceHub }>(),
    afterCommit: async (_did: string): Promise<void> => {},
    beforeReply: async (_did: string): Promise<void> => {},
    beforeFetch: async (_did: string, _topicID: string): Promise<void> => {},
    count: (did: string, kind?: RequestKind) =>
      requests.filter((request) => request.did === did && (kind ?? request.kind) === request.kind)
        .length,
    trim: async (before: string) => {
      const topicID = commits[0]?.topicID
      if (topicID == null) throw new Error('Missing commit')
      await store.trim({ topicID, before })
    },
    lease: (localDID: string): ReconnectingDeviceHub => {
      const did = normalizeDID(localDID)
      const events = new EventEmitter<{ status: HubLikeEvent }>()
      const subscriptions = new Set<HubReceiveSubscription>()
      let gate: HubConnectionGate | undefined
      let released = false
      const request = (kind: RequestKind) => {
        if (released) throw new Error('Hub lease disposed')
        requests.push({ did, kind })
        if (hub.down.has(did)) throw new TypeError('hub connection refused')
      }
      const read = (message: StoredMessage): StoredMessage => {
        const stripped = unread.get(toB64U(message.payload))
        return stripped?.readers.has(did) === true
          ? { ...message, payload: stripped.payload }
          : message
      }
      const refuse = async () => {
        throw new Error('Unexpected chain call')
      }
      return {
        events,
        chain: {
          audience: serverDID,
          register: refuse,
          bind: refuse,
          prove: refuse,
          info: refuse,
          control: refuse,
        },
        get connected() {
          return !released && !hub.down.has(did)
        },
        get connectionGate() {
          return gate
        },
        info: async () => {
          request('info')
          await hub.beforeInfo(did)
          return { storeID }
        },
        publish: async (params) => {
          request('publish')
          const kind = kindOf(params.payload)
          if (kind === HANDSHAKE_KIND.recoveryRequest) recoveryRequests.push(did)
          if (kind === HANDSHAKE_KIND.recoveryReply) {
            await hub.beforeReply(did)
            recoveryReplies.push(did)
          }
          if (kind !== HANDSHAKE_KIND.commit) return await log.publish(params)
          await hub.beforeCommit(params)
          if (hub.blind.size > 0)
            unread.set(toB64U(params.payload), {
              readers: new Set(hub.blind),
              payload: await hub.withoutEntries({ did, payload: params.payload }),
            })
          const { sequenceID } = await log.publish(params)
          commits.push({ did, topicID: params.topicID, sequenceID })
          await hub.afterCommit(did)
          return { sequenceID }
        },
        fetchTopic: async (params) => {
          request('fetch')
          await hub.beforeFetch(did, params.topicID)
          const result = await log.fetchTopic(params)
          return { ...result, messages: result.messages.map(read) }
        },
        subscribe: (params) => log.subscribe(params),
        unsubscribe: async (params) => {
          await log.unsubscribe?.(params)
        },
        receive: (params) => {
          hub.onReceive(did)
          hub.receiving.set(did, (hub.receiving.get(did) ?? 0) + 1)
          const subscription = log.receive(params)
          let closed = false
          const tracked = {
            return: () => {
              if (!closed) hub.receiving.set(did, (hub.receiving.get(did) ?? 1) - 1)
              closed = true
              return subscription.return?.()
            },
            async *[Symbol.asyncIterator]() {
              for await (const message of subscription) {
                if (!hub.muted.has(did)) yield read(message)
              }
            },
          }
          subscriptions.add(tracked)
          return tracked
        },
        pinStoreID: (expectedStoreID) => {
          gate ??= { expectedStoreID, ready: async () => {}, drained: async () => {} }
        },
        reconnect: async () => !hub.down.has(did),
        retryNow: async () => !hub.down.has(did),
        dispose: async () => {
          released = true
          for (const subscription of subscriptions) subscription.return?.()
        },
      }
    },
  }
  return hub
}
export type TeamHub = Awaited<ReturnType<typeof createTeamHub>>

async function readStored(storage: MemoryStorage, groupID: string) {
  const row = await (await storage.store(storage.base)).get(groupID)
  if (row == null || row.deleted) throw new Error('Missing group state')
  return row
}

export type OpenMemberParams = {
  controllers?: RecoveryPolicy<MemoryScope> & { renew?: RecoveryBinding }
  storage?: DeviceStorage<MemoryScope>
  hooks?: DeviceHooks<MemoryScope>
  onNote?: () => Promise<void>
  logger?: Logger
  now?: () => number
}
type CreateMemberParams = {
  hub: TeamHub
  next: TeamHub
  identity?: MultiKeyIdentity
  resolveControllerChain?: ResolveControllerChain
}

export async function createTeamMember({ hub, next, ...params }: CreateMemberParams) {
  const identity = params.identity ?? (await randomDeviceIdentity())
  const base: MemoryStorage & DeviceStorage<MemoryScope> = await createMemoryDeviceWorld().open()
  const resolver = params.resolveControllerChain
  if (resolver != null) base.resolveControllerChain = () => resolver
  const did = normalizeDID(identity.id)
  const lost: Array<DeviceCommitNotice> = []
  const ports = (groupID: string) => base.group(base.base, groupID)
  const read = async (groupID: string): Promise<GroupRecord> => {
    const record = await (await base.device(base.base)).groups.get(groupID)
    if (record == null) throw new Error('Missing record')
    return record
  }
  return {
    identity,
    did,
    base,
    lost,
    read,
    ports,
    stored: (groupID: string) => readStored(base, groupID),
    handle: async (groupID: string) =>
      restoreGroupState({
        serialized: (await readStored(base, groupID)).serialized,
        resolveControllerChain: params.resolveControllerChain,
      }),
    cursor: async (groupID: string) => (await ports(groupID)).appOutbox.getCommitCursor(),
    write: async (groupID: string, changes: Partial<GroupRecord>) => {
      const { groups } = await base.device(base.base)
      expect(await groups.replace({ ...(await read(groupID)), ...changes })).toBe(true)
    },
    sign: (groupID: string, entry: Omit<LedgerEntry, 'groupID'>) =>
      signLedgerEntry({ identity, entry: { groupID, ...entry } }),
    open: async ({
      storage = base,
      hooks,
      onNote = async () => {},
      logger,
      controllers,
      now,
    }: OpenMemberParams = {}): Promise<TeamDevice> => {
      const device = await createDevice({
        identity,
        storage,
        runtime: createRuntime({
          fetch: async () => Response.json({ did: hub.serverDID, protocols: {} }),
          ...(now == null ? {} : { now }),
        }),
        protocols: teamProtocols,
        handlers: () => ({ app: { note: onNote } }),
        hooks: {
          ...hooks,
          commitLost: async (tx, commit) => {
            await hooks?.commitLost?.(tx, commit)
            storage.onCommit(tx, () => {
              lost.push(commit)
            })
          },
        },
        logger,
        controllers,
        hubs: {
          acquire: ({ hubURL }) =>
            (hub.targets.get(hubURL) ?? (hubURL === nextURL ? next : hub)).lease(did),
        },
      })
      cleanup.push(() => device.dispose().catch(() => {}))
      return device
    },
  }
}
export type TeamMember = Awaited<ReturnType<typeof createTeamMember>>

export const groupOf = (device: TeamDevice, groupID: string): TeamGroup => {
  const group = device.group(groupID)
  if (group == null) throw new Error('Missing group')
  return group
}
export const active = (...groups: Array<TeamGroup>) =>
  waitFor(() => {
    for (const group of groups)
      expect(group.health()).toMatchObject({
        activation: 'active',
        blocked: null,
        recovery: 'idle',
        running: true,
      })
  })
export const together = (...groups: Array<TeamGroup>) =>
  waitFor(async () => {
    const [first, ...others] = await Promise.all(groups.map((group) => group.snapshot()))
    for (const snapshot of others) {
      expect(snapshot.epoch).toBe(first?.epoch)
      expect(snapshot.ledger.map(({ token }) => token)).toEqual(
        first?.ledger.map(({ token }) => token),
      )
    }
  })

export type JoinTeamParams = {
  from: TeamGroup
  device: TeamDevice
  permission?: 'admin' | 'member'
}
export async function joinTeam({ from, device, permission }: JoinTeamParams): Promise<TeamGroup> {
  const { request } = await device.prepareJoin()
  const group = await device.join(await from.invite(request, { permission }))
  await active(group)
  return group
}

export async function createHubs() {
  const serverDID = (await randomDeviceIdentity()).id
  return { hub: await createTeamHub(serverDID), next: await createTeamHub(serverDID) }
}

export async function createTeam({ creatorManaged = true }: { creatorManaged?: boolean } = {}) {
  const { hub, next } = await createHubs()
  const members = new Map<string, TeamMember>()
  const addMember = async () => {
    const added = await createTeamMember({ hub, next })
    members.set(added.did, added)
    return added
  }
  const creator = await addMember()
  const manager = await addMember()
  const member = await addMember()
  const creatorDevice = await creator.open()
  const managerDevice = await manager.open()
  const memberDevice = await member.open()
  const creatorGroup = await creatorDevice.createGroup({
    hub: teamURL,
    anchored: false,
    ...(creatorManaged ? { creatorManaged: true } : {}),
  })
  hub.withoutEntries = async ({ did, payload }) => {
    const handle = await members.get(did)?.handle(creatorGroup.id)
    if (handle == null) throw new Error('Unknown committer')
    const { sealEntries, openEntries } = createGroupCrypto({
      access: simpleHandleAccess({ handle: () => handle, adopt: () => {} }),
    })
    const { commit, sealedEntries } = decodeCommitFrame(decodeHandshakeFrame(payload).payload)
    const companion = decodeLedgerEntries(await openEntries(sealedEntries))
    const { sealed } = await sealEntries(encodeLedgerEntries({ ...companion, entries: [] }))
    return encodeHandshakeFrame({
      kind: HANDSHAKE_KIND.commit,
      payload: encodeCommitFrame({ commit, sealedEntries: sealed }),
    })
  }
  await active(creatorGroup)
  const managerGroup = await joinTeam({
    from: creatorGroup,
    device: managerDevice,
    permission: 'admin',
  })
  const memberGroup = await joinTeam({ from: creatorGroup, device: memberDevice })
  await together(creatorGroup, managerGroup, memberGroup)
  return {
    hub,
    next,
    groupID: creatorGroup.id,
    addMember,
    creator: { ...creator, device: creatorDevice, group: creatorGroup },
    manager: { ...manager, device: managerDevice, group: managerGroup },
    member: { ...member, device: memberDevice, group: memberGroup },
  }
}
export type Team = Awaited<ReturnType<typeof createTeam>>
