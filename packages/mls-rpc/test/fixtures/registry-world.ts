import type { MultiKeyIdentity } from '@kokuin/token'
import {
  type CommitInviteResult,
  commitInvite,
  controlCapabilities,
  createInvite,
  createKeyPackageBundle,
  type GroupHandle,
  type HubAnchorKeys,
  ledgerEntryDigest,
} from '@kumiai/mls'
import {
  createGroupMLS,
  createLedgerEntrySlot,
  createRegistryHandleAccess,
  GroupHandleRegistry,
  type GroupHandleRegistryParams,
  type GroupStateStore,
  type ReceiveFlushScheduler,
} from '@kumiai/mls-rpc'
import {
  createMemoryGroupStateWorld,
  createRealGroupFactory,
  type MemoryGroupStateWorld,
  type MemoryScope,
  type RealGroup,
  randomDeviceIdentity,
} from '@kumiai/mls-rpc-testing'
import { createRuntime } from '@sozai/runtime'

import { fixtureOptions } from './capability-tokens.js'

export type StoreProbe = {
  count(method: keyof GroupStateStore, scope?: MemoryScope): number
  intercept<TMethod extends keyof GroupStateStore>(
    method: TMethod,
    wrap: (next: GroupStateStore[TMethod], scope: MemoryScope) => GroupStateStore[TMethod],
  ): () => void
}
export type ManualScheduler = {
  schedule: ReceiveFlushScheduler
  pending: Array<{ delayMs: number; cancelled: boolean }>
  runNext(): Promise<void>
}
export type RegistryMember = {
  did: string
  world: MemoryGroupStateWorld
  store: StoreProbe
  registry: GroupHandleRegistry<MemoryScope>
  restart(overrides?: RegistryOverrides): GroupHandleRegistry<MemoryScope>
}
export type RegistryOverrides = Partial<Omit<GroupHandleRegistryParams<MemoryScope>, 'scopes'>>
export type CreateRegistryGroupParams = {
  hub?: HubAnchorKeys
  committerIdentity?: MultiKeyIdentity
  id: string
  size: number
  registry?: RegistryOverrides
  includeCommitter?: boolean
  yield?: false
}
export type RegistryGroup = { groupID: string; real: RealGroup; members: Array<RegistryMember> }

type WrapStoreMethodParams<Method extends keyof GroupStateStore> = {
  method: Method
  scope: MemoryScope
  next: GroupStateStore[Method]
}

type Interceptors = {
  [Method in keyof GroupStateStore]: Array<
    (next: GroupStateStore[Method], scope: MemoryScope) => GroupStateStore[Method]
  >
}

function probe(world: MemoryGroupStateWorld): StoreProbe {
  const counts = new Map<keyof GroupStateStore, Array<MemoryScope>>()
  const interceptors: Interceptors = {
    get: [],
    save: [],
    saveOpened: [],
    delete: [],
    listGroupIDs: [],
    reserveSenderGenerations: [],
  }
  const original = world.scopes.store
  const wrap = <Method extends keyof GroupStateStore>({
    method,
    scope,
    next,
  }: WrapStoreMethodParams<Method>): GroupStateStore[Method] => {
    let wrapped = next
    for (const intercept of interceptors[method]) wrapped = intercept(wrapped, scope)
    return wrapped
  }
  const count = (method: keyof GroupStateStore, scope: MemoryScope) => {
    const calls = counts.get(method) ?? []
    calls.push(scope)
    counts.set(method, calls)
  }
  world.scopes.store = async (scope) => {
    const store = await original(scope)
    return {
      ...store,
      get: (...args) => {
        count('get', scope)
        return wrap({ method: 'get', scope, next: store.get })(...args)
      },
      save: (params) => {
        count('save', scope)
        return wrap({ method: 'save', scope, next: store.save })(params)
      },
      saveOpened: (params) => {
        count('saveOpened', scope)
        return wrap({ method: 'saveOpened', scope, next: store.saveOpened })(params)
      },
      delete: (params) => {
        count('delete', scope)
        return wrap({ method: 'delete', scope, next: store.delete })(params)
      },
      listGroupIDs: () => {
        count('listGroupIDs', scope)
        return wrap({ method: 'listGroupIDs', scope, next: store.listGroupIDs })()
      },
      reserveSenderGenerations: (params) => {
        count('reserveSenderGenerations', scope)
        return wrap({
          method: 'reserveSenderGenerations',
          scope,
          next: store.reserveSenderGenerations,
        })(params)
      },
    }
  }
  return {
    count: (method, scope) =>
      (counts.get(method) ?? []).filter((called) => scope == null || called === scope).length,
    intercept: (method, wrap) => {
      const list = interceptors[method]
      list.push(wrap)
      return () => {
        const index = list.indexOf(wrap)
        if (index !== -1) list.splice(index, 1)
      }
    },
  }
}

export async function createRegistryGroup(
  params: CreateRegistryGroupParams,
): Promise<RegistryGroup> {
  const real = await createRealGroupFactory(createLedgerEntrySlot, {
    yield: params.yield,
    hub: params.hub,
    committerIdentity: params.committerIdentity,
  })(params.size, params.id)
  const members: Array<RegistryMember> = []
  const participants = params.includeCommitter ? [real.committer, ...real.members] : real.members
  for (const member of participants) {
    members.push(
      await createRegistryMember({
        groupID: params.id,
        did: member.identity.id,
        handle: member.handle,
        registry: params.registry,
      }),
    )
  }
  return { groupID: params.id, real, members }
}

