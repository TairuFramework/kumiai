import type { ConformanceAppOutbox, ConformanceAppOutboxEntry } from './app-outbox.js'
import type {
  ConformanceAppSettlementObligation,
  ConformanceAppStatusEvent,
  ConformanceEpochIdentity,
  ConformanceGroupKey,
} from './persistence-fixture.js'

export type MemoryAppOutbox = ConformanceAppOutbox & { failNextPut(): void }

export function createMemoryAppOutbox(params: {
  key: ConformanceGroupKey
  snapshot(): { identity: ConformanceEpochIdentity; stateVersion: number; terminal: boolean } | null
}): MemoryAppOutbox {
  let refusePut = false
  let tail = Promise.resolve()
  const rows = new Map<number, ConformanceAppOutboxEntry>()
  const obligations = new Map<number, ConformanceAppSettlementObligation>()
  const events = new Map<string, ConformanceAppStatusEvent>()
  const copy = <T>(value: T): T => {
    if (value instanceof Uint8Array) return Uint8Array.from(value) as T
    if (Array.isArray(value)) return value.map(copy) as T
    if (value !== null && typeof value === 'object')
      return Object.fromEntries(
        Object.entries(value).map(([key, child]) => [key, copy(child)]),
      ) as T
    return value
  }
  const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)
  const serial = <T>(fn: () => T | Promise<T>): Promise<T> => {
    const result = tail.then(fn)
    tail = result.then(
      () => {},
      () => {},
    )
    return result
  }
  const event = (value: ConformanceAppStatusEvent) => events.set(value.id, copy(value))
  const remove = (
    seq: number,
    occurrence?: Parameters<ConformanceAppOutbox['remove']>[1],
    clearing = false,
  ) => {
    const entry = rows.get(seq)
    if (entry === undefined) return
    const obligation = obligations.get(seq)
    if (!clearing && obligation !== undefined && params.snapshot()?.terminal !== false)
      throw new Error('Terminal settlement requires drained clearing')
    const attempt = entry.lastAttempt
    if (occurrence !== undefined) {
      if (
        attempt === null ||
        occurrence.incarnation !== attempt.incarnation ||
        occurrence.topicID !== attempt.topicID ||
        occurrence.segment !== attempt.segment ||
        (obligation !== undefined &&
          (occurrence.position !== obligation.sequenceID ||
            attempt.publishID !== obligation.attemptID))
      )
        throw new Error('Publication occurrence mismatch')
      event({ ...params.key, id: crypto.randomUUID(), entry, kind: 'published', occurrence })
    } else {
      if (obligation !== undefined)
        throw new Error('Certified entry requires its original occurrence')
      event({ ...params.key, id: crypto.randomUUID(), entry, kind: 'failed', reason: 'removed' })
    }
    rows.delete(seq)
    obligations.delete(seq)
  }
  return {
    put(entry) {
      const owned = copy(entry)
      return serial(() => {
        if (refusePut) {
          refusePut = false
          throw new Error('Outbox write refused')
        }
        if (
          !Number.isSafeInteger(owned.seq) ||
          owned.seq < 0 ||
          (owned.lastAttempt !== null && owned.lastAttempt.incarnation !== params.key.incarnation)
        )
          throw new Error('Invalid outbox sequence or incarnation')
        const previous = rows.get(owned.seq)
        if (previous !== undefined) {
          if (
            !same(
              [previous.protocol, previous.prc, previous.data],
              [owned.protocol, owned.prc, owned.data],
            )
          )
            throw new Error('App plaintext is immutable')
          if (obligations.has(owned.seq) && !same(previous, owned))
            throw new Error('Obligated app entry is immutable')
        } else {
          if (owned.status !== 'accepted') throw new Error('New app entry must be accepted')
          event({ ...params.key, id: crypto.randomUUID(), kind: 'accepted', entry: owned })
        }
        rows.set(owned.seq, owned)
      })
    },
    list: () => serial(() => [...rows.values()].sort((a, b) => a.seq - b.seq).map(copy)),
    recordSettlement(seq, obligation, expected) {
      const owned = copy({ obligation, expected })
      return serial(() => {
        const previous = obligations.get(seq)
        if (previous !== undefined) {
          if (!same(previous, owned.obligation)) throw new Error('Settlement is immutable')
          return { recorded: true as const }
        }
        const snapshot = params.snapshot()
        if (
          snapshot === null ||
          !same(snapshot.identity, owned.expected.identity) ||
          !same(params.key, {
            groupID: snapshot.identity.groupID,
            incarnation: snapshot.identity.incarnation,
          })
        )
          return { recorded: false as const, reason: 'identity-changed' as const }
        if (snapshot.stateVersion !== owned.expected.stateVersion)
          return { recorded: false as const, reason: 'state-version-changed' as const }
        const entry = rows.get(seq)
        if (entry === undefined)
          return { recorded: false as const, reason: 'entry-missing' as const }
        const attempt = entry.lastAttempt
        if (
          attempt === null ||
          attempt.publishID !== owned.expected.attemptID ||
          owned.obligation.attemptID !== attempt.publishID ||
          owned.obligation.topicID !== attempt.topicID ||
          attempt.incarnation !== snapshot.identity.incarnation ||
          attempt.epoch !== snapshot.identity.epoch
        )
          return { recorded: false as const, reason: 'attempt-changed' as const }
        obligations.set(seq, owned.obligation)
        return { recorded: true as const }
      })
    },
    loadSettlement: (seq) => serial(() => copy(obligations.get(seq) ?? null)),
    remove: (seq, outcome) => {
      const owned = copy(outcome)
      return serial(() => remove(seq, owned))
    },
    clear: () =>
      serial(() => {
        for (const [seq, entry] of rows) {
          const obligation = obligations.get(seq)
          const attempt = entry.lastAttempt
          if (
            obligation !== undefined &&
            (entry.status !== 'accepted' ||
              obligation.outcome !== 'published' ||
              attempt === null ||
              attempt.incarnation !== params.key.incarnation ||
              attempt.publishID !== obligation.attemptID ||
              attempt.topicID !== obligation.topicID)
          )
            throw new Error('Publication occurrence mismatch')
        }
        for (const [seq, entry] of rows) {
          const obligation = obligations.get(seq)
          const attempt = entry.lastAttempt
          remove(
            seq,
            obligation === undefined || attempt === null
              ? undefined
              : {
                  incarnation: attempt.incarnation,
                  segment: attempt.segment,
                  topicID: obligation.topicID,
                  position: obligation.sequenceID,
                },
            true,
          )
        }
      }),
    events: () => serial(() => [...events.values()].map(copy)),
    ackEvent: (id) =>
      serial(() => {
        events.delete(id)
      }),
    failNextPut: () => {
      refusePut = true
    },
  }
}
