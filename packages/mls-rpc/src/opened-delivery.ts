import {
  assertOpenedDeliveryEntry,
  bindOpenedDelivery,
  createRetainedIngress,
  normaliseOpenedAppHandler,
  type OpenedAppHandler,
  type OpenedDeliveryBinding,
  type OpenedDeliveryContext,
  type RetainedIngress,
  requireOpenedDeliveryContext,
} from '@kumiai/rpc'

import { coordinatorBinding, type EntryCapability, entryCapability } from './entry-capability.js'
import { handlerCompletionForEntry, handlerCompletionForGeneration } from './handler-completion.js'
import { GroupStateConflictError } from './persistence-errors.js'
import type {
  GroupKey,
  GroupPersistence,
  GroupTransaction,
  PendingAppFrame,
  PendingAppFrames,
} from './persistence-types.js'
import {
  createRegistryOpenedBinding,
  holdRegistryStoredDispatcher,
  joinRegistryStoredDelivery,
  registerRegistryOpenedFacade,
  registryDeliveryForEntry,
  registryDeliverySlot,
} from './record-delivery-adapter.js'
import type { OpenedAppHandlerResolver } from './registry/types.js'

type DeliveryState = {
  binding: object
  key: GroupKey
  sources: Set<Parameters<OpenedDeliveryBinding['attach']>[1]>
  readonly context?: OpenedDeliveryContext
}
const registryContexts = new WeakMap<object, OpenedDeliveryContext>()
export function bindRegistryOpenedContext(
  registry: object,
  context: OpenedDeliveryContext | undefined,
): void {
  if (context !== undefined) registryContexts.set(registry, requireOpenedDeliveryContext(context))
}
export function registryOpenedDeliveryContext(registry: object): OpenedDeliveryContext | undefined {
  return registryContexts.get(registry)
}
export function storedOpenedDeliveryContext(
  binding: object,
  key: GroupKey,
): OpenedDeliveryContext | undefined {
  return coordinators.get(binding)?.get(JSON.stringify([key.groupID, key.incarnation]))?.context
}
export function assertStoredOpenedEntry(binding: object, key?: GroupKey): void {
  for (const state of coordinators.get(binding)?.values() ?? [])
    assertOpenedDeliveryEntry(state.context, { key: key ?? state.key })
}
const coordinators = new WeakMap<object, Map<string, DeliveryState>>()
function deliveryState(binding: object, key: GroupKey): DeliveryState {
  let groups = coordinators.get(binding)
  if (groups === undefined) {
    groups = new Map()
    coordinators.set(binding, groups)
  }
  const id = JSON.stringify([key.groupID, key.incarnation])
  let state = groups.get(id)
  if (state === undefined) {
    state = {
      binding,
      key: { ...key },
      get context() {
        return registryDeliverySlot(binding, key).context
      },
      sources: registryDeliverySlot(binding, key).sources,
    }
    groups.set(id, state)
  }
  return state
}
function bindContext(state: DeliveryState, context: OpenedDeliveryContext): void {
  requireOpenedDeliveryContext(context)
  if (state.context !== undefined && state.context !== context)
    throw new TypeError('Opened delivery requires the shared coordinator context')
  registryDeliverySlot(state.binding, state.key).context = context
}
export function bindRegistryOpenedDelivery<TTx extends GroupTransaction>(params: {
  binding: object
  capability: EntryCapability<TTx>
  key: GroupKey
  pending: PendingAppFrames
  activate?: boolean
}): void {
  const delivery = registryDeliveryForEntry(params)
  deliveryState(params.binding, params.key)
  registerRegistryOpenedFacade(params.binding, params.key, params.pending)
  bindOpenedDelivery(params.pending, createRegistryOpenedBinding({ ...params, delivery }))
  if (params.activate && !delivery.owner.isFailed()) delivery.activate()
}

export async function prepareStoredOpened(binding: object, key: GroupKey): Promise<void> {
  const state = deliveryState(binding, key)
  await Promise.all([...state.sources].map((source) => source.prepare()))
}

