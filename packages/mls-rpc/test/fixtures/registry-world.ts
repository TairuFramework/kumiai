import {
  createLedgerEntrySlot,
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
} from '@kumiai/mls-rpc-testing'
import { createRuntime } from '@sozai/runtime'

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
export type CreateRegistryGroupParams = { id: string; size: number; registry?: RegistryOverrides }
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
  const real = await createRealGroupFactory(createLedgerEntrySlot)(params.size, params.id)
  const members: Array<RegistryMember> = []
  for (const member of real.members) {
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
    await registry.seed({ groupID: params.id, handle: member.handle, scope: world.scopes.base })
    members.push({ did: member.identity.id, world, store, registry, restart })
  }
  return { groupID: params.id, real, members }
}

export function createManualScheduler(): ManualScheduler {
  const pending: ManualScheduler['pending'] = []
  const tasks: Array<{
    state: { delayMs: number; cancelled: boolean }
    callback: () => void | Promise<void>
  }> = []
  return {
    pending,
    schedule: (callback, delayMs) => {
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
