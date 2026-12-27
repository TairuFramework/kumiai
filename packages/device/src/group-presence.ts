import { canonicalStringify } from '@sozai/json'

import type { DeviceProtocols } from './device-types.js'
import type { ResolvedGroupServices } from './group-services.js'
import type { LocalPresence } from './presence-local.js'
import type { PresenceEnvelope } from './presence-protocol.js'
import type { PresenceProfile } from './records.js'

export async function createGroupPresenceProjection<Protocols extends DeviceProtocols>(params: {
  local: LocalPresence
  announced: PresenceEnvelope | null
  services: ResolvedGroupServices<Protocols>
}): Promise<Pick<LocalPresence, 'get'>> {
  const { local, announced, services } = params
  if (!services.filterPresence) {
    const current = local.get()
    if (
      current != null &&
      current.clock === announced?.clock &&
      canonicalStringify(current.profile) !== canonicalStringify(announced.profile)
    )
      await local.advanceClock()
    return local
  }
  const names = new Set([
    ...Object.keys(services.protocols),
    ...Object.entries(services.tunnels)
      .filter(([, definition]) => definition.serve != null)
      .map(([name]) => name),
  ])
  const project = (profile: PresenceProfile): PresenceProfile => ({
    ...profile,
    capabilities: profile.capabilities.filter(({ protocol }) => names.has(protocol)),
  })
  const current = local.get()
  if (
    current != null &&
    (announced == null ||
      current.clock !== announced.clock ||
      canonicalStringify(project(current.profile)) !== canonicalStringify(announced.profile))
  )
    await local.advanceClock()
  let cached: PresenceEnvelope | null = null
  return {
    get: () => {
      const current = local.get()
      if (current == null) {
        cached = null
        return null
      }
      const profile = project(current.profile)
      if (cached == null || canonicalStringify(cached.profile) !== canonicalStringify(profile))
        cached = { profile, clock: current.clock }
      return structuredClone(cached)
    },
  }
}
