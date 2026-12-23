import type { LogHub } from '@kumiai/hub-tunnel'
import type { GroupPeer } from '@kumiai/rpc'
import { defer, getBackoffDelay, raceSignal } from '@sozai/async'
import type { Logger } from '@sozai/log'

import type { DeviceProtocols } from './device-types.js'
import { DeviceDisposedError, HubUnavailableError } from './errors.js'
import { createGroupHub, type GroupHub } from './group-hub.js'
import { SettlementHookError } from './hook-errors.js'
import type { DevicePresence } from './presence.js'
import type { DeviceRecovery } from './recovery.js'
import { createTaskScope } from './tasks.js'
import { withTimeout } from './timeout.js'
import { SHUTDOWN_WARNING_MS } from './tunnel-limits.js'
import type { GroupTunnels } from './tunnels.js'

export type GroupSource = { hub: LogHub; logSource: string; hubStoreID?: string }
export type GroupRuntime<Protocols extends DeviceProtocols> = {
  presence?: DevicePresence
  recovery?: DeviceRecovery
  tunnels?: GroupTunnels
  status(): {
    running: boolean
    settled: boolean
    replayed: boolean
    activated: boolean
    error?: unknown
    stopped: boolean
    closed: boolean
  }
  run<TValue>(fn: (peer: GroupPeer<Protocols>) => Promise<TValue>): Promise<TValue>
  start(): Promise<void>
  reconcile(): void
  commit<TValue>(fn: (peer: GroupPeer<Protocols>) => Promise<TValue>): Promise<TValue>
  stop(error?: unknown): Promise<void>
}
export type GroupRuntimeParams<Protocols extends DeviceProtocols> = {
  groupID?: string
  hubURL?: string
  logger?: Logger
  onChange?(): void
  stopped?(): Promise<void>
  retry?(error: unknown): boolean
  isLogClosed?(): boolean
  onFailure?(error: unknown): void
  settle?(peer: GroupPeer<Protocols>, signal: AbortSignal): Promise<void>
  source(signal: AbortSignal): Promise<GroupSource>
  build(source: GroupSource, signal: AbortSignal): Promise<GroupPeer<Protocols>>
}

