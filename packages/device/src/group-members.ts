import { normalizeDID } from '@kokuin/token'
import type { ProtocolSurface } from '@kumiai/rpc'
import { raceSignal, sleep } from '@sozai/async'
import type { Logger } from '@sozai/log'

import type { GroupPresence, MemberPresence } from './device-types.js'
import { DeviceErrors } from './error-registry.js'
import { acceptsPresenceClock } from './presence-clock.js'
import { parsePresence, type presenceProtocol, presenceProtocols } from './presence-protocol.js'
import type { PresenceRecords } from './presence-records.js'

const ACTIVATION_CHECK_MS = 50
const ACTIVATION_WAIT_MS = 1000

export function createGroupPresence(params: {
  groupID: string
  did: string
  local(): boolean
  members(): Promise<Array<string>>
  records: PresenceRecords
  signal(): AbortSignal
  activating(): boolean
  run<T>(fn: (surface: ProtocolSurface<typeof presenceProtocol>) => Promise<T>): Promise<T>
  now(): number
  logger?: Logger
}): GroupPresence {
  const passActivationGap = async (signal: AbortSignal) => {
    for (
      let waited = 0;
      waited < ACTIVATION_WAIT_MS && params.activating();
      waited += ACTIVATION_CHECK_MS
    )
      await sleep(ACTIVATION_CHECK_MS, signal)
  }
  return {
    list: async () =>
      (await params.records.list(params.groupID)).map(({ memberDID, profile }) => ({
        memberDID,
        profile,
      })),
    query: async (input = {}) => {
      const timeoutMs = input.timeoutMs ?? 5000
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 30_000)
        throw DeviceErrors.create('PRESENCE_INVALID', { message: 'Invalid presence timeout' })
      const protocols = presenceProtocols(input.protocols ?? null)
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), timeoutMs)
      const signal = AbortSignal.any([
        controller.signal,
        params.signal(),
        ...(input.signal == null ? [] : [input.signal]),
      ])
      const replies = new Map<string, MemberPresence>()
      const writes: Array<Promise<void>> = []
      try {
        if (params.local() || signal.aborted) return []
        const members = new Set(
          (await raceSignal(params.members(), signal))
            .map(normalizeDID)
            .filter((did) => did !== normalizeDID(params.did)),
        )
        if (members.size === 0 || protocols?.length === 0) return []
        await raceSignal(
          params.run(async (surface) => {
            await passActivationGap(signal)
            if (signal.aborted) return
            await surface.gather('presence/query', {
              param: { protocols },
              signal,
              timeoutMs,
              onReply: (reply) => {
                if (signal.aborted) return
                const memberDID = normalizeDID(reply.senderDID)
                const value = parsePresence(reply.value)
                if (
                  !members.has(memberDID) ||
                  replies.has(memberDID) ||
                  value == null ||
                  !acceptsPresenceClock({ clock: value.clock, memberDID, now: params.now() }) ||
                  (protocols != null &&
                    !value.profile.capabilities.some((capability) =>
                      protocols.includes(capability.protocol),
                    ))
                )
                  return
                replies.set(memberDID, { memberDID, profile: value.profile })
                writes.push(
                  params.records
                    .store({ ...value, memberDID, groupID: params.groupID })
                    .then((outcome) => {
                      if (outcome === 'refused') replies.delete(memberDID)
                    })
                    .catch((error) => {
                      params.logger?.warn('Presence reply storage failed', { error })
                    }),
                )
                if ([...members].every((did) => replies.has(did))) controller.abort()
              },
            })
          }),
          signal,
        )
      } catch (error) {
        if (!signal.aborted) throw error
      } finally {
        clearTimeout(timer)
        controller.abort()
      }
      if (replies.size === 0) return []
      const storing = AbortSignal.any([AbortSignal.timeout(1000), params.signal()])
      await raceSignal(Promise.all(writes), storing).catch(() => {})
      const current = await raceSignal(params.members(), storing).catch((error: unknown) => {
        if (!storing.aborted) throw error
        return []
      })
      const active = new Set(current.map(normalizeDID))
      return [...replies.values()].filter((reply) => active.has(reply.memberDID))
    },
  }
}
