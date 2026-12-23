import type { LogHub } from '@kumiai/hub-tunnel'
import type { GroupPeer } from '@kumiai/rpc'
import type { Logger } from '@sozai/log'

import type { DeviceProtocols } from './device-types.js'
import { DeviceDisposedError, HubUnavailableError } from './errors.js'
import { createGroupHub, type GroupHub } from './group-hub.js'
import { SettlementHookError } from './hook-errors.js'
import { awaitSourceWork } from './hub-source.js'
import type { DevicePresence } from './presence.js'
import type { DeviceRecovery } from './recovery.js'
import { createTaskScope } from './tasks.js'

export type GroupSource = { hub: LogHub; logSource: string; hubStoreID?: string }
export type GroupRuntime<Protocols extends DeviceProtocols> = {
  presence?: DevicePresence
  recovery?: DeviceRecovery
  status(): {
    running: boolean
    settled: boolean
    replayed: boolean
    activated: boolean
    error?: unknown
    stopped: boolean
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
  onFailure?(error: unknown): void
  settle?(peer: GroupPeer<Protocols>, signal: AbortSignal): Promise<void>
  source(signal: AbortSignal): Promise<GroupSource>
  build(source: GroupSource, signal: AbortSignal): Promise<GroupPeer<Protocols>>
}

export function createGroupRuntime<Protocols extends DeviceProtocols>(
  params: GroupRuntimeParams<Protocols>,
): GroupRuntime<Protocols> {
  const work = createTaskScope()
  let reconciled = Promise.withResolvers<void>()
  const ready = Promise.withResolvers<void>()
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
  const runtime: GroupRuntime<Protocols> = {
    status: () => ({
      running: peer != null && stopping == null && !work.signal.aborted,
      settled,
      replayed,
      activated: peer?.isActivated() ?? false,
      error: failure ?? settlementError,
      stopped: work.signal.aborted,
    }),
    run: (fn) =>
      stopping != null
        ? Promise.reject(failure)
        : work.run(async () => {
            if (starting != null || (peer == null && params.hubURL != null)) {
              let timer: ReturnType<typeof setTimeout> | undefined
              try {
                await awaitSourceWork({
                  work: Promise.race([
                    ready.promise,
                    new Promise<never>((_, reject) => {
                      timer = setTimeout(
                        () => reject(new HubUnavailableError(params.hubURL ?? 'local')),
                        30_000,
                      )
                    }),
                  ]),
                  signal: work.signal,
                })
              } finally {
                clearTimeout(timer)
              }
            }
            work.signal.throwIfAborted()
            if (peer == null) throw new Error('Group has no active peer')
            return await awaitSourceWork({ work: fn(peer), signal: work.signal })
          }),
    start: () => {
      preparing ??= work.run(async () => {
        const source = await params.source(work.signal)
        work.signal.throwIfAborted()
        hubView = createGroupHub(source.hub)
        peer = await params.build({ ...source, hub: hubView.hub }, work.signal)
        work.signal.throwIfAborted()
        ready.resolve()
        params.onChange?.()
      })
      starting ??= work.run(async () => {
        reconciling = true
        await preparing
        work.signal.throwIfAborted()
        if (peer == null) throw new Error('Group has no active peer')
        try {
          if (params.settle == null)
            await awaitSourceWork({ work: peer.replay(), signal: work.signal })
          else
            await awaitSourceWork({ work: params.settle(peer, work.signal), signal: work.signal })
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
          retryTimer = setTimeout(() => runtime.reconcile(), Math.min(20_000, 250 * 2 ** attempt++))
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
      if (stopping != null) return
      if (reconciling) {
        again = true
        return
      }
      clearTimeout(retryTimer)
      starting = undefined
      if (settled) {
        settled = false
        reconciled = Promise.withResolvers<void>()
        params.onChange?.()
      }
      void runtime.start().catch((error) => params.onFailure?.(error))
    },
    commit: (fn) =>
      runtime.run(async (peer) => {
        let timer: ReturnType<typeof setTimeout> | undefined
        try {
          await awaitSourceWork({
            work: Promise.race([
              (async () => {
                await starting
                await reconciled.promise
              })(),
              new Promise<never>((_, reject) => {
                timer = setTimeout(
                  () =>
                    reject(
                      settlementError instanceof SettlementHookError
                        ? settlementError
                        : new HubUnavailableError(params.hubURL ?? 'local', {
                            cause: settlementError,
                          }),
                    ),
                  30_000,
                )
              }),
            ]),
            signal: work.signal,
          })
        } finally {
          clearTimeout(timer)
        }
        work.signal.throwIfAborted()
        return await fn(peer)
      }),
    stop: (error) => {
      runtime.presence?.dispose()
      clearTimeout(retryTimer)
      if (stopping == null || error != null) failure = error ?? new DeviceDisposedError()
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