export function createGroupRuntime<Protocols extends DeviceProtocols>(
  params: GroupRuntimeParams<Protocols>,
): GroupRuntime<Protocols> {
  const work = createTaskScope()
  let reconciled = defer<void>()
  const ready = defer<void>()
  let hubView: GroupHub | undefined
  let peer: GroupPeer<Protocols> | undefined
  let preparing: Promise<void> | undefined
  let settled = false
  let replayed = false
  let reconciling = false
  let again = false
  let starting: Promise<void> | undefined
  let stopping: Promise<void> | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let attempt = 0
  const warnings = new Set<string>()
  let failure: unknown
  let settlementError: unknown
  const drainTunnels = async () => {
    const timer = setTimeout(
      () => params.logger?.warn('Group shutdown waits for tunnels', { groupID: params.groupID }),
      SHUTDOWN_WARNING_MS,
    )
    try {
      await runtime.tunnels?.drained()
    } finally {
      clearTimeout(timer)
    }
  }
  const runtime: GroupRuntime<Protocols> = {
    status: () => ({
      running: peer != null && stopping == null && !work.signal.aborted,
      settled,
      replayed,
      activated: peer?.isActivated() ?? false,
      error: failure ?? settlementError,
      stopped: work.signal.aborted,
      closed: params.isLogClosed?.() === true,
    }),
    run: (fn) =>
      stopping != null
        ? Promise.reject(failure)
        : work.run(async () => {
            if (starting != null || (peer == null && params.hubURL != null)) {
              await withTimeout({
                work: ready.promise,
                delay: 30_000,
                signal: work.signal,
                error: () => new HubUnavailableError(params.hubURL ?? 'local'),
              })
            }
            work.signal.throwIfAborted()
            if (peer == null) throw new Error('Group has no active peer')
            return await raceSignal(fn(peer), work.signal)
          }),
    start: () => {
      preparing ??= work.run(async () => {
        const source = await params.source(work.signal)
        work.signal.throwIfAborted()
        hubView = createGroupHub(source.hub)
        peer = await params.build({ ...source, hub: hubView.hub }, work.signal)
        work.signal.throwIfAborted()
        runtime.tunnels?.attach(source.hub)
        ready.resolve()
        params.onChange?.()
      })
      starting ??= work.run(async () => {
        reconciling = true
        await preparing
        work.signal.throwIfAborted()
        if (peer == null) throw new Error('Group has no active peer')
        try {
          if (params.settle == null) await raceSignal(peer.replay(), work.signal)
          else await raceSignal(params.settle(peer, work.signal), work.signal)
          attempt = 0
          warnings.clear()
          settlementError = undefined
          settled = true
          replayed = true
          reconciled.resolve()
          params.onChange?.()
        } catch (error) {
          settlementError = error
          params.onChange?.()
          if (work.signal.aborted || params.retry?.(error) !== true) throw error
          const message = error instanceof Error ? error.message : String(error)
          if (!warnings.has(message)) {
            warnings.add(message)
            params.logger?.warn('Group settlement will retry', { groupID: params.groupID, error })
          }
          clearTimeout(retryTimer)
          retryTimer = setTimeout(
            () => runtime.reconcile(),
            getBackoffDelay({ initialMs: 250, maxMs: 20_000 }, ++attempt),
          )
        }
      })
      const current = starting
      void current.then(
        () => {
          reconciling = false
          if (again) {
            again = false
            runtime.reconcile()
          }
        },
        () => {
          reconciling = false
          starting = undefined
          if (peer == null) preparing = undefined
        },
      )
      return current
    },
    reconcile: () => {
      if (stopping != null || (settled && params.isLogClosed?.() === true)) return
      if (reconciling) {
        again = true
        return
      }
      clearTimeout(retryTimer)
      starting = undefined
      if (settled) {
        settled = false
        reconciled = defer<void>()
        params.onChange?.()
      }
      void runtime.start().catch((error) => params.onFailure?.(error))
    },
    commit: (fn) =>
      runtime.run(async (peer) => {
        await withTimeout({
          work: (async () => {
            await starting
            await reconciled.promise
          })(),
          delay: 30_000,
          signal: work.signal,
          error: () =>
            settlementError instanceof SettlementHookError
              ? settlementError
              : new HubUnavailableError(params.hubURL ?? 'local', { cause: settlementError }),
        })
        work.signal.throwIfAborted()
        return await fn(peer)
      }),
    stop: (error) => {
      runtime.presence?.dispose()
      clearTimeout(retryTimer)
      if (stopping == null || error != null) failure = error ?? new DeviceDisposedError()
      void runtime.tunnels?.close(failure)
      runtime.recovery?.dispose()
      work.close(failure)
      stopping ??= Promise.resolve().then(async () => {
        const timer = setTimeout(
          () => params.logger?.warn('Group shutdown is still waiting', { groupID: params.groupID }),
          5000,
        )
        try {
          const errors: Array<unknown> = []
          await preparing?.catch(() => {})
          if (peer != null) {
            try {
              const disposing = peer.dispose()
              hubView?.close(failure)
              await disposing
            } catch (error) {
              errors.push(error)
            } finally {
              hubView?.close(failure)
            }
            try {
              await peer.drained()
            } catch (error) {
              errors.push(error)
            }
            peer = undefined
          }
          hubView?.close(failure)
          await work.settled()
          await drainTunnels()
          try {
            await params.stopped?.()
          } catch (error) {
            errors.push(error)
          }
          if (errors.length > 0) throw new AggregateError(errors, 'Group shutdown failed')
        } finally {
          clearTimeout(timer)
        }
      })
      params.onChange?.()
      return stopping
    },
  }
  return runtime
}
