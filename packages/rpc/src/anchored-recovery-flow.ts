import { createMutex } from '@sozai/async'
import { toB64U } from '@sozai/codec'

import { sameKey } from './adoption-validation.js'
import { finishAnchoredRecovery } from './anchored-recovery.js'
import type { AnchoredCommitWalker } from './anchored-walk.js'
import {
  type GroupMLS,
  isRecoveryCandidateRefused,
  type PendingRecovery,
  type RecoveryInstallState,
} from './crypto.js'
import type { HubMux } from './hub-mux.js'
import type { HubProofManager } from './hub-proof.js'
import type { ConfirmationOutcome } from './recovery-confirmation.js'
import { type RecoveryJournal, recoveryAdoptionFingerprint } from './recovery-journal.js'
import { publishDelegatedAttempt } from './recovery-publication.js'
import {
  decodeOwedIntent,
  type OpenRecoveryRecord,
  openRecoveryRecord,
  RecoveryRecordError,
} from './recovery-record.js'
import { APP_TOPIC_LABEL } from './topic.js'

export type AnchoredRecoveryFlow = {
  attempt(params: { record: OpenRecoveryRecord; pending: PendingRecovery }): Promise<boolean>
  isAdopting(): boolean
  discard(): void
  owns(publishID: string): boolean
  resume(): Promise<boolean>
  drained(): Promise<void>
}
export type AnchoredRecoveryFlowParams = {
  runInLane?: <TResult>(work: () => Promise<TResult>) => Promise<TResult>
  isAnchorRecoveryNeeded: () => boolean
  requireAnchorRecovery: (record: OpenRecoveryRecord) => Promise<void>
  mls: GroupMLS
  journal: RecoveryJournal
  publish: (record: OpenRecoveryRecord) => Promise<{ position: string }>
  confirm: (params: {
    record: OpenRecoveryRecord
    pending: PendingRecovery
    key: Uint8Array
  }) => Promise<ConfirmationOutcome>
  reconcileIntent: (record: OpenRecoveryRecord) => Promise<void>
  retainUnadoptedIntent: (record: OpenRecoveryRecord) => Promise<void>
  adopt: (params: { pending: PendingRecovery; position: string }) => Promise<void>
  releaseAnchor: (record: OpenRecoveryRecord) => Promise<void>
  walker: AnchoredCommitWalker
  proofs: HubProofManager
  mux: HubMux
  commitTopicID: string
  prepare: () => Promise<void>
  checkLifecycle: () => Promise<void>
  buildRuntime: () => Promise<void>
  requestFresh: () => Promise<void>
  retryLater: () => void
  requestKeyExpired: (record: OpenRecoveryRecord) => boolean
  signal: AbortSignal
}
type NextAttempt = 'none' | 'now' | 'later'

