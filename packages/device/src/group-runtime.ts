import type { LogHub } from '@kumiai/hub-tunnel'
import { type GroupPeer, PeerErrors } from '@kumiai/rpc'
import { defer, getBackoffDelay, raceSignal } from '@sozai/async'
import type { Logger } from '@sozai/log'

import type { DeviceProtocols } from './device-types.js'
import { DeviceErrors } from './error-registry.js'
import { DeviceDisposedError, HubUnavailableError, ShutdownError } from './errors.js'
import { createGroupHub, type GroupHub } from './group-hub.js'
import type { DevicePresence } from './presence.js'
import type { DeviceRecovery } from './recovery.js'
import { asRefusal } from './refusal.js'
import { createTaskScope } from './tasks.js'
import { withTimeout } from './timeout.js'
import { SHUTDOWN_WARNING_MS } from './tunnel-limits.js'
import type { GroupTunnels } from './tunnels.js'

const STALLED_AFTER_DEADLINES = 3

export type GroupSource = { hub: LogHub; logSource: string; hubStoreID?: string }
export type StopRuntimeOptions = { refusal?: unknown }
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
    subscriptionError?: unknown
    stopped: boolean
    closed: boolean
  }
  retrySubscriptions?(): void
  refusal(): unknown
  run<TValue>(fn: (peer: GroupPeer<Protocols>) => Promise<TValue>): Promise<TValue>
  start(): Promise<void>
  reconcile(options?: { preserveRetry?: boolean }): void
  commit<TValue>(
    fn: (peer: GroupPeer<Protocols>, signal: AbortSignal) => Promise<TValue>,
  ): Promise<TValue>
  stop(error?: unknown, options?: StopRuntimeOptions): Promise<void>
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
  let deadlines = 0
  const warnings = new Set<string>()
  let failure: unknown
  let refusal: unknown
  let settlementError: unknown
  let subscriptionError: unknown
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
  const settlementFailed = (error: unknown): unknown => {
    deadlines = PeerErrors.is(error, 'COMMIT_DEADLINE') ? deadlines + 1 : 0
    if (deadlines < STALLED_AFTER_DEADLINES) return error
    if (deadlines === STALLED_AFTER_DEADLINES)
      params.logger?.error('Group settlement is stalled', { groupID: params.groupID, error })
    return DeviceErrors.create('SETTLEMENT_STALLED', {
      message: 'Group settlement keeps reaching the commit deadline',
      cause: error,
    })
  }
  const waitForPeer = async (): Promise<GroupPeer<Protocols>> => {
    if (starting != null || (peer == null && params.hubURL != null)) {
      await withTimeout({
        work: ready.promise,
        delay: 30_000,
        signal: work.signal,
        error: () => new HubUnavailableError(params.hubURL ?? 'local'),
      })
    }
    work.signal.throwIfAborted()
    if (peer == null)
      throw DeviceErrors.create('GROUP_PEER_MISSING', { message: 'Group has no active peer' })
    return peer
  }
  const call = async <TValue>(
    fn: (peer: GroupPeer<Protocols>, signal: AbortSignal) => Promise<TValue>,
    prepare?: () => Promise<void>,
  ): Promise<TValue> => {
    if (stopping != null) throw refusal
    return work.run(async () => {
      let current: GroupPeer<Protocols>
      try {
        current = await waitForPeer()
        await prepare?.()
        work.signal.throwIfAborted()
      } catch (error) {
        throw work.signal.aborted ? refusal : error
      }
      return await raceSignal(fn(current, work.signal), work.signal)
    })
  }
  const runtime: GroupRuntime<Protocols> = {
    status: () => ({
      running: peer != null && stopping == null && !work.signal.aborted,
      settled,
      replayed,
      activated: peer?.isActivated() ?? false,
      error: failure ?? settlementError,
      subscriptionError,
      stopped: work.signal.aborted,
      closed: params.isLogClosed?.() === true,
    }),
    retrySubscriptions: () => hubView?.retry(),
    refusal: () => refusal,
    run: (fn) => call(fn),
    start: () => {
      preparing ??= work.run(async () => {
        const source = await params.source(work.signal)
        work.signal.throwIfAborted()
        hubView = createGroupHub(source.hub, (error) => {
          if (work.signal.aborted) return
          subscriptionError = error ?? undefined
          if (error != null)
            params.logger?.warn('Group subscriptions keep failing', {
              groupID: params.groupID,
              error,
            })
          params.onChange?.()
        })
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
        if (peer == null)
          throw DeviceErrors.create('GROUP_PEER_MISSING', { message: 'Group has no active peer' })
        try {
          if (params.settle == null) await raceSignal(peer.replay(), work.signal)
          else await raceSignal(params.settle(peer, work.signal), work.signal)
          attempt = 0
          deadlines = 0
          warnings.clear()
          settlementError = undefined
          settled = true
          replayed = true
          reconciled.resolve()
          params.onChange?.()
        } catch (error) {
          settlementError = settlementFailed(error)
          params.onChange?.()
          if (work.signal.aborted || params.retry?.(error) !== true) throw error
          const message = error instanceof Error ? error.message : String(error)
          if (!warnings.has(message)) {
            warnings.add(message)
            params.logger?.warn('Group settlement will retry', { groupID: params.groupID, error })
          }
          clearTimeout(retryTimer)
          retryTimer = setTimeout(
            () => {
              retryTimer = undefined
              runtime.reconcile()
            },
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
    reconcile: (options) => {
      if (stopping != null || (settled && params.isLogClosed?.() === true)) return
      if (options?.preserveRetry === true && retryTimer != null) return
      if (reconciling) {
        again = true
        return
      }
      clearTimeout(retryTimer)
      retryTimer = undefined
      starting = undefined
      if (settled) {
        settled = false
        reconciled = defer<void>()
        params.onChange?.()
      }
      void runtime.start().catch((error) => params.onFailure?.(error))
    },
    commit: (fn) =>
      call(fn, () =>
        withTimeout({
          work: (async () => {
            await starting
            await reconciled.promise
          })(),
          delay: 30_000,
          signal: work.signal,
          error: () =>
            DeviceErrors.isDirect(settlementError, 'SETTLEMENT_HOOK_FAILED')
              ? settlementError
              : new HubUnavailableError(params.hubURL ?? 'local', { cause: settlementError }),
        }),
      ),
    stop: (error, options) => {
      runtime.presence?.dispose()
      clearTimeout(retryTimer)
      if (stopping == null || error != null) {
        failure = error ?? new DeviceDisposedError()
        refusal = options?.refusal ?? asRefusal(failure)
      }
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
          if (errors.length > 0) throw new ShutdownError('Group shutdown failed', errors)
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
