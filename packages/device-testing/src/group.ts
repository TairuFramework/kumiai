import { isDeepStrictEqual } from 'node:util'
import type {
  ConformanceAbandonedPublication,
  ConformanceAdoptionRecord,
  ConformanceAnchorSlot,
  ConformanceAppOutboxEntry,
  ConformanceCommitCursor,
  ConformanceDeviceGroupStore,
  ConformanceJournalEntry,
  ConformanceRecoveryRecord,
} from '@kumiai/device-conformance'

import type { MemoryWrite } from './world.js'

export type GroupData = {
  journal: ConformanceJournalEntry | null
  refused: Array<ConformanceJournalEntry>
  recovery: ConformanceRecoveryRecord | null
  abandoned: Array<ConformanceAbandonedPublication>
  intent: Uint8Array | null
  anchor: ConformanceAnchorSlot | null
  cursors: Map<string, string>
  outbox: Map<number, ConformanceAppOutboxEntry>
  cursor: ConformanceCommitCursor | null
  registration: Uint8Array | null
  obligations: Map<string, ConformanceAdoptionRecord>
  detached: Map<string, { source: string; position: string; segment: number }>
}

export const createGroupData = (): GroupData => ({
  journal: null,
  refused: [],
  recovery: null,
  abandoned: [],
  intent: null,
  anchor: null,
  cursors: new Map(),
  outbox: new Map(),
  cursor: null,
  registration: null,
  obligations: new Map(),
  detached: new Map(),
})
const equal = (a: unknown, b: unknown): boolean =>
  a instanceof Uint8Array && b instanceof Uint8Array
    ? a.length === b.length && a.every((v, i) => v === b[i])
    : isDeepStrictEqual(a, b)

