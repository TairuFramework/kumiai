import { hmac } from '@noble/hashes/hmac.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { fromUTF, toB64U } from '@sozai/codec'

import { digestAppliedCommit } from './classify.js'
import { decodeCommitFrame } from './commit-frame.js'
import { decodeHandshakeFrame, HANDSHAKE_KIND } from './handshake.js'
import type { RecoveryTrigger } from './peer-types.js'

export type AbandonedPublication = {
  position: string
  commitDigest: string
}

export type RecoveryJournalForgetAbandonedBeforeParams = {
  position: string
}

export type RecoveryRecord = {
  publishID: string
  expectedHead: string | null
  commit: Uint8Array
  commitDigest: string
  epoch: number
  requestID: string
  request: Uint8Array
  position?: string
  fingerprint?: string
  abandoned?: true
  freshIn?: string
}

export type RecoveryJournalMarkPublishedParams = {
  publishID: string
  position: string
  fingerprint: string
}

export type RecoveryJournalMarkAbandonedParams = {
  publishID: string
  position: string
}

export type OwedEntriesBootstrap = {
  publishID: string
  attemptID: string
  trigger: RecoveryTrigger
  entries: Array<string>
}

export type OwedEntriesIntent = {
  inFlight?: Array<string>
  owed: Array<string>
  awaitingBootstrap: OwedEntriesBootstrap | null
}

export type RecoveryJournal = {
  get(): Promise<RecoveryRecord | null>
  put(record: RecoveryRecord): Promise<void>
  markPublished(params: RecoveryJournalMarkPublishedParams): Promise<void>
  markAbandoned(params: RecoveryJournalMarkAbandonedParams): Promise<void>
  clear(publishID: string): Promise<void>
  abandoned(): Promise<Array<AbandonedPublication>>
  forgetAbandonedBefore(params: RecoveryJournalForgetAbandonedBeforeParams): Promise<void>
  getIntent(): Promise<OwedEntriesIntent | null>
  putIntent(intent: OwedEntriesIntent): Promise<void>
  clearIntent(): Promise<void>
}

export function recoveryAdoptionFingerprint(key: Uint8Array): string {
  return toB64U(hmac(sha256, key, fromUTF('kumiai.recovery-adoption')))
}

export type RecordSuccessorPage = {
  messages: Array<{ sequenceID: string; payload: Uint8Array }>
  gap: boolean
  head: string | null
  after: string | null
}

export type RecordSuccessor =
  | { kind: 'found'; position: string }
  | { kind: 'lost'; position: string }
  | { kind: 'absent' }
  | { kind: 'open' }

export type ClassifyRecordSuccessorParams = {
  commitDigest: string
  page: RecordSuccessorPage
}

export function classifyRecordSuccessor({
  commitDigest,
  page,
}: ClassifyRecordSuccessorParams): RecordSuccessor {
  if (page.gap) return { kind: 'open' }

  const first = page.messages[0]
  if (first == null) {
    return page.head != null && (page.after == null || page.head > page.after)
      ? { kind: 'open' }
      : { kind: 'absent' }
  }

  try {
    const frame = decodeHandshakeFrame(first.payload)
    if (frame.kind === HANDSHAKE_KIND.commit) {
      const { commit } = decodeCommitFrame(frame.payload)
      if (digestAppliedCommit(commit) === commitDigest) {
        return { kind: 'found', position: first.sequenceID }
      }
    }
  } catch {}

  return { kind: 'lost', position: first.sequenceID }
}

export type MergeOwedIntentParams = {
  current: OwedEntriesIntent | null
  awaiting: OwedEntriesBootstrap
}

export function mergeOwedIntent({ current, awaiting }: MergeOwedIntentParams): OwedEntriesIntent {
  return {
    owed: current?.owed ?? [],
    awaitingBootstrap: {
      ...awaiting,
      entries: [
        ...new Set([
          ...(current?.inFlight ?? []),
          ...(current?.awaitingBootstrap?.entries ?? []),
          ...awaiting.entries,
        ]),
      ],
    },
  }
}

export type SettleOwedIntentParams = {
  current: OwedEntriesIntent | null
  owed: Array<string>
}

export function settleOwedIntent({ current, owed }: SettleOwedIntentParams): OwedEntriesIntent {
  return {
    owed: [...new Set([...(current?.owed ?? []), ...owed])],
    awaitingBootstrap: null,
  }
}

export function drainedOwedIntent(current: OwedEntriesIntent): OwedEntriesIntent | null {
  return current.awaitingBootstrap == null && current.inFlight == null
    ? null
    : { ...current, owed: [] }
}
