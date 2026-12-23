import type { Logger } from '@sozai/log'

import type { PresenceEnvelope } from './presence-protocol.js'

export type DevicePresence = {
  trigger(): void
  settled(): void
  connected(): void
  dispose(): void
}
export type PresenceMembership = { acceptedAt: number; owed?: boolean }
export function createDevicePresence(params: {
  local(): PresenceEnvelope | null
  announcedClock(): Promise<string | null>
  eligible(): boolean
  outboxSize(): Promise<number>
  send(value: PresenceEnvelope): Promise<void>
  markAnnounced(value: PresenceEnvelope): Promise<void>
  membership: PresenceMembership
  now(): number
  logger?: Logger
}): DevicePresence {
  let stopped = false
  let revision = 0
  let sending = false
  let timer: ReturnType<typeof setTimeout> | undefined
  const available = () => !stopped && params.eligible()
  const schedule = () => {
    if (stopped || sending || timer != null) return
    timer = setTimeout(() => {
      timer = undefined
      void announce().catch((error) =>
        params.logger?.warn('Presence announcement failed', { error }),
      )
    }, 50)
  }
  const announce = async () => {
    if (!available()) return
    sending = true
    const startedRevision = revision
    try {
      const value = params.local()
      if (value == null) return
      const clock = await params.announcedClock()
      if (!available() || (clock === value.clock && params.membership.owed !== true)) return
      if ((await params.outboxSize()) >= 64 || !available()) return
      if (params.local()?.clock !== value.clock) return
      await params.send(value)
      if (stopped) return
      params.membership.acceptedAt = params.now()
      await params.markAnnounced(value)
      if (stopped) return
      params.membership.owed = revision !== startedRevision || params.local()?.clock !== value.clock
    } finally {
      sending = false
      if (!stopped && revision !== startedRevision) schedule()
    }
  }
  const control: DevicePresence = {
    trigger: () => {
      params.membership.owed = true
      revision++
      schedule()
    },
    settled: schedule,
    connected: () => {
      if (params.now() - params.membership.acceptedAt > 3_600_000) control.trigger()
      else schedule()
    },
    dispose: () => {
      stopped = true
      clearTimeout(timer)
    },
  }
  return control
}