export function handoffStoredOpened(binding: object, key: GroupKey): Promise<void> {
  const state = deliveryState(binding, key)
  return Promise.all([...state.sources].map((source) => source.handoff())).then(() => {})
}

export async function drainStoredOpened<TTx extends GroupTransaction>(params: {
  persistence: GroupPersistence<TTx>
  key: GroupKey
  deliver: OpenedAppHandler<TTx> | ((record: PendingAppFrame) => Promise<void>)
  openedDeliveryContext: OpenedDeliveryContext
}): Promise<void> {
  assertOpenedDeliveryEntry(params.openedDeliveryContext, { key: params.key })
  await joinStoredOpened(params)
}

export async function joinStoredOpened<TTx extends GroupTransaction>(params: {
  persistence: GroupPersistence<TTx>
  key: GroupKey
  deliver?: OpenedAppHandler<TTx> | ((record: PendingAppFrame) => Promise<void>)
  openedHandler?: OpenedAppHandlerResolver<TTx>
  openedDeliveryContext: OpenedDeliveryContext
}): Promise<void> {
  const key = { ...params.key }
  const context = requireOpenedDeliveryContext(params.openedDeliveryContext)
  assertOpenedDeliveryEntry(context, { key })
  const capability = entryCapability(params.persistence)
  const binding = coordinatorBinding(params.persistence)
  if (!capability || !binding)
    throw new GroupStateConflictError('Opened delivery requires registered entry capability')
  capability.assertRoot()
  const replacement = registryDeliverySlot(binding, key).replacement
  if (replacement !== undefined) await replacement
  const delivery = registryDeliveryForEntry({ binding, capability, key })
  bindContext(deliveryState(binding, key), context)
  const completion = handlerCompletionForEntry({ binding, capability, key })
  const slot = registryDeliverySlot(binding, key)
  const releaseDispatcher = holdRegistryStoredDispatcher(delivery)
  try {
    slot.installDispatcher = (delivery, nextCapability) => {
      const nextCompletion = handlerCompletionForGeneration({
        capability: nextCapability as EntryCapability<TTx>,
        binding,
        key,
        delivery,
      })
      const nextSupplied =
        params.openedHandler?.({
          key: { ...key },
          completion: nextCompletion,
          openedDeliveryContext: context,
        }) ?? (typeof params.deliver === 'function' ? params.deliver : undefined)
      if (nextSupplied !== undefined) {
        const nextHandler = normaliseOpenedAppHandler({
          deliver: nextSupplied,
          completion: nextCompletion,
          openedDeliveryContext: context,
        })
        delivery.setDispatcher((record) => nextHandler.deliver(record), true)
      }
    }
    const supplied =
      params.openedHandler?.({ key, completion, openedDeliveryContext: context }) ?? params.deliver
    if (supplied !== undefined) {
      const handler = normaliseOpenedAppHandler({
        deliver: supplied,
        completion,
        openedDeliveryContext: context,
      })
      delivery.setDispatcher((record) => handler.deliver(record), true)
    }
    delivery.activate()
    await handoffStoredOpened(binding, key)
    return joinRegistryStoredDelivery(delivery)
  } finally {
    releaseDispatcher()
  }
}

const registryIngress = new WeakMap<object, Map<string, RetainedIngress>>()
export function registryRetainedIngress(registry: object, key: GroupKey): RetainedIngress {
  let holders = registryIngress.get(registry)
  if (holders === undefined) {
    holders = new Map()
    registryIngress.set(registry, holders)
  }
  const id = JSON.stringify([key.groupID, key.incarnation])
  let holder = holders.get(id)
  if (holder === undefined) {
    holder = createRetainedIngress()
    holders.set(id, holder)
  }
  return holder
}

export function releaseRegistryRetainedIngress(registry: object, key?: GroupKey): void {
  if (key === undefined) registryIngress.delete(registry)
  else registryIngress.get(registry)?.delete(JSON.stringify([key.groupID, key.incarnation]))
}
