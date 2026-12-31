import { normalizeDID } from '@kokuin/token'
import { createKeyedQueue } from '@sozai/async'

import type { DeviceEventMap } from './device-types.js'
import type { PresenceEnvelope } from './presence-protocol.js'
import type { PresenceAnnouncement, PresenceProfile } from './records.js'
import type { DeviceStorage } from './storage.js'

export type PresenceStoreResult = 'stored' | 'known' | 'refused'
export type PresenceRecords = {
  store(value: PresenceAnnouncement): Promise<PresenceStoreResult>
  list(groupID: string): Promise<Array<PresenceAnnouncement>>
  prune(groupID: string): Promise<void>
  markAnnounced(value: { groupID: string; profile: PresenceProfile; clock: string }): Promise<void>
  announced(groupID: string): Promise<PresenceEnvelope | null>
  announcedClock(groupID: string): Promise<string | null>
}
export function createPresenceRecords<TScope>({
  storage,
  did,
  members,
  emit,
  run,
}: {
  storage: DeviceStorage<TScope>
  did: string
  members(groupID: string): Promise<Array<string>>
  emit(event: DeviceEventMap['presenceChanged']): void
  run<T>(fn: () => Promise<T>): Promise<T>
}): PresenceRecords {
  const queues = createKeyedQueue<string>()
  const serial = <T>(groupID: string, fn: () => Promise<T>): Promise<T> =>
    queues.run(groupID, () => run(fn))
  const current = async (groupID: string): Promise<Set<string>> => {
    const deviceStore = await storage.device(storage.base)
    const record = await deviceStore.groups.get(groupID)
    return new Set(record?.status === 'active' ? (await members(groupID)).map(normalizeDID) : [])
  }
  const rows = async (groupID: string) =>
    (await storage.device(storage.base)).presence.listAnnouncements(groupID)
  const remove = async (row: PresenceAnnouncement) => {
    await storage.withTransaction(storage.base, async (tx) => {
      const deviceStore = await storage.device(tx)
      await deviceStore.presence.deleteAnnouncement(row)
    })
    if (row.memberDID !== did)
      emit({ groupID: row.groupID, memberDID: row.memberDID, profile: null })
  }
  return {
    store: (input) =>
      serial(input.groupID, async () => {
        const value = { ...input, memberDID: normalizeDID(input.memberDID) }
        if (value.memberDID === did || !(await current(value.groupID)).has(value.memberDID))
          return 'refused'
        const stored = await storage.withTransaction(storage.base, async (tx) => {
          return (await storage.device(tx)).presence.putAnnouncement(value)
        })
        if (!(await current(value.groupID)).has(value.memberDID)) {
          await remove(value)
          return 'refused'
        }
        if (stored)
          emit({ groupID: value.groupID, memberDID: value.memberDID, profile: value.profile })
        return stored ? 'stored' : 'known'
      }),
    list: async (groupID) => {
      const saved = await rows(groupID)
      const active = await current(groupID)
      return saved.filter((row) => row.memberDID !== did && active.has(row.memberDID))
    },
    prune: (groupID) =>
      serial(groupID, async () => {
        const active = await current(groupID)
        for (const row of await rows(groupID)) if (!active.has(row.memberDID)) await remove(row)
      }),
    markAnnounced: (value) =>
      serial(value.groupID, async () => {
        const deviceStore = await storage.device(storage.base)
        const before = await deviceStore.groups.get(value.groupID)
        if (!(await current(value.groupID)).has(did)) return
        await storage.withTransaction(storage.base, async (tx) => {
          const deviceStore = await storage.device(tx)
          await deviceStore.presence.putAnnouncement({ ...value, memberDID: did })
        })
        const after = await deviceStore.groups.get(value.groupID)
        if (before?.membership !== after?.membership || !(await current(value.groupID)).has(did))
          await remove({ ...value, memberDID: did })
      }),
    announced: async (groupID) => {
      const own = (await rows(groupID)).find((row) => row.memberDID === did)
      return own == null ? null : { profile: own.profile, clock: own.clock }
    },
    announcedClock: async (groupID) =>
      (await rows(groupID)).find((row) => row.memberDID === did)?.clock ?? null,
  }
}
