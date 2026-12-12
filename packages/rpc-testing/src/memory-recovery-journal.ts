import type {
  ConformanceAbandonedPublication,
  ConformanceOwedEntriesIntent,
  ConformanceRecoveryJournal,
  ConformanceRecoveryRecord,
} from '@kumiai/rpc-conformance'

export type RecoveryJournalMethod =
  | 'get'
  | 'put'
  | 'markPublished'
  | 'markAbandoned'
  | 'clear'
  | 'abandoned'
  | 'forgetAbandonedBefore'
  | 'getIntent'
  | 'putIntent'
  | 'clearIntent'

export type RecoveryJournalCrashParams = {
  method: RecoveryJournalMethod
  applied: boolean
  occurrence?: number
}

export type MemoryRecoveryJournalOptions = {
  record?: ConformanceRecoveryRecord
  intent?: ConformanceOwedEntriesIntent
}

export type MemoryRecoveryJournal = ConformanceRecoveryJournal & {
  record(): ConformanceRecoveryRecord | null
  intent(): ConformanceOwedEntriesIntent | null
  trace(): Array<string>
  failNext(method: RecoveryJournalMethod): void
  crashAt(params: RecoveryJournalCrashParams): void
  crashed(): boolean
  revive(): void
}

function copyRecord(record: ConformanceRecoveryRecord | null): ConformanceRecoveryRecord | null {
  return record == null
    ? null
    : {
        publishID: record.publishID,
        position: record.position,
        abandoned: record.abandoned,
        identity: new Uint8Array(record.identity),
        content: new Uint8Array(record.content),
        fingerprint: record.fingerprint == null ? null : new Uint8Array(record.fingerprint),
      }
}

function copyIntent(
  intent: ConformanceOwedEntriesIntent | null,
): ConformanceOwedEntriesIntent | null {
  return intent == null ? null : new Uint8Array(intent)
}

export function createMemoryRecoveryJournal(
  options: MemoryRecoveryJournalOptions = {},
): MemoryRecoveryJournal {
  let record = copyRecord(options.record ?? null)
  let intent = copyIntent(options.intent ?? null)
  let abandoned: Array<ConformanceAbandonedPublication> = []
  const trace: Array<string> = []
  const failures = new Set<RecoveryJournalMethod>()
  let crash: RecoveryJournalCrashParams | null = null
  let crashed = false

  function call<T>(method: RecoveryJournalMethod, apply: () => T): T {
    const write = method !== 'get' && method !== 'getIntent' && method !== 'abandoned'
    if (crashed && write) throw new Error('Recovery journal crashed')
    if (failures.delete(method)) throw new Error('Recovery journal write refused')

    if (crash?.method === method) {
      const remaining = (crash.occurrence ?? 1) - 1
      if (remaining > 0) {
        crash = { ...crash, occurrence: remaining }
      } else {
        const applied = crash.applied
        crash = null
        if (applied) apply()
        crashed = true
        throw new Error('Recovery journal crashed')
      }
    }

    return apply()
  }

  return {
    async get() {
      return call('get', () => copyRecord(record))
    },
    async put(next) {
      call('put', () => {
        if (
          ('position' in next && next.position !== null) ||
          ('fingerprint' in next && next.fingerprint !== null) ||
          ('abandoned' in next && next.abandoned !== false)
        ) {
          throw new Error('Recovery journal put requires an unpublished record')
        }
        if (record?.publishID === next.publishID) {
          if (
            record.identity.length !== next.identity.length ||
            !record.identity.every((byte, index) => byte === next.identity[index]) ||
            record.content.length !== next.content.length ||
            !record.content.every((byte, index) => byte === next.content[index])
          )
            throw new Error('Recovery publication payload differs')
          return
        }
        if (record != null && !record.abandoned) throw new Error('Recovery journal record is open')
        record = copyRecord({ ...next, position: null, fingerprint: null, abandoned: false })
        trace.push(`put:${next.publishID}`)
      })
    },
    async markPublished(params) {
      call('markPublished', () => {
        if (record?.publishID !== params.publishID) return
        if (record.abandoned) throw new Error('Recovery publication is abandoned')
        if (record.fingerprint != null) return
        record = {
          ...record,
          position: params.position,
          fingerprint: new Uint8Array(params.fingerprint),
        }
        trace.push(`markPublished:${params.publishID}`)
      })
    },
    async markAbandoned(params) {
      call('markAbandoned', () => {
        if (record?.publishID !== params.publishID) return
        if (record.position != null && record.position !== params.position) {
          throw new Error('Recovery publication position differs')
        }
        if (record.abandoned) return
        const identity = { position: params.position, identity: new Uint8Array(record.identity) }
        if (
          !abandoned.some(
            (entry) =>
              entry.position === identity.position &&
              entry.identity.length === identity.identity.length &&
              entry.identity.every((byte, index) => byte === identity.identity[index]),
          )
        ) {
          abandoned.push(identity)
        }
        record = { ...record, position: params.position, abandoned: true }
        trace.push(`markAbandoned:${params.publishID}`)
      })
    },
    async clear(publishID) {
      call('clear', () => {
        if (record?.publishID !== publishID) return
        record = null
        trace.push(`clear:${publishID}`)
      })
    },
    async abandoned() {
      return call('abandoned', () =>
        abandoned.map((identity) => ({ ...identity, identity: new Uint8Array(identity.identity) })),
      )
    },
    async forgetAbandonedBefore({ position }) {
      call('forgetAbandonedBefore', () => {
        abandoned = abandoned.filter((identity) => identity.position >= position)
        trace.push(`forgetAbandonedBefore:${position}`)
      })
    },
    async getIntent() {
      return call('getIntent', () => copyIntent(intent))
    },
    async putIntent(next) {
      call('putIntent', () => {
        intent = copyIntent(next)
        trace.push('putIntent')
      })
    },
    async clearIntent() {
      call('clearIntent', () => {
        if (intent == null) return
        intent = null
        trace.push('clearIntent')
      })
    },
    record: () => copyRecord(record),
    intent: () => copyIntent(intent),
    trace: () => trace.slice(),
    failNext(method) {
      failures.add(method)
    },
    crashAt(params) {
      crash = { ...params }
    },
    crashed: () => crashed,
    revive() {
      crashed = false
    },
  }
}
