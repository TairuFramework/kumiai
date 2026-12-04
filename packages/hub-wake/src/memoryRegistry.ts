import type { WakeRegistration, WakeRegistry } from '@kumiai/hub-protocol'

export function createMemoryWakeRegistry(): WakeRegistry {
  const registrations = new Map<string, WakeRegistration>()

  return {
    async put(registration: WakeRegistration): Promise<void> {
      registrations.set(registration.did, { ...registration })
    },
    async get(did: string): Promise<WakeRegistration | null> {
      const stored = registrations.get(did)
      if (stored == null) return null
      if (stored.expiresAt != null && stored.expiresAt <= Math.floor(Date.now() / 1000)) {
        registrations.delete(did)
        return null
      }
      return { ...stored }
    },
    async delete(did: string): Promise<void> {
      registrations.delete(did)
    },
  }
}
