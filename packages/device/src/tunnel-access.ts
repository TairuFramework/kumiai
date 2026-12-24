import { defer, raceSignal, sleep } from '@sozai/async'

import type { DeviceGroup, DeviceProtocols } from './device-types.js'
import { DeviceErrors } from './error-registry.js'
import type { TunnelContext } from './tunnel-context.js'
import {
  ACCEPT_TIMEOUT_MS,
  createKeyedTunnelSlots,
  PROTOCOL_ACCEPT_CALLS,
  REFUSAL_LIFETIME_MS,
} from './tunnel-limits.js'
import type { TunnelDefinitions } from './tunnel-types.js'

export type TunnelUse = { memberDID: string; protocol: string }
export type TunnelDecision = { round: number; result: 'accepted' | 'refused' | 'busy' }
export type RenewDecisionParams = {
  use: TunnelUse
  decision: TunnelDecision
  signal: AbortSignal
}
export type TunnelAccess = {
  round(): number
  startRound(): number
  isRefused(use: TunnelUse): boolean
  ask(use: TunnelUse, signal: AbortSignal): Promise<TunnelDecision>
  askAgain(use: TunnelUse, signal: AbortSignal): Promise<TunnelDecision>
  renew(params: RenewDecisionParams): Promise<TunnelDecision>
  end(): void
  drained(): Promise<void>
}
export type CreateTunnelAccessParams<Protocols extends DeviceProtocols> = {
  context: TunnelContext
  definitions: TunnelDefinitions<Protocols>
  group(): DeviceGroup<Protocols>
}

type RepeatedCheck = {
  round: number
  startedAt: number
  decision: Promise<TunnelDecision>
  settled: Promise<void>
}
type DecideParams = { use: TunnelUse; signal: AbortSignal; settled(): void }

export const tunnelUseKey = ({ memberDID, protocol }: TunnelUse): string =>
  JSON.stringify([memberDID, protocol])

export function createTunnelAccess<Protocols extends DeviceProtocols>({
  context,
  definitions,
  group,
}: CreateTunnelAccessParams<Protocols>): TunnelAccess {
  const uses = createKeyedTunnelSlots(PROTOCOL_ACCEPT_CALLS)
  const refusals = new Map<string, number>()
  const running = new Set<Promise<unknown>>()
  const repeated = new Map<string, RepeatedCheck>()
  let round = 0
  let pass = new AbortController()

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

  const decide = async ({ use, signal, settled }: DecideParams): Promise<TunnelDecision> => {
    const started = round
    const limit = new AbortController()
    const timer = setTimeout(
      () =>
        limit.abort(
          DeviceErrors.create('TUNNEL_ACCEPT_TIMEOUT', {
            message: 'The access check took too long',
          }),
        ),
      ACCEPT_TIMEOUT_MS,
    )
    const callSignal = AbortSignal.any([signal, limit.signal])
    const answer = call(use, callSignal)
    const work = answer
      .catch(() => {})
      .then(() => {
        settled()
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
    if (!accepted && started === round) refuse(tunnelUseKey(use))
    return { round: started, result: accepted ? 'accepted' : 'refused' }
  }
  const ask = async (use: TunnelUse, signal: AbortSignal): Promise<TunnelDecision> => {
    if (definitions[use.protocol]?.accept == null) return { round, result: 'accepted' }
    const { accepts, memberAccepts } = context.slots
    const releaseUse = uses.tryTake(tunnelUseKey(use))
    const releaseMember = releaseUse == null ? null : memberAccepts.tryTake(use.memberDID)
    const releaseDevice = releaseMember == null ? null : accepts.tryTake()
    const settled = () => {
      releaseUse?.()
      releaseMember?.()
      releaseDevice?.()
    }
    if (releaseDevice == null) {
      settled()
      return { round, result: 'busy' }
    }
    return await decide({ use, signal, settled })
  }
  const waitSettled = async ({ settled, startedAt }: RepeatedCheck, signal: AbortSignal) => {
    const left = startedAt + ACCEPT_TIMEOUT_MS - context.runtime.monotonicNow()
    const waiting = new AbortController()
    try {
      const limit = sleep(Math.max(0, left), AbortSignal.any([signal, waiting.signal]))
      return await Promise.race([settled.then(() => true), limit.then(() => false)])
    } finally {
      waiting.abort()
    }
  }
  const askAgain = async (use: TunnelUse, signal: AbortSignal): Promise<TunnelDecision> => {
    signal.throwIfAborted()
    if (definitions[use.protocol]?.accept == null) return { round, result: 'accepted' }
    const key = tunnelUseKey(use)
    let current = repeated.get(key)
    while (current != null && current.round !== round) {
      if (!(await waitSettled(current, signal))) return { round, result: 'refused' }
      signal.throwIfAborted()
      current = repeated.get(key)
    }
    if (current == null) {
      const started = round
      const { promise: settled, resolve } = defer<void>()
      const startedAt = context.runtime.monotonicNow()
      const decision = decide({
        use,
        signal: pass.signal,
        settled: () => {
          repeated.delete(key)
          resolve()
        },
      }).catch((): TunnelDecision => ({ round: started, result: 'refused' }))
      current = { round: started, startedAt, decision, settled }
      repeated.set(key, current)
    }
    return await raceSignal(current.decision, signal)
  }

  return {
    round: () => round,
    startRound: () => {
      refusals.clear()
      pass.abort()
      pass = new AbortController()
      return ++round
    },
    isRefused: (use) => {
      const at = refusals.get(tunnelUseKey(use))
      return at != null && isRecent(at)
    },
    ask,
    askAgain,
    renew: async ({ use, decision, signal }) => {
      let latest = decision
      while (latest.round !== round) latest = await askAgain(use, signal)
      signal.throwIfAborted()
      return latest
    },
    end: () => pass.abort(),
    drained: async () => {
      while (running.size > 0) await Promise.all(running)
    },
  }
}
