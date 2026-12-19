import { createMutex } from '@sozai/async'
import { toB64U } from '@sozai/codec'

import { sameKey } from './adoption-validation.js'
import { finishAnchoredRecovery } from './anchored-recovery.js'
import type { AnchoredCommitWalker } from './anchored-walk.js'
import type { GroupMLS, PendingRecovery } from './crypto.js'
import type { HubMux } from './hub-mux.js'
import type { HubProofManager } from './hub-proof.js'
import type { ConfirmationOutcome } from './recovery-confirmation.js'
import { type RecoveryJournal, recoveryAdoptionFingerprint } from './recovery-journal.js'
import { publishDelegatedAttempt } from './recovery-publication.js'
import {
  decodeOwedIntent,
  encodeOwedIntent,
  type OpenRecoveryRecord,
  openRecoveryRecord,
  RecoveryRecordError,
} from './recovery-record.js'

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
  mls: GroupMLS
  journal: RecoveryJournal
  publish: (record: OpenRecoveryRecord) => Promise<{ position: string }>
  confirm: (params: {
    record: OpenRecoveryRecord
    pending: PendingRecovery
    key: Uint8Array
  }) => Promise<ConfirmationOutcome>
  reconcileIntent: (record: OpenRecoveryRecord) => Promise<void>
  adopt: (params: { pending: PendingRecovery; position: string }) => Promise<void>
  walker: AnchoredCommitWalker
  proofs: HubProofManager
  mux: HubMux
  commitTopicID: string
  prepare: () => Promise<void>
  checkLifecycle: () => Promise<void>
  buildRuntime: () => Promise<void>
  requestFresh: () => Promise<void>
  requestKeyExpired: (record: OpenRecoveryRecord) => boolean
  signal: AbortSignal
}
export function createAnchoredRecoveryFlow(
  params: AnchoredRecoveryFlowParams,
): AnchoredRecoveryFlow {
  type Candidate = {
    record: OpenRecoveryRecord
    pending: PendingRecovery
    confirmed: boolean
    adopting?: boolean
    started: { epoch: number; fingerprint: Uint8Array }
    abandoning?: { fresh: boolean }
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
  const loadIntent = async () => {
    const bytes = await params.journal.getIntent()
    check()
    return bytes == null ? null : decodeOwedIntent(bytes)
  }
  const retainIntent = async (record: OpenRecoveryRecord) => {
    const intent = await loadIntent()
    if (intent?.awaitingBootstrap?.publishID !== record.publishID) return
    await params.journal.putIntent(
      encodeOwedIntent({
        owed: intent.owed,
        inFlight: [...new Set([...(intent.inFlight ?? []), ...intent.awaitingBootstrap.entries])],
        awaitingBootstrap: null,
      }),
    )
    check()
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
  const installed = async (record: OpenRecoveryRecord): Promise<boolean> => {
    if (record.position == null || record.fingerprint == null) return false
    const derived = await params.mls.confirmationKey({
      position: record.position,
      commitDigest: toB64U(record.identity),
    })
    try {
      check()
      return (
        derived != null &&
        derived.epoch === record.attempt.epoch &&
        sameKey(recoveryAdoptionFingerprint(derived.key), record.fingerprint)
      )
    } finally {
      derived?.key.fill(0)
    }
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
  const abandon = async (record: OpenRecoveryRecord, fresh: boolean): Promise<boolean> => {
    if (candidate?.record.publishID === record.publishID) candidate.abandoning = { fresh }
    await retainIntent(record)
    if (record.position == null) throw new Error('Missing accepted recovery position')
    await params.journal.markAbandoned({ publishID: record.publishID, position: record.position })
    check()
    await params.journal.forgetAbandonedBefore({ position: record.position }).catch(() => {})
    check()
    if (candidate?.renewalRefused) candidate.pending.markBindingUnusable()
    discard()
    if (fresh) await params.requestFresh()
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
    if (current.abandoning != null) return abandon(record, current.abandoning.fresh)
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
          if (params.requestKeyExpired(record) || (await candidateDead(record)))
            return abandon(record, true)
          return false
        }
        if (outcome.kind !== 'confirmed') {
          if (outcome.kind === 'refused' && ['binding', 'lapse', 'floor'].includes(outcome.refusal))
            current.renewalRefused = true
          return abandon(record, outcome.kind === 'superseded')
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
          !(await installed(record))
        )
          return false
        check()
        await params.adopt({ pending, position })
        check()
        if (!(await installed(record))) throw new Error('Recovery adoption is unresolved')
        return true
      })
      if (!adopted) return abandon(record, true)
      return finish(record)
    }
    return inLane || params.runInLane == null ? install() : params.runInLane(install)
  }

  const resume = async (): Promise<boolean> => {
    await loadIntent()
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
      const fresh = candidate?.record.publishID === record.publishID && candidate.abandoning?.fresh
      discard()
      if (fresh) await params.requestFresh()
      return false
    }
    if (candidate?.record.publishID === record.publishID) {
      candidate.record = record
      return continueCandidate(candidate, true)
    }
    if (!(await publication(record))) return false
    if (!(await installed(record))) return abandon(record, true)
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
        await loadIntent()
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
