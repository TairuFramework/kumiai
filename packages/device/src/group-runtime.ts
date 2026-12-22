import type { LogHub } from '@kumiai/hub-tunnel'
import type { GroupPeer } from '@kumiai/rpc'

import type { DeviceProtocols } from './device-types.js'
import { createTaskScope } from './tasks.js'

export type GroupSource = { hub: LogHub; logSource: string; hubStoreID?: string }
export type GroupRuntime<Protocols extends DeviceProtocols> = {
  run<TValue>(fn: (peer: GroupPeer<Protocols>) => Promise<TValue>): Promise<TValue>
  start(): Promise<void>
  stop(): Promise<void>
}
export type GroupRuntimeParams<Protocols extends DeviceProtocols> = {
  source(): Promise<GroupSource>
  build(source: GroupSource): Promise<GroupPeer<Protocols>>
}

export function createGroupRuntime<Protocols extends DeviceProtocols>(
  params: GroupRuntimeParams<Protocols>,
): GroupRuntime<Protocols> {
  const work = createTaskScope()
  let peer: GroupPeer<Protocols> | undefined
  let preparing: Promise<void> | undefined
  let starting: Promise<void> | undefined
  let stopping: Promise<void> | undefined
  return {
    run: (fn) =>
      work.run(async () => {
        if (peer == null) throw new Error('Group has no active peer')
        return await fn(peer)
      }),
    start: () => {
      preparing ??= work.run(async () => {
        const source = await params.source()
        work.signal.throwIfAborted()
        peer = await params.build(source)
        work.signal.throwIfAborted()
      })
      starting ??= work.run(async () => {
        await preparing
        work.signal.throwIfAborted()
        if (peer == null) throw new Error('Group has no active peer')
        await peer.replay()
      })
      return starting
    },
    stop: () => {
      work.close()
      stopping ??= (async () => {
        const errors: Array<unknown> = []
        await preparing?.catch(() => {})
        if (peer != null) {
          try {
            await peer.dispose()
          } catch (error) {
            errors.push(error)
          }
          try {
            await peer.drained()
          } catch (error) {
            errors.push(error)
          }
          peer = undefined
        }
        await work.settled()
        if (errors.length > 0) throw new AggregateError(errors, 'Group shutdown failed')
      })()
      return stopping
    },
  }
}
