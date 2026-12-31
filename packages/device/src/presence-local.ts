import { HLC } from '@sozai/hlc'
import type { Logger } from '@sozai/log'

import { nextPresenceClock } from './presence-clock.js'
import { assertPresenceProfile, type PresenceEnvelope } from './presence-protocol.js'
import type { PresenceProfile } from './records.js'
import type { DeviceStorage } from './storage.js'

export type LocalPresence = {
  get(): PresenceEnvelope | null
  advanceClock(): Promise<void>
  set(profile: PresenceProfile | null): Promise<void>
}
export function createLocalPresence<TScope>(params: {
  storage: DeviceStorage<TScope>
  did: string
  changed(): void
  now(): number
  logger?: Logger
}): LocalPresence {
  let local: PresenceEnvelope | null = null
  let queue: Promise<unknown> = Promise.resolve()
  return {
    get: () => (local == null ? null : structuredClone(local)),
    advanceClock: () => {
      const next = queue
        .catch(() => {})
        .then(async () => {
          const deviceStore = await params.storage.device(params.storage.base)
          const stored = await deviceStore.presence.getLocal()
          const clock = nextPresenceClock({
            did: params.did,
            stored: stored.clock,
            now: params.now(),
          })
          await params.storage.withTransaction(params.storage.base, async (tx) => {
            const deviceStore = await params.storage.device(tx)
            await deviceStore.presence.putLocal({
              profile: stored.profile,
              clock,
            })
          })
          local = stored.profile == null ? null : { profile: stored.profile, clock }
        })
      queue = next
      return next
    },
    set: (input) => {
      const profile = input == null ? null : assertPresenceProfile(input)
      const next = queue
        .catch(() => {})
        .then(async () => {
          const deviceStore = await params.storage.device(params.storage.base)
          const stored = await deviceStore.presence.getLocal()
          if (profile == null && stored.profile == null) {
            local = null
            return
          }
          const changed = JSON.stringify(stored.profile) !== JSON.stringify(profile)
          let clock = stored.clock
          if (clock == null || changed) {
            clock = nextPresenceClock({ did: params.did, stored: clock, now: params.now() })
            const savedClock = clock
            await params.storage.withTransaction(params.storage.base, async (tx) => {
              const deviceStore = await params.storage.device(tx)
              await deviceStore.presence.putLocal({
                profile,
                clock: savedClock,
              })
            })
            const parsed = HLC.tryParse(clock)
            if (parsed != null && parsed.wallTime > params.now() + 300_000)
              params.logger?.warn('Presence clock is ahead of local time')
          }
          local = profile == null ? null : { profile, clock }
          if (changed) params.changed()
        })
      queue = next
      return next
    },
  }
}
