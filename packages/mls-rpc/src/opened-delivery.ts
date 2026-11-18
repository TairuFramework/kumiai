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
  sortPendingAppFrames,
} from '@kumiai/rpc'
import { getRetryDelay } from '@sozai/async'

import { coordinatorBinding, type EntryCapability, entryCapability } from './entry-capability.js'
import { handlerCompletionForEntry } from './handler-completion.js'
import { copyStoredValue } from './memory-incarnation-stores.js'
import { GroupStateConflictError } from './persistence-errors.js'
import type {
  GroupKey,
  GroupPersistence,
  GroupTransaction,
  PendingAppFrame,
  PendingAppFrames,
} from './persistence-types.js'
import type { OpenedAppHandlerResolver } from './registry/types.js'

type DeliveryState = {
  key: GroupKey
  lanes: Map<string, Promise<unknown>>
  sources: Set<Parameters<OpenedDeliveryBinding['attach']>[1]>
  context?: OpenedDeliveryContext
  drain?: Promise<void>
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
    state = { key: { ...key }, lanes: new Map(), sources: new Set() }
    groups.set(id, state)
  }
  return state
}
function bindContext(state: DeliveryState, context: OpenedDeliveryContext): void {
  requireOpenedDeliveryContext(context)
  if (state.context !== undefined && state.context !== context)
    throw new TypeError('Opened delivery requires the shared coordinator context')
  state.context = context
}
async function serial<T>(state: DeliveryState, protocol: string, fn: () => Promise<T>): Promise<T> {
  const previous = state.lanes.get(protocol) ?? Promise.resolve()
  const next = previous.catch(() => {}).then(fn)
  state.lanes.set(protocol, next)
  try {
    return await next
  } finally {
    if (state.lanes.get(protocol) === next) state.lanes.delete(protocol)
  }
}
function assertHealthy(capability: EntryCapability<GroupTransaction>): void {
  if (capability.failureSignal?.aborted) throw capability.failureSignal.reason
}
async function pauseOpenedRetry(delay: number, signal: AbortSignal | undefined): Promise<void> {
  if (signal?.aborted) throw signal.reason
  await new Promise<void>((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      reject(signal?.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort)
      resolve()
    }, delay)
    signal?.addEventListener('abort', abort, { once: true })
  })
}
export function bindRegistryOpenedDelivery<TTx extends GroupTransaction>(params: {
  binding: object
  capability: EntryCapability<TTx>
  key: GroupKey
  pending: PendingAppFrames
}): void {
  const key = { ...params.key }
  const { capability } = params
  const state = deliveryState(params.binding, key)
  const binding: OpenedDeliveryBinding = {
    key,
    failureSignal: capability.failureSignal,
    list: () => capability.read(key.groupID, (reads) => reads.pendingFrames(key.incarnation)),
    complete: (id) =>
      handlerCompletionForEntry({ capability, binding: params.binding, key }).complete([id]),
    async claim(record, fn) {
      return await serial(state, record.frame.protocol, async () => {
        const saved = await capability.read(key.groupID, (reads) =>
          reads.appFrame(key.incarnation, record.frame.id),
        )
        if (saved.pending === null) return false
        await fn()
        return true
      })
    },
    attach(context, source) {
      bindContext(state, context)
      state.sources.add(source)
      return () => state.sources.delete(source)
    },
  }
  bindOpenedDelivery(params.pending, binding)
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
  const capability = entryCapability(params.persistence)
  const binding = coordinatorBinding(params.persistence)
  if (capability === null || binding === null)
    throw new GroupStateConflictError('Opened delivery requires registered entry capability')
  capability.assertRoot()
  const state = deliveryState(binding, key)
  bindContext(state, context)
  if (state.drain !== undefined) return await state.drain
  const completion = handlerCompletionForEntry({ capability, binding, key })
  const supplied =
    params.openedHandler?.({ key: { ...key }, completion, openedDeliveryContext: context }) ??
    params.deliver
  const handler =
    supplied === undefined
      ? undefined
      : normaliseOpenedAppHandler({
          deliver: supplied,
          completion,
          openedDeliveryContext: context,
        })
  const run = async () => {
    await Promise.all([...state.sources].map((source) => source.handoff()))
    const records = await capability.read(key.groupID, (reads) =>
      reads.pendingFrames(key.incarnation),
    )
    // A live claim can still be saving its cursor after removing its pending row.
    const protocols = new Set([
      ...records.map((record) => record.frame.protocol),
      ...state.lanes.keys(),
    ])
    await Promise.all(
      [...protocols].map(async (protocol) => {
        let delay = 100
        for (;;) {
          assertHealthy(capability)
          try {
            const delivered = await serial(state, protocol, async () => {
              const pending = await capability.read(key.groupID, (reads) =>
                reads.pendingFrames(key.incarnation),
              )
              const record = sortPendingAppFrames(pending).find(
                (record) => record.frame.protocol === protocol,
              )
              if (record === undefined) return false
              const source = [...state.sources].find((source) => source.canDeliver?.() !== false)
              const fallback = source?.handler ?? source?.deliver
              const dispatcher =
                handler ??
                (fallback === undefined
                  ? undefined
                  : normaliseOpenedAppHandler({
                      deliver: fallback,
                      completion,
                      openedDeliveryContext: context,
                    }))
              if (dispatcher === undefined) throw new Error('Missing opened delivery handler')
              await dispatcher.deliver(copyStoredValue(record))
              let completionDelay = 100
              for (;;) {
                assertHealthy(capability)
                try {
                  await Promise.all(
                    [...state.sources].map((source) => source.completed(record.frame.id)),
                  )
                  break
                } catch {
                  assertHealthy(capability)
                  await pauseOpenedRetry(completionDelay, capability.failureSignal)
                  completionDelay = getRetryDelay(
                    {
                      maxAttempts: 1,
                      backoff: {
                        initialMs: completionDelay,
                        multiplier: 2,
                        maxMs: 15_000,
                        jitter: false,
                      },
                    },
                    2,
                  )
                }
              }
              return true
            })
            if (!delivered) return
            delay = 100
          } catch {
            assertHealthy(capability)
            await pauseOpenedRetry(delay, capability.failureSignal)
            delay = getRetryDelay(
              {
                maxAttempts: 1,
                backoff: { initialMs: delay, multiplier: 2, maxMs: 15_000, jitter: false },
              },
              2,
            )
          }
        }
      }),
    )
  }
  state.drain = run()
  try {
    await state.drain
  } finally {
    state.drain = undefined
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