export function createAnchoredRecoveryFlow(
  params: AnchoredRecoveryFlowParams,
): AnchoredRecoveryFlow {
  type Candidate = {
    record: OpenRecoveryRecord
    pending: PendingRecovery
    confirmed: boolean
    adopting?: boolean
    started: { epoch: number; fingerprint: Uint8Array }
    abandoning?: { next: NextAttempt }
    renewalRefused?: boolean
  }
  let candidate: Candidate | undefined
  let ownership: string | undefined
  const mutex = createMutex()
  const work = new Set<Promise<unknown>>()
  const check = () => params.signal.throwIfAborted()
  const enqueue = (operation: () => Promise<boolean>): Promise<boolean> => {
    const pending = mutex.run(async () => {
      check()
      return operation()
    })
    work.add(pending)
    void pending.then(
      () => work.delete(pending),
      () => work.delete(pending),
    )
    return pending
  }
  const checkIntent = async () => {
    const bytes = await params.journal.getIntent()
    check()
    if (bytes != null) decodeOwedIntent(bytes)
  }
  const retainIntent = async (record: OpenRecoveryRecord) => {
    await params.retainUnadoptedIntent(record)
    check()
  }
  const startNext = async (next: NextAttempt | undefined) => {
    if (next === 'now') await params.requestFresh()
    if (next === 'later') params.retryLater()
  }
  const discard = () => {
    const previous = candidate
    candidate = undefined
    previous?.pending.onDiscarded()
    if (previous != null) params.mls.discardRecoveryRequest(previous.record.attempt.requestID)
  }
  const state = async (record: OpenRecoveryRecord) => {
    const derived = await params.mls.confirmationKey({
      position: '0',
      commitDigest: toB64U(record.identity),
    })
    try {
      check()
      return { epoch: derived.epoch, fingerprint: recoveryAdoptionFingerprint(derived.key) }
    } finally {
      derived.key.fill(0)
    }
  }
  const installed = async (record: OpenRecoveryRecord): Promise<RecoveryInstallState> => {
    if (record.position == null) return { kind: 'absent', isCertain: true }
    const answer = await params.mls.recoveryInstallState({
      commitDigest: toB64U(record.identity),
      epoch: record.attempt.epoch,
      label: APP_TOPIC_LABEL,
    })
    if (answer.kind === 'current') answer.exported.secret.fill(0)
    check()
    return answer
  }
  const candidateDead = async (record: OpenRecoveryRecord): Promise<boolean> => {
    const delegated = record.attempt.delegated
    const chain = params.mux.chain
    if (delegated == null || chain == null) return false
    const state = await chain.info({ chainID: delegated.chainID, nodes: [delegated.child] }).then(
      (info) => info.nodes?.find((node) => node.nodeID === delegated.child)?.state,
      () => null,
    )
    check()
    return state === 'dead'
  }
  const finish = async (record: OpenRecoveryRecord): Promise<boolean> => {
    await finishAnchoredRecovery({
      record,
      proofs: params.proofs,
      mux: params.mux,
      commitTopicID: params.commitTopicID,
      signal: params.signal,
      prepare: async () => {
        const position = await params.proofs.position()
        check()
        if (
          position.nodeID !== record.attempt.delegated?.child ||
          position.epoch !== record.attempt.epoch
        )
          throw new Error('Installed recovery child differs')
        await params.walker.replaceAfterRecovery(position)
        check()
        await params.prepare()
      },
      checkLifecycle: params.checkLifecycle,
      buildRuntime: params.buildRuntime,
      clearRecord: () => params.journal.clear(record.publishID),
    })
    discard()
    return true
  }
  const closeOvertaken = async (record: OpenRecoveryRecord): Promise<boolean> => {
    await params.reconcileIntent(record)
    check()
    await params.walker.replaceAfterRecovery(await params.proofs.position())
    check()
    await params.journal.clear(record.publishID)
    check()
    discard()
    await startNext(params.isAnchorRecoveryNeeded() ? 'now' : 'none')
    return false
  }
  const abandon = async (record: OpenRecoveryRecord, next: NextAttempt): Promise<boolean> => {
    const isCurrent = candidate?.record.publishID === record.publishID
    if (isCurrent && candidate != null) candidate.abandoning = { next }
    if (next === 'later') {
      await params.releaseAnchor(record)
      check()
    }
    await retainIntent(record)
    if (record.position == null) throw new Error('Missing accepted recovery position')
    await params.journal.markAbandoned({ publishID: record.publishID, position: record.position })
    check()
    if (isCurrent && next !== 'later') {
      await params.journal.forgetAbandonedBefore({ position: record.position }).catch(() => {})
      check()
    }
    if (candidate?.renewalRefused) candidate.pending.markBindingUnusable()
    discard()
    await startNext(next)
    return false
  }
  const publication = async (record: OpenRecoveryRecord): Promise<boolean> => {
    if (record.position != null) return true
    const chain = params.mux.chain
    if (chain == null) throw new Error('Delegated recovery requires a chain capability')
    const result = await publishDelegatedAttempt({
      record,
      chain,
      publish: async () => ({ sequenceID: (await params.publish(record)).position }),
    })
    check()
    if (result.kind === 'accepted') {
      record.position = result.position
      return true
    }
    await retainIntent(record)
    await params.journal.clear(record.publishID)
    check()
    discard()
    await params.requestFresh()
    return false
  }
  const continueCandidate = async (current: Candidate, inLane = false): Promise<boolean> => {
    const { record, pending } = current
    if (!(await publication(record))) return false
    if (current.abandoning != null) return abandon(record, current.abandoning.next)
    const position = record.position
    if (position == null) throw new Error('Missing recovery position')
    const key = await pending.confirmationKey({ position, commitDigest: toB64U(record.identity) })
    try {
      check()
      if (record.fingerprint == null) {
        const fingerprint = recoveryAdoptionFingerprint(key)
        await params.journal.markPublished({ publishID: record.publishID, position, fingerprint })
        check()
        record.fingerprint = fingerprint
      }
      if (!current.confirmed) {
        const outcome = await params.confirm({ record, pending, key })
        check()
        if (outcome.kind === 'error') throw outcome.error
        if (outcome.kind === 'disposed') throw new Error('Recovery confirmation disposed')
        if (outcome.kind === 'unconfirmed') {
          if (
            outcome.interrupted ||
            params.requestKeyExpired(record) ||
            (await candidateDead(record))
          )
            return abandon(record, 'now')
          return false
        }
        if (outcome.kind !== 'confirmed') {
          if (outcome.kind === 'refused' && ['binding', 'lapse', 'floor'].includes(outcome.refusal))
            current.renewalRefused = true
          return abandon(record, outcome.kind === 'superseded' ? 'now' : 'none')
        }
        if (outcome.position !== position || outcome.epoch !== pending.epoch)
          throw new Error('Recovery confirmation differs from attempt')
        current.confirmed = true
      }
    } finally {
      key.fill(0)
    }
    const install = async () => {
      if (candidate !== current) return false
      current.adopting = true
      await params.reconcileIntent(record)
      check()
      const adopted = await params.walker.adoptRecovery(async () => {
        const currentState = await state(record)
        if (
          !(
            currentState.epoch === current.started.epoch &&
            sameKey(currentState.fingerprint, current.started.fingerprint)
          ) &&
          (await installed(record)).kind === 'absent'
        )
          return false
        check()
        try {
          await params.adopt({ pending, position })
        } catch (error) {
          if (!isRecoveryCandidateRefused(error)) throw error
          current.abandoning = { next: 'later' }
          return false
        }
        check()
        if ((await installed(record)).kind === 'absent')
          throw new Error('Recovery adoption is unresolved')
        return true
      })
      if (!adopted) return abandon(record, current.abandoning?.next ?? 'now')
      if ((await installed(record)).kind === 'overtaken') return closeOvertaken(record)
      return finish(record)
    }
    return inLane || params.runInLane == null ? install() : params.runInLane(install)
  }

  const resume = async (): Promise<boolean> => {
    await checkIntent()
    const stored = await params.journal.get()
    check()
    if (stored == null) {
      discard()
      return false
    }
    const record = openRecoveryRecord(stored)
    if (record.attempt.delegated == null || (await params.mls.hubAnchor()) == null)
      throw new RecoveryRecordError({
        publishID: record.publishID,
        cause: new Error('Recovery anchor differs'),
      })
    check()
    if (record.abandoned) {
      await retainIntent(record)
      if (candidate?.record.publishID === record.publishID && candidate.renewalRefused)
        candidate.pending.markBindingUnusable()
      const next =
        candidate?.record.publishID === record.publishID ? candidate.abandoning?.next : undefined
      discard()
      await startNext(next)
      return false
    }
    if (candidate?.record.publishID === record.publishID) {
      candidate.record = record
      return continueCandidate(candidate, true)
    }
    if (!(await publication(record))) return false
    const answer = await installed(record)
    if (answer.kind === 'absent') {
      if (answer.isCertain) return abandon(record, 'now')
      await params.requireAnchorRecovery(record)
      check()
      return closeOvertaken(record)
    }
    if (answer.kind === 'overtaken') return closeOvertaken(record)
    await params.reconcileIntent(record)
    check()
    return finish(record)
  }
  return {
    attempt: ({ record, pending }) =>
      enqueue(async () => {
        const opened = openRecoveryRecord(structuredClone(record))
        const started = await state(opened)
        if (
          opened.attempt.delegated == null ||
          pending.delegated == null ||
          opened.attempt.epoch !== pending.epoch ||
          !sameKey(opened.attempt.commit, pending.commit) ||
          toB64U(pending.delegated.child) !== opened.attempt.delegated.child ||
          !sameKey(pending.delegated.delegation, opened.attempt.delegated.delegation)
        )
          throw new RecoveryRecordError({
            publishID: opened.publishID,
            cause: new Error('Recovery candidate differs'),
          })
        const stored = await params.journal.get()
        check()
        if (stored != null && !stored.abandoned) {
          if (stored.publishID !== opened.publishID)
            throw new Error('Recovery attempt is unresolved')
          return resume()
        }
        const request = await params.mls.verifyRecoveryRequest(opened.attempt.request)
        check()
        if (
          request?.requestID !== opened.attempt.requestID ||
          (await params.mls.hubAnchor()) == null
        )
          throw new RecoveryRecordError({
            publishID: opened.publishID,
            cause: new Error('Invalid anchored recovery request'),
          })
        check()
        await checkIntent()
        await params.journal.put({
          publishID: opened.publishID,
          identity: opened.identity,
          content: opened.content,
        })
        check()
        candidate = { record: opened, pending, confirmed: false, started }
        ownership = opened.publishID
        return continueCandidate(candidate)
      }),
    isAdopting: () => candidate?.adopting === true,
    discard,
    owns: (publishID) => ownership === publishID,
    resume: () => enqueue(resume),
    async drained() {
      while (work.size > 0) await Promise.allSettled([...work])
      await Promise.all([params.proofs.drained(), params.walker.drained()])
    },
  }
}
