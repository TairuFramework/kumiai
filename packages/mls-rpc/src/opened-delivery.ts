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
import { getReporter } from '@sozai/log'

import { coordinatorBinding, type EntryCapability, entryCapability } from './entry-capability.js'
import { handlerCompletionForEntry, handlerCompletionForGeneration } from './handler-completion.js'
import { copyStoredValue } from './memory-incarnation-stores.js'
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
  joinRegistryStoredDelivery,
  registerRegistryOpenedFacade,
  registryDeliveryForEntry,
  registryDeliverySlot,
  withRegistryProtocolClaim,
} from './record-delivery-adapter.js'
import type { OpenedAppHandlerResolver } from './registry/types.js'

type DeliveryState = {
  binding: object
  key: GroupKey
  lanes: Map<string, Promise<unknown>>
  sources: Set<Parameters<OpenedDeliveryBinding['attach']>[1]>
  readonly context?: OpenedDeliveryContext
  drain?: Promise<void>
  handler?: OpenedAppHandler<GroupTransaction>
  errors: Map<string, { error: unknown }>
  waiters: Set<(error: unknown) => void>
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
      lanes: registryDeliverySlot(binding, key).lanes,
      sources: registryDeliverySlot(binding, key).sources,
      errors: new Map(),
      waiters: new Set(),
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
async function serial<T>(state: DeliveryState, protocol: string, fn: () => Promise<T>): Promise<T> {
  // Lane cleanup joins completed dispatch ownership explicitly, including wrapped claims.
  return await withRegistryProtocolClaim({
    binding: state.binding,
    key: state.key,
    protocol,
    work: fn,
  })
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
}

async function _legacyJoinStoredOpened<TTx extends GroupTransaction>(params: {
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
  await registryDeliverySlot(binding, key).replacement
  bindContext(state, context)
  const join = async () => {
    if (state.errors.size > 0) throw state.errors.values().next().value?.error
    let reject!: (error: unknown) => void
    const failed = new Promise<never>((_resolve, fail) => {
      reject = fail
    })
    state.waiters.add(reject)
    try {
      await Promise.race([state.drain, failed])
    } finally {
      state.waiters.delete(reject)
    }
  }
  const completion = handlerCompletionForEntry({ capability, binding, key })
  const supplied =
    params.openedHandler?.({ key: { ...key }, completion, openedDeliveryContext: context }) ??
    params.deliver
  const joiningHandler =
    supplied === undefined
      ? undefined
      : normaliseOpenedAppHandler({
          deliver: supplied,
          completion,
          openedDeliveryContext: context,
        })
  if (joiningHandler !== undefined) state.handler ??= joiningHandler
  if (state.drain !== undefined) return await join()
  const report = getReporter(['kumiai', 'mls-rpc'], '@kumiai/mls-rpc')
  const stalled = (protocol: string, error: unknown, record?: PendingAppFrame) => {
    state.errors.set(protocol, { error })
    for (const reject of state.waiters) reject(error)
    try {
      report('Stored app delivery stalled; retrying', error)
    } catch {}
    if (record !== undefined)
      for (const source of state.sources) {
        try {
          source.stalled?.(record, error)
        } catch {}
      }
  }
  const resumed = (protocol: string, record?: PendingAppFrame) => {
    state.errors.delete(protocol)
    if (record !== undefined)
      for (const source of state.sources) {
        try {
          source.resumed?.(record)
        } catch {}
      }
  }
  const handler = state.handler
  if (handler !== undefined)
    registryDeliveryForEntry({ binding, capability, key }).setDispatcher((record) =>
      handler.deliver(record),
    )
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
        let waitingForHandler = false
        let retryRecord: PendingAppFrame | undefined
        for (;;) {
          assertHealthy(capability)
          retryRecord = undefined
          try {
            const delivered = await serial(state, protocol, async () => {
              const pending = await capability.read(key.groupID, (reads) =>
                reads.pendingFrames(key.incarnation),
              )
              const record = sortPendingAppFrames(pending).find(
                (record) => record.frame.protocol === protocol,
              )
              if (record === undefined) {
                resumed(protocol, retryRecord)
                retryRecord = undefined
                return false
              }
              retryRecord = record
              const source = [...state.sources].find((source) => source.canDeliver?.() !== false)
              const fallback = source?.handler ?? source?.deliver
              const dispatcher =
                state.handler ??
                (fallback === undefined
                  ? undefined
                  : normaliseOpenedAppHandler({
                      deliver: fallback,
                      completion,
                      openedDeliveryContext: context,
                    }))
              if (dispatcher === undefined) {
                state.errors.delete(protocol)
                if (!waitingForHandler) {
                  waitingForHandler = true
                  // Absence supersedes prior health without fabricating a source resume.
                  try {
                    report('Stored app delivery waiting for an opened handler')
                  } catch {}
                }
                return 'waiting-for-handler' as const
              }
              if (waitingForHandler) delay = 100
              waitingForHandler = false
              await dispatcher.deliver(copyStoredValue(record))
              let completionDelay = 100
              for (;;) {
                assertHealthy(capability)
                try {
                  await Promise.all(
                    [...state.sources].map((source) => source.completed(record.frame.id)),
                  )
                  break
                } catch (error) {
                  assertHealthy(capability)
                  stalled(protocol, error, record)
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
              resumed(protocol, record)
              retryRecord = undefined
              return true
            })
            if (delivered === 'waiting-for-handler') {
              // Absence is not a failed delivery. Storage-only completion can satisfy this join.
              await pauseOpenedRetry(delay, capability.failureSignal)
              delay = getRetryDelay(
                {
                  maxAttempts: 1,
                  backoff: { initialMs: delay, multiplier: 2, maxMs: 15_000, jitter: false },
                },
                2,
              )
              continue
            }
            if (!delivered) return
            delay = 100
          } catch (error) {
            assertHealthy(capability)
            stalled(protocol, error, retryRecord)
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
  // Keep retry ownership after a join reports failure. Every caller can rejoin recovery.
  const work = run()
  state.drain = work
  void work.then(
    () => {
      state.drain = undefined
      state.handler = undefined
      state.errors.clear()
    },
    (error: unknown) => {
      for (const reject of state.waiters) reject(error)
      state.errors.clear()
      state.handler = undefined
      state.drain = undefined
    },
  )
  await join()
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
