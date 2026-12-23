import type {
  ConformanceDeviceStore,
  ConformanceGroupRecord,
  ConformanceJoinRecord,
  ConformancePresenceAnnouncement,
  ConformancePresenceProfile,
} from '@kumiai/device-conformance'

import type { MemoryWrite } from './world.js'

export type RecordData = {
  owner: string | null
  groups: Map<string, ConformanceGroupRecord>
  joins: Map<string, { requestID: string; record: ConformanceJoinRecord }>
  local: { profile: ConformancePresenceProfile | null; clock: string | null }
  announcements: Map<string, ConformancePresenceAnnouncement>
  addresses: Map<string, string>
  hubs: Map<string, string>
}

export const createRecordData = (): RecordData => ({
  owner: null,
  groups: new Map(),
  joins: new Map(),
  local: { profile: null, clock: null },
  announcements: new Map(),
  addresses: new Map(),
  hubs: new Map(),
})

export function recordPorts(data: () => RecordData, write: MemoryWrite): ConformanceDeviceStore {
  return {
    claimOwner: async (did) => {
      return write((touch) => {
        touch('owner')
        const d = data()
        d.owner ??= did
        return d.owner
      })
    },
    groups: {
      get: async (id) => structuredClone(data().groups.get(id) ?? null),
      list: async () => structuredClone([...data().groups.values()]),
      insert: async (record) => {
        return write((touch) => {
          touch(`record:${record.groupID}`)
          const d = data()
          if (d.groups.has(record.groupID)) return false
          d.groups.set(record.groupID, structuredClone(record))
          return true
        })
      },
      replace: async (record) => {
        return write((touch) => {
          touch(`record:${record.groupID}`)
          const d = data()
          if (d.groups.get(record.groupID)?.revision !== record.revision) return false
          d.groups.set(
            record.groupID,
            structuredClone({ ...record, revision: record.revision + 1 }),
          )
          return true
        })
      },
    },
    joins: {
      put: async (join) => {
        return write((touch) => {
          touch(`join:${join.requestDigest}`)
          touch(`request:${join.requestID}`)
          const d = data()
          if (
            d.joins.has(join.requestDigest) ||
            [...d.joins.values()].some((r) => r.requestID === join.requestID)
          )
            return false
          d.joins.set(join.requestDigest, {
            requestID: join.requestID,
            record: { status: 'pending', join: structuredClone(join) },
          })
          return true
        })
      },
      find: async (digest) => structuredClone(data().joins.get(digest)?.record ?? null),
      consume: async (p) => {
        return write((touch) => {
          touch(`join:${p.requestDigest}`)
          const row = data().joins.get(p.requestDigest)
          if (row?.record.status !== 'pending' || row.record.join.expiresAt <= p.now) return false
          row.record = { status: 'consumed', inviteDigest: p.inviteDigest, groupID: p.groupID }
          return true
        })
      },
      cancel: async (id) => {
        return write((touch) => {
          for (const [digest, row] of data().joins) {
            if (row.requestID === id && row.record.status === 'pending') {
              touch(`join:${digest}`)
              if (data().joins.get(digest)?.record.status !== 'pending') continue
              data().joins.delete(digest)
              return true
            }
          }
          return false
        })
      },
      expire: async (now) => {
        return write((touch) => {
          let count = 0
          for (const [digest, row] of data().joins) {
            if (row.record.status === 'pending' && row.record.join.expiresAt <= now) {
              touch(`join:${digest}`)
              if (data().joins.get(digest)?.record.status !== 'pending') continue
              data().joins.delete(digest)
              count++
            }
          }
          return count
        })
      },
    },
    presence: {
      getLocal: async () => structuredClone(data().local),
      putLocal: async (p) => {
        return write((touch) => {
          touch('local')
          data().local = structuredClone(p)
        })
      },
      putAnnouncement: async (p) => {
        return write((touch) => {
          touch(`announcement:${JSON.stringify([p.groupID, p.memberDID])}`)
          const key = JSON.stringify([p.groupID, p.memberDID])
          const held = data().announcements.get(key)
          if (held != null && held.clock >= p.clock) return false
          data().announcements.set(key, structuredClone(p))
          return true
        })
      },
      listAnnouncements: async (id) =>
        structuredClone([...data().announcements.values()].filter((p) => p.groupID === id)),
      deleteAnnouncement: async (p) => {
        return write((touch) => {
          touch(`announcement:${JSON.stringify([p.groupID, p.memberDID])}`)
          data().announcements.delete(JSON.stringify([p.groupID, p.memberDID]))
        })
      },
    },
    hubs: {
      getAddress: async (url) => data().addresses.get(url) ?? null,
      setAddress: async ({ hubURL, address }) => {
        await write((touch) => {
          touch(`address:${hubURL}`)
          data().addresses.set(hubURL, address)
        })
      },
      getServerDID: async (url) => data().hubs.get(url) ?? null,
      setServerDID: async (p) => {
        return write((touch) => {
          touch(`hub:${p.hubURL}`)
          if ((data().hubs.get(p.hubURL) ?? null) !== p.expected) return false
          data().hubs.set(p.hubURL, p.serverDID)
          return true
        })
      },
    },
  }
}
