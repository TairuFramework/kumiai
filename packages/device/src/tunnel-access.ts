import { raceSignal } from '@sozai/async'

import type { DeviceGroup, DeviceProtocols } from './device-types.js'
import type { TunnelContext } from './tunnel-context.js'
import {
  ACCEPT_TIMEOUT_MS,
  createKeyedTunnelSlots,
  MEMBER_ACCEPT_CALLS,
  REFUSAL_LIFETIME_MS,
} from './tunnel-limits.js'
import type { TunnelDefinitions } from './tunnel-types.js'

export type TunnelUse = { memberDID: string; protocol: string }
export type TunnelDecision = { round: number; result: 'accepted' | 'refused' | 'busy' }
export type TunnelAccess = {
  round(): number
  startRound(): number
  isRefused(use: TunnelUse): boolean
  ask(use: TunnelUse, signal: AbortSignal): Promise<TunnelDecision>
  drained(): Promise<void>
}
export type CreateTunnelAccessParams<Protocols extends DeviceProtocols> = {
  context: TunnelContext
  definitions: TunnelDefinitions<Protocols>
  group(): DeviceGroup<Protocols>
}

export const tunnelUseKey = ({ memberDID, protocol }: TunnelUse): string =>
  JSON.stringify([memberDID, protocol])

export function createTunnelAccess<Protocols extends DeviceProtocols>({
  context,
  definitions,
  group,
}: CreateTunnelAccessParams<Protocols>): TunnelAccess {
  const members = createKeyedTunnelSlots(MEMBER_ACCEPT_CALLS)
  const refusals = new Map<string, number>()
  const running = new Set<Promise<unknown>>()
  let round = 0

  const isRecent = (at: number) => context.runtime.monotonicNow() - at < REFUSAL_LIFETIME_MS
  const refuse = (key: string) => {
    for (const [known, at] of [...refusals]) if (!isRecent(at)) refusals.delete(known)
    refusals.set(key, context.runtime.monotonicNow())
  }
  const call = async (use: TunnelUse, signal: AbortSignal) => {
    const accept = definitions[use.protocol]?.accept
    if (accept == null) return true
    return await accept({ ...use, group: group(), signal })
  }

  return {
    round: () => round,
    startRound: () => {
      refusals.clear()
      return ++round
    },
    isRefused: (use) => {
      const at = refusals.get(tunnelUseKey(use))
      return at != null && isRecent(at)
    },
    ask: async (use, signal) => {
      const started = round
      if (definitions[use.protocol]?.accept == null) return { round: started, result: 'accepted' }
      const key = tunnelUseKey(use)
      const releaseMember = members.tryTake(key)
      const releaseDevice = releaseMember == null ? null : context.slots.accepts.tryTake()
      if (releaseMember == null || releaseDevice == null) {
        releaseMember?.()
        return { round: started, result: 'busy' }
      }
      const limit = new AbortController()
      const timer = setTimeout(
        () => limit.abort(new Error('The access check took too long')),
        ACCEPT_TIMEOUT_MS,
      )
      const callSignal = AbortSignal.any([signal, limit.signal])
      const answer = call(use, callSignal)
      const work = answer
        .catch(() => {})
        .then(() => {
          releaseMember()
          releaseDevice()
          running.delete(work)
        })
      running.add(work)
      let accepted = false
      try {
        accepted = (await raceSignal(answer, callSignal)) === true
      } catch (error) {
        signal.throwIfAborted()
        context.logger?.warn('A tunnel access check failed', { ...use, error })
      } finally {
        clearTimeout(timer)
      }
      signal.throwIfAborted()
      if (!accepted && started === round) refuse(key)
      return { round: started, result: accepted ? 'accepted' : 'refused' }
    },
    drained: async () => {
      while (running.size > 0) await Promise.all(running)
    },
  }
}
