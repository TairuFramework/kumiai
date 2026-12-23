import { normalizeDID } from '@kokuin/token'
import type { ProtocolSurface } from '@kumiai/rpc'
import type { Logger } from '@sozai/log'

import type { GroupPresence, MemberPresence } from './device-types.js'
import { awaitSourceWork } from './hub-source.js'
import { acceptsPresenceClock } from './presence-clock.js'
import { parsePresence, type presenceProtocol, presenceProtocols } from './presence-protocol.js'
import type { PresenceRecords } from './presence-records.js'

export function createGroupPresence(params: {
  groupID: string
  did: string
  local(): boolean
  members(): Promise<Array<string>>
  records: PresenceRecords
  signal(): AbortSignal
  run<T>(fn: (surface: ProtocolSurface<typeof presenceProtocol>) => Promise<T>): Promise<T>
  now(): number
  logger?: Logger
}): GroupPresence {
  return {
    list: async () =>
      (await params.records.list(params.groupID)).map(({ memberDID, profile }) => ({
        memberDID,
        profile,
      })),
    query: async (input = {}) => {
      const timeoutMs = input.timeoutMs ?? 5000
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > 30_000)
        throw new Error('Invalid presence timeout')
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
          (await awaitSourceWork({ work: params.members(), signal }))
            .map(normalizeDID)
            .filter((did) => did !== normalizeDID(params.did)),
        )
        if (members.size === 0 || protocols?.length === 0) return []
        await awaitSourceWork({
          signal,
          work: params.run(async (surface) => {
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
        })
      } catch (error) {
        if (!signal.aborted) throw error
      } finally {
        clearTimeout(timer)
        controller.abort()
      }
      if (replies.size === 0) return []
      const storing = AbortSignal.any([AbortSignal.timeout(1000), params.signal()])
      await awaitSourceWork({ work: Promise.all(writes), signal: storing }).catch(() => {})
      const current = await awaitSourceWork({ work: params.members(), signal: storing }).catch(
        (error: unknown) => {
          if (!storing.aborted) throw error
          return []
        },
      )
      const active = new Set(current.map(normalizeDID))
      return [...replies.values()].filter((reply) => active.has(reply.memberDID))
    },
  }
}
