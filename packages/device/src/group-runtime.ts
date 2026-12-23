import type { LogHub } from '@kumiai/hub-tunnel'
import type { GroupPeer } from '@kumiai/rpc'
import type { Logger } from '@sozai/log'

import type { DeviceProtocols } from './device-types.js'
import { DeviceDisposedError, HubUnavailableError } from './errors.js'
import { createGroupHub, type GroupHub } from './group-hub.js'
import { awaitSourceWork } from './hub-source.js'
import { createTaskScope } from './tasks.js'

export type GroupSource = { hub: LogHub; logSource: string; hubStoreID?: string }
export type GroupRuntime<Protocols extends DeviceProtocols> = {
  run<TValue>(fn: (peer: GroupPeer<Protocols>) => Promise<TValue>): Promise<TValue>
  start(): Promise<void>
  stop(error?: unknown): Promise<void>
}
export type GroupRuntimeParams<Protocols extends DeviceProtocols> = {
  groupID?: string
  hubURL?: string
  logger?: Logger
  source(signal: AbortSignal): Promise<GroupSource>
  build(source: GroupSource, signal: AbortSignal): Promise<GroupPeer<Protocols>>
}

export function createGroupRuntime<Protocols extends DeviceProtocols>(
  params: GroupRuntimeParams<Protocols>,
): GroupRuntime<Protocols> {
  const work = createTaskScope()
  const ready = Promise.withResolvers<void>()
  let hubView: GroupHub | undefined
  let peer: GroupPeer<Protocols> | undefined
  let preparing: Promise<void> | undefined
  let starting: Promise<void> | undefined
  let stopping: Promise<void> | undefined
  let failure: unknown
  return {
    run: (fn) =>
      stopping != null
        ? Promise.reject(failure)
        : work.run(async () => {
            if (peer == null && (starting != null || params.hubURL != null)) {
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
            return await fn(peer)
          }),
    start: () => {
      preparing ??= work.run(async () => {
        const source = await params.source(work.signal)
        work.signal.throwIfAborted()
        hubView = createGroupHub(source.hub)
        peer = await params.build({ ...source, hub: hubView.hub }, work.signal)
        ready.resolve()
        work.signal.throwIfAborted()
      })
      starting ??= work.run(async () => {
        await preparing
        work.signal.throwIfAborted()
        if (peer == null) throw new Error('Group has no active peer')
        await peer.replay()
      })
      const current = starting
      void current.catch(() => {
        starting = undefined
        if (peer == null) {
          preparing = undefined
        }
      })
      return current
    },
    stop: (error) => {
      if (stopping == null || error != null) failure = error ?? new DeviceDisposedError()
      work.close(failure)
      stopping ??= (async () => {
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
          if (errors.length > 0) throw new AggregateError(errors, 'Group shutdown failed')
        } finally {
          clearTimeout(timer)
        }
      })()
      return stopping
    },
  }
}