export function groupPorts(
  data: () => GroupData,
  write: MemoryWrite,
): Omit<ConformanceDeviceGroupStore, 'pendingFrames' | 'localLog'> {
  const key = (p: {
    source: string
    topicID: string
    authority?: { audience: string; chainID: string; nodeID: string }
  }) =>
    JSON.stringify([
      p.source,
      p.topicID,
      p.authority?.audience,
      p.authority?.chainID,
      p.authority?.nodeID,
    ])
  return {
    commitJournal: {
      get: async () => structuredClone(data().journal),
      put: async (entry) => {
        return write((touch) => {
          touch('journal')
          data().journal = structuredClone(entry)
        })
      },
      markAccepted: async (p) => {
        return write((touch) => {
          touch('journal')
          const r = data().journal
          if (r?.publishID === p.publishID) r.acceptedAs = p.sequenceID
        })
      },
      clear: async (p) => {
        return write((touch) => {
          touch('journal')
          const r = data().journal
          if (r?.publishID !== p.publishID) return
          if (p.outcome === 'refused') {
            touch('refused')
            data().refused.push({ ...r, refused: true })
          }
          data().journal = null
        })
      },
      listRefused: async () => structuredClone(data().refused),
      acceptRefused: async (p) => {
        return write((touch) => {
          touch('journal')
          touch('refused')
          const r = data().refused.find((entry) => entry.publishID === p.publishID)
          if (r == null) throw new Error('Refused commit missing')
          if (data().journal != null) throw new Error('Commit journal occupied')
          data().journal = { ...r, acceptedAs: p.sequenceID }
          data().refused = data().refused.filter((entry) => entry !== r)
        })
      },
      forgetRefused: async () => {
        return write((touch) => {
          touch('refused')
          data().refused = []
        })
      },
    },
    recoveryJournal: {
      get: async () => structuredClone(data().recovery),
      put: async (p) => {
        return write((touch) => {
          touch('recovery')
          const r = data().recovery
          if (
            ('position' in p && p.position !== null) ||
            ('fingerprint' in p && p.fingerprint !== null) ||
            ('abandoned' in p && p.abandoned !== false)
          )
            throw new Error('Unpublished record required')
          if (r?.publishID === p.publishID) {
            if (!equal(r.identity, p.identity) || !equal(r.content, p.content))
              throw new Error('Payload differs')
            return
          }
          if (r != null && !r.abandoned) throw new Error('Recovery open')
          data().recovery = structuredClone({
            ...p,
            position: null,
            fingerprint: null,
            abandoned: false,
          })
        })
      },
      markPublished: async (p) => {
        return write((touch) => {
          touch('recovery')
          const r = data().recovery
          if (r?.publishID !== p.publishID) return
          if (r.abandoned) throw new Error('Abandoned')
          if (r.fingerprint != null) return
          r.position = p.position
          r.fingerprint = new Uint8Array(p.fingerprint)
        })
      },
      markAbandoned: async (p) => {
        return write((touch) => {
          touch('recovery')
          touch('abandoned')
          const r = data().recovery
          if (r?.publishID !== p.publishID) return
          if (r.position != null && r.position !== p.position) throw new Error('Position differs')
          if (r.abandoned) return
          r.position = p.position
          r.abandoned = true
          if (
            !data().abandoned.some(
              (v) => v.position === p.position && equal(v.identity, r.identity),
            )
          )
            data().abandoned.push({ position: p.position, identity: new Uint8Array(r.identity) })
        })
      },
      clear: async (id) => {
        return write((touch) => {
          touch('recovery')
          if (data().recovery?.publishID === id) data().recovery = null
        })
      },
      abandoned: async () => structuredClone(data().abandoned),
      forgetAbandonedBefore: async (p) => {
        return write((touch) => {
          touch('abandoned')
          data().abandoned = data().abandoned.filter((v) => v.position >= p.position)
        })
      },
      getIntent: async () => structuredClone(data().intent),
      putIntent: async (p) => {
        return write((touch) => {
          touch('intent')
          data().intent = new Uint8Array(p)
        })
      },
      clearIntent: async () => {
        return write((touch) => {
          touch('intent')
          data().intent = null
        })
      },
    },
    anchor: {
      load: async () => structuredClone(data().anchor),
      save: async (p) => {
        return write((touch) => {
          touch('anchor')
          data().anchor = structuredClone(p)
        })
      },
    },
    appCursor: {
      load: async (p) => data().cursors.get(key(p)) ?? null,
      save: async (p) => {
        return write((touch) => {
          touch(`cursors/${JSON.stringify(key(p))}`)
          const old = data().cursors.get(key(p))
          if (old != null && old > p.position) throw new Error('Cursor moved back')
          data().cursors.set(key(p), p.position)
        })
      },
    },
    appOutbox: {
      getCommitCursor: async () => structuredClone(data().cursor),
      putCommitCursor: async (p) => {
        return write((touch) => {
          touch('cursor')
          data().cursor = structuredClone(p)
        })
      },
      list: async () => structuredClone([...data().outbox.values()].sort((a, b) => a.seq - b.seq)),
      put: async (p) => {
        return write((touch) => {
          touch(`outbox/${p.seq}`)
          data().outbox.set(p.seq, structuredClone(p))
        })
      },
      remove: async (seq) => {
        return write((touch) => {
          touch(`outbox/${seq}`)
          data().outbox.delete(seq)
        })
      },
      clear: async () => {
        return write((touch) => {
          touch('outbox/*')
          data().outbox.clear()
        })
      },
    },
    registration: {
      get: async () => structuredClone(data().registration),
      put: async (p) => {
        return write((touch) => {
          touch('registration')
          if (data().registration != null && !equal(data().registration, p))
            throw new Error('Conflicting registration')
          data().registration = new Uint8Array(p)
        })
      },
      clear: async () => {
        return write((touch) => {
          touch('registration')
          data().registration = null
        })
      },
    },
    adoptionObligations: {
      list: async () => structuredClone([...data().obligations.values()]),
      put: async (p) => {
        return write((touch) => {
          touch(`obligations/${JSON.stringify(p.publishID)}`)
          const old = data().obligations.get(p.publishID)
          if (old != null && !equal(old, p)) throw new Error('Conflicting obligation')
          data().obligations.set(p.publishID, structuredClone(p))
        })
      },
      clear: async (id) => {
        return write((touch) => {
          touch(`obligations/${JSON.stringify(id)}`)
          data().obligations.delete(id)
        })
      },
    },
  }
}
