import { isDeepStrictEqual } from 'node:util'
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
        ...record,
        commit: record.commit.slice(),
        request: record.request.slice(),
      }
}

function copyIntent(
  intent: ConformanceOwedEntriesIntent | null,
): ConformanceOwedEntriesIntent | null {
  return intent == null
    ? null
    : {
        owed: intent.owed.slice(),
        ...(intent.inFlight != null ? { inFlight: intent.inFlight.slice() } : {}),
        awaitingBootstrap:
          intent.awaitingBootstrap == null
            ? null
            : {
                ...intent.awaitingBootstrap,
                entries: intent.awaitingBootstrap.entries.slice(),
              },
      }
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
          next.position !== undefined ||
          next.fingerprint !== undefined ||
          next.abandoned !== undefined
        ) {
          throw new Error('Recovery journal put requires an unpublished record')
        }
        if (record?.publishID === next.publishID) {
          const {
            position: _position,
            fingerprint: _fingerprint,
            abandoned: _abandoned,
            ...payload
          } = record
          if (!isDeepStrictEqual(payload, next))
            throw new Error('Recovery publication payload differs')
          return
        }
        if (record != null && !record.abandoned) throw new Error('Recovery journal record is open')
        record = copyRecord(next)
        trace.push(`put:${next.publishID}`)
      })
    },
    async markPublished(params) {
      call('markPublished', () => {
        if (record?.publishID !== params.publishID) return
        if (record.abandoned) throw new Error('Recovery publication is abandoned')
        if (record.fingerprint != null) return
        record = { ...record, position: params.position, fingerprint: params.fingerprint }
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
        const identity = { position: params.position, commitDigest: record.commitDigest }
        if (
          !abandoned.some(
            (entry) =>
              entry.position === identity.position && entry.commitDigest === identity.commitDigest,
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
      return call('abandoned', () => abandoned.map((identity) => ({ ...identity })))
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