export type CreateRegistryMemberParams = {
  groupID: string
  did: string
  handle: GroupHandle
  registry?: RegistryOverrides
}

export async function createRegistryMember(
  params: CreateRegistryMemberParams,
): Promise<RegistryMember> {
  const world = createMemoryGroupStateWorld()
  const store = probe(world)
  const restart = (overrides?: RegistryOverrides) =>
    new GroupHandleRegistry({
      runtime: createRuntime(),
      ...params.registry,
      ...overrides,
      scopes: world.scopes,
    })
  const registry = restart()
  await registry.seed({ groupID: params.groupID, handle: params.handle, scope: world.scopes.base })
  return { did: params.did, world, store, registry, restart }
}

export function createManualScheduler(onSchedule?: (delayMs: number) => void): ManualScheduler {
  const pending: ManualScheduler['pending'] = []
  const tasks: Array<{
    state: { delayMs: number; cancelled: boolean }
    callback: () => void | Promise<void>
  }> = []
  return {
    pending,
    schedule: (callback, delayMs) => {
      onSchedule?.(delayMs)
      const state = { delayMs, cancelled: false }
      pending.push(state)
      tasks.push({ state, callback })
      return {
        cancel: () => {
          state.cancelled = true
        },
      }
    },
    runNext: async () => {
      for (;;) {
        const task = tasks.shift()
        if (task == null) return
        if (task.state.cancelled) continue
        await task.callback()
        return
      }
    },
  }
}

export type RegistryCryptoGroup = {
  group: RegistryGroup
  groupID: string
  aliceRegistry: GroupHandleRegistry<MemoryScope>
  bobRegistry: GroupHandleRegistry<MemoryScope>
  alice: MultiKeyIdentity
  aliceMember: RegistryMember
  bobMember: RegistryMember
  scheduler: ManualScheduler
  restarts: Array<GroupHandleRegistry<MemoryScope>>
  restart(): GroupHandleRegistry<MemoryScope>
  invite(): Promise<CommitInviteResult>
  process(registry: GroupHandleRegistry<MemoryScope>, commit: Uint8Array): Promise<unknown>
}

export function registryEpoch(
  registry: GroupHandleRegistry<MemoryScope>,
  groupID: string,
): Promise<number> {
  return registry.readHandle({ groupID, fn: (handle) => Number(handle.epoch) })
}

export type CreateRegistryCryptoGroupOptions = {
  registry?: RegistryOverrides
  yield?: false
}

export async function createRegistryCryptoGroup(
  id: string,
  options?: ((delayMs: number) => void) | CreateRegistryCryptoGroupOptions,
): Promise<RegistryCryptoGroup> {
  const scheduler = createManualScheduler(typeof options === 'function' ? options : undefined)
  const group = await createRegistryGroup({
    id,
    size: 1,
    includeCommitter: true,
    yield: typeof options === 'object' ? options.yield : undefined,
    registry: {
      scheduleReceiveFlush: scheduler.schedule,
      ...(typeof options === 'object' ? options.registry : undefined),
    },
  })
  const [aliceMember, bobMember] = group.members
  const bob = group.real.members[0]
  if (aliceMember == null || bobMember == null || bob == null) throw new Error('missing members')
  const groupID = group.groupID
  const restarts: Array<GroupHandleRegistry<MemoryScope>> = []
  return {
    group,
    groupID,
    aliceRegistry: aliceMember.registry,
    bobRegistry: bobMember.registry,
    alice: group.real.committer.identity,
    aliceMember,
    bobMember,
    scheduler,
    restarts,
    restart: () => {
      const registry = bobMember.restart()
      restarts.push(registry)
      return registry
    },
    invite: async () => {
      const identity = await randomDeviceIdentity()
      const bundle = await createKeyPackageBundle(
        fixtureOptions({
          now: Date.now,
          identity,
          capabilities: controlCapabilities(),
        }),
      )
      return aliceMember.registry.withHandleReplacingInTransaction({
        groupID,
        scope: aliceMember.world.scopes.base,
        fn: async ({ handle }) => {
          const { invite } = await createInvite({
            yield: false,
            group: handle,
            identity: group.real.committer.identity,
            recipientDID: identity.id,
            permission: 'member',
          })
          for (const token of invite.ledgerEntries)
            group.real.bodies.set(ledgerEntryDigest(token), token)
          const built = await commitInvite({
            identity: group.real.committer.identity,
            now: Date.now,
            yield: false,
            group: handle,
            keyPackage: bundle.publicPackage,
            invite,
          })
          return { result: built, updated: built.newGroup }
        },
      })
    },
    process: (registry, commit) => {
      const access = createRegistryHandleAccess({
        registry,
        groupID,
        scope: bobMember.world.scopes.base,
        initialEpoch: 1,
      })
      access.mutate = (fn) =>
        registry.withHandleReplacingInTransaction({
          groupID,
          scope: bobMember.world.scopes.base,
          options: { entrySlot: bob.slot },
          fn: async ({ handle }) => {
            let updated = handle
            const result = await fn(handle, async (current) => {
              updated = current
            })
            return { result, updated }
          },
        })
      return createGroupMLS({
        access,
        identity: bob.identity,
        entrySlot: bob.slot,
        yield: false,
      }).processCommit({
        commit,
        context: { resolveLedgerEntries: group.real.resolveLedgerEntries },
      })
    },
  }
}
