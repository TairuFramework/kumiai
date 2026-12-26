import type { RecoveryBinding } from '@kumiai/mls-rpc'
import { raceSignal } from '@sozai/async'

import type { DeviceHooks } from './device-types.js'

export type HostCalls = {
  isRunning(): boolean
  run<TValue>(fn: () => TValue | Promise<TValue>): Promise<TValue>
}

export function createHostCalls(): HostCalls {
  let running = 0
  return {
    isRunning: () => running > 0,
    run: async (fn) => {
      running++
      try {
        return await fn()
      } finally {
        running--
      }
    },
  }
}

export type TrackHooksParams<TScope> = { calls: HostCalls; hooks?: DeviceHooks<TScope> }

export function trackHooks<TScope>({
  calls,
  hooks,
}: TrackHooksParams<TScope>): Required<DeviceHooks<TScope>> {
  return {
    joined: (tx, event) => calls.run(() => hooks?.joined?.(tx, event)),
    stateChanged: (tx, change) => calls.run(() => hooks?.stateChanged?.(tx, change)),
    admitCommit: (tx, commit) => calls.run(() => hooks?.admitCommit?.(tx, commit)),
    commitLost: (tx, commit) => calls.run(() => hooks?.commitLost?.(tx, commit)),
    forgotten: (tx, groupID) => calls.run(() => hooks?.forgotten?.(tx, groupID)),
  }
}

export function trackControllers({
  calls,
  controllers,
  signal,
}: {
  calls: HostCalls
  controllers?: { renew?: RecoveryBinding }
  signal?: AbortSignal
}): { renew?: RecoveryBinding } | undefined {
  const renew = controllers?.renew
  return controllers == null
    ? undefined
    : {
        renew:
          renew == null
            ? undefined
            : (request) =>
                calls.run(() => {
                  signal?.throwIfAborted()
                  const result = renew(request)
                  return signal == null ? result : raceSignal(Promise.resolve(result), signal)
                }),
      }
}
