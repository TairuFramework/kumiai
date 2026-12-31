import type { CommitJournalOutcome } from '@kumiai/rpc'
import { type Deferred, defer } from '@sozai/async'
import { toB64U } from '@sozai/codec'

export type RenewalEvidence =
  | { state: 'unstored' | 'uncertain'; error: unknown }
  | { state: 'stored'; publishID: string }
  | { state: 'installed' | 'beaten' }
  | { state: 'ended'; outcome: 'refused' | 'recovered' }
export type RenewalStoredRecord = { journal: Uint8Array; publishID: string }
export type RenewalStored = {
  entry: RenewalStoredRecord | null
  receipts: Array<RenewalStoredRecord & { outcome: CommitJournalOutcome }>
  refused: Array<RenewalStoredRecord>
  installedPublishID: string | null
}
type Attempt = {
  record: Uint8Array
  state: 'unstored' | 'uncertain' | 'stored'
  publishID?: string
  installed: boolean
  beaten: boolean
  ended: boolean
  error?: unknown
}
export type RenewalClaim = {
  records: Array<Attempt>
  changed: Deferred<void>
  active: boolean
  failure?: { error: unknown }
}
export type ObserveRenewalParams = { record: Uint8Array; evidence: RenewalEvidence }
export type RenewalDecision =
  | { state: 'installed' | 'unknown' }
  | { state: 'wait'; reconcile?: boolean }
  | { state: 'retry'; replaces?: string }
  | { state: 'lost' | 'failed'; error?: unknown }

export function createRenewalClaims() {
  const claims = new Set<RenewalClaim>()
  const records = new Map<string, RenewalClaim>()
  const wake = (claim: RenewalClaim) => {
    if (!claim.active) return
    claim.changed.resolve()
    claim.changed = defer<void>()
  }
  const observe = ({ record, evidence }: ObserveRenewalParams) => {
    const claim = records.get(toB64U(record))
    if (claim == null || !claim.active) return
    const attempt = claim.records.find((item) => toB64U(item.record) === toB64U(record))
    if (attempt == null) return
    if (evidence.state === 'installed') attempt.installed = true
    else if (evidence.state === 'beaten') {
      attempt.beaten = true
      attempt.state = 'stored'
    } else if (evidence.state === 'ended') {
      attempt.ended = true
      attempt.state = 'stored'
    } else if (evidence.state === 'stored') {
      attempt.state = 'stored'
      attempt.publishID = evidence.publishID
    } else if (
      (evidence.state === 'unstored' || evidence.state === 'uncertain') &&
      attempt.state !== 'stored'
    ) {
      if (attempt.state === 'unstored' || evidence.state === 'uncertain')
        attempt.state = evidence.state
      attempt.error = evidence.error
    }
    wake(claim)
  }
  return {
    open: (): RenewalClaim => {
      const claim: RenewalClaim = { records: [], changed: defer<void>(), active: true }
      claims.add(claim)
      return claim
    },
    add: (claim: RenewalClaim, record: Uint8Array) => {
      if (!claim.active) return
      records.set(toB64U(record), claim)
      claim.records.push({
        record,
        state: 'unstored',
        installed: false,
        beaten: false,
        ended: false,
      })
      claim.failure = undefined
    },
    version: (claim: RenewalClaim) =>
      JSON.stringify([
        claim.failure != null,
        ...claim.records.map((attempt) => [
          attempt.state,
          attempt.publishID,
          attempt.installed,
          attempt.beaten,
          attempt.ended,
          attempt.error !== undefined,
        ]),
      ]),
    find: (record: Uint8Array) => records.get(toB64U(record)),
    observe,
    fail: (claim: RenewalClaim, error: unknown) => {
      if (claim.active) claim.failure = { error }
    },
    wake: () => {
      for (const claim of claims) wake(claim)
    },
    drop: (claim: RenewalClaim) => {
      claim.active = false
      for (const attempt of claim.records) records.delete(toB64U(attempt.record))
      claims.delete(claim)
      claim.changed.resolve()
    },
    decide: (claim: RenewalClaim, stored?: RenewalStored): RenewalDecision => {
      for (const attempt of claim.records) {
        if (stored != null) {
          const entry = [stored.entry, ...stored.receipts, ...stored.refused].find(
            (item) => item != null && toB64U(item.journal) === toB64U(attempt.record),
          )
          if (entry != null) {
            attempt.state = 'stored'
            attempt.publishID = entry.publishID
          }
          if (attempt.publishID != null && stored.installedPublishID === attempt.publishID)
            attempt.installed = true
          const receipt = stored.receipts.find((item) => item.publishID === attempt.publishID)
          if (receipt?.outcome === 'lost' || receipt?.outcome === 'rebuilding')
            attempt.beaten = true
          if (receipt?.outcome === 'refused' || receipt?.outcome === 'recovered')
            attempt.ended = true
        }
      }
      if (claim.records.some((attempt) => attempt.installed)) return { state: 'installed' }
      const latest = claim.records.at(-1)
      if (latest == null && claim.failure == null) return { state: 'retry' }
      const failure =
        claim.failure ?? (latest?.error === undefined ? undefined : { error: latest.error })
      const failed = (): RenewalDecision => ({
        state: claim.records.some((attempt) => attempt.beaten) ? 'lost' : 'failed',
        error: failure?.error,
      })
      if (claim.failure != null || latest?.state === 'unstored') return failed()
      if (stored == null) return { state: 'wait', reconcile: true }
      if (
        claim.records.some(
          (attempt) =>
            stored.entry != null && toB64U(stored.entry.journal) === toB64U(attempt.record),
        )
      )
        return { state: 'wait', reconcile: true }
      if (latest?.beaten)
        return failure == null ? { state: 'retry', replaces: latest.publishID } : failed()
      if (
        latest != null &&
        (stored.receipts.some((receipt) => toB64U(receipt.journal) === toB64U(latest.record)) ||
          stored.refused.some((entry) => toB64U(entry.journal) === toB64U(latest.record)))
      )
        return {
          state: 'wait',
          reconcile: !stored.refused.some(
            (entry) => toB64U(entry.journal) === toB64U(latest.record),
          ),
        }
      if (latest?.ended) return { state: 'lost' }
      if (latest?.state === 'uncertain') return failed()
      return { state: 'unknown' }
    },
  }
}
