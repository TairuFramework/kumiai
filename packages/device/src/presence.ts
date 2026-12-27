import type { Logger } from '@sozai/log'

import type { PresenceEnvelope } from './presence-protocol.js'

const RETRY_MS = 60_000
const ACTIVATION_RETRY_MS = 250

export type DevicePresence = {
  trigger(): void
  settled(): void
  connected(): void
  dispose(): void
}
export type PresenceMembership = { acceptedAt: number; owed?: boolean }
export function createDevicePresence(params: {
  prepare(): Promise<void>
  local(): PresenceEnvelope | null
  announcedClock(): Promise<string | null>
  eligible(): boolean
  activating(): boolean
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
  let retrying = false
  let failed = false
  let activationDelay = ACTIVATION_RETRY_MS
  const available = () => !stopped && params.eligible()
  const schedule = (delay = 50) => {
    if (stopped || sending || (timer != null && (!retrying || delay > 50))) return
    clearTimeout(timer)
    retrying = delay > 50
    timer = setTimeout(() => {
      timer = undefined
      void announce().catch((error) => {
        if (stopped) return
        failed = true
        params.logger?.warn('Presence announcement failed', { error })
        schedule(RETRY_MS)
      })
    }, delay)
  }
  const awaitActivation = () => {
    if (available()) schedule()
    else if (!stopped && params.activating()) {
      schedule(activationDelay)
      activationDelay = Math.min(activationDelay * 2, RETRY_MS)
    }
  }
  const announce = async () => {
    failed = false
    if (stopped || !(params.eligible() || params.activating())) return
    let full = false
    let blocked = false
    sending = true
    const startedRevision = revision
    try {
      await params.prepare()
      const value = params.local()
      if (value == null) return
      const clock = await params.announcedClock()
      if (clock === value.clock && params.membership.owed !== true) return
      blocked = !available()
      if (blocked) return
      activationDelay = ACTIVATION_RETRY_MS
      full = (await params.outboxSize()) >= 64
      blocked = !full && !available()
      if (full || blocked) return
      if (params.local()?.clock !== value.clock) return
      await params.send(value)
      if (stopped) return
      params.membership.acceptedAt = params.now()
      if (revision === startedRevision) await params.markAnnounced(value)
      if (stopped) return
      params.membership.owed = revision !== startedRevision || params.local()?.clock !== value.clock
    } finally {
      sending = false
      if (revision !== startedRevision) schedule()
      else if (full) schedule(RETRY_MS)
      else if (blocked) awaitActivation()
    }
  }
  const control: DevicePresence = {
    trigger: () => {
      params.membership.owed = true
      revision++
      schedule()
    },
    settled: () => {
      if (!failed) schedule()
    },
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
