import type { RecoveryBinding, RecoveryPolicy } from '@kumiai/mls-rpc'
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
    forgotten: (tx, groupID, last) => calls.run(() => hooks?.forgotten?.(tx, groupID, last)),
  }
}

export function trackControllers<TScope>({
  calls,
  controllers,
  signal,
}: {
  calls: HostCalls
  controllers?: RecoveryPolicy<TScope> & { renew?: RecoveryBinding }
  signal?: AbortSignal
}): (RecoveryPolicy<TScope> & { renew?: RecoveryBinding }) | undefined {
  if (controllers == null) return undefined
  const untilStopped = async <TValue>(fn: () => Promise<TValue>): Promise<TValue> => {
    signal?.throwIfAborted()
    const result = fn()
    const value = await (signal == null ? result : raceSignal(result, signal))
    signal?.throwIfAborted()
    return value
  }
  const run = <TValue>(fn: () => Promise<TValue>): Promise<TValue> =>
    calls.run(() => untilStopped(fn))
  const { renew, authorizeRequester, openCandidate } = controllers
  return {
    renew:
      renew == null
        ? undefined
        : (request) => run(async () => structuredClone(await renew(structuredClone(request)))),
    authorizeRequester:
      authorizeRequester == null
        ? undefined
        : (request) => untilStopped(async () => authorizeRequester(structuredClone(request))),
    openCandidate:
      openCandidate == null
        ? undefined
        : async (candidate) => {
            const authority = await run(() => openCandidate(structuredClone(candidate)))
            return authority == null
              ? null
              : {
                  isSignerAllowed: (signer) =>
                    run(() => authority.isSignerAllowed(structuredClone(signer))),
                  assertCurrent: (tx, signers) =>
                    run(() => authority.assertCurrent(tx, structuredClone(signers))),
                }
          },
  }
}
