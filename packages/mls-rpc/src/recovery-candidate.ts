import { normalizeDID } from '@kokuin/token'
import { HubChainErrors } from '@kumiai/hub-chain'
import type { GroupHandle } from '@kumiai/mls'
import { type OpenedRecoveryVerdict, recoveryIdentity } from '@kumiai/rpc'
import { equalBytes } from '@sozai/bytes'
import { getLogger } from '@sozai/log'

import { type HandleAccess, retainsKnownEffects } from './access.js'
import { GroupStateErrors } from './error-registry.js'
import {
  type CandidateAuthority,
  RecoveryAuthorityLostError,
  type RecoveryPolicy,
  type RecoverySigner,
} from './recovery-policy.js'
import { recoverySnapshotOf } from './recovery-snapshot.js'

type InstallOutcome = 'installed' | 'absent' | 'overtaken' | 'deleted'
type CandidateState = 'open' | 'installing' | 'unresolved' | 'installed' | 'refused' | 'disposed'
type Attempt = { error?: unknown; preconditionRan: boolean; refusal?: unknown }
type Verdict = 'authoritative' | 'advisory'

export type RecoveryCandidateLifecycleParams<TScope> = {
  access: HandleAccess<TScope>
  group: GroupHandle
  commit: Uint8Array
  close: () => void
  judgeVerdict: (opened: OpenedRecoveryVerdict) => Promise<Verdict>
  openCandidate?: RecoveryPolicy<TScope>['openCandidate']
}

export function createRecoveryCandidateLifecycle<TScope>({
  access,
  group: candidate,
  commit,
  close,
  judgeVerdict,
  openCandidate,
}: RecoveryCandidateLifecycleParams<TScope>) {
  const logger = getLogger(['kumiai', 'mls-rpc', 'recovery'])
  let group: GroupHandle | undefined = candidate
  let state: CandidateState = 'open'
  let pending: Promise<void> | undefined
  let attempt: Attempt | undefined
  let activeAttempt: Attempt | undefined
  let refusal: unknown
  let discarded = false
  let authority: CandidateAuthority<TScope> | undefined
  let opening: Promise<CandidateAuthority<TScope> | null> | undefined
  let release: (() => void) | undefined
  const signers = new Map<string, RecoverySigner>()
  const digest = recoveryIdentity(commit)
  const epoch = candidate.epoch
  const settles = access.settlesReplace === true && access.readCommitted != null
  const finish = (next: CandidateState) => {
    state = next
    release?.()
    release = undefined
    group = undefined
    authority = undefined
    signers.clear()
  }
  const disposed = () =>
    GroupStateErrors.create('RECOVERY_CANDIDATE_DISPOSED', {
      message: 'Recovery candidate is disposed',
    })
  if (openCandidate != null)
    release = access.withPrecondition?.(candidate, async (tx) => {
      const record = activeAttempt ?? { preconditionRan: false }
      record.preconditionRan = true
      if (discarded || state === 'disposed') throw disposed()
      state = 'installing'
      try {
        if (signers.size === 0 || authority == null)
          throw new RecoveryAuthorityLostError('No allowed recovery confirmation')
        await authority.assertCurrent(tx, structuredClone([...signers.values()]))
        return true
      } catch (error) {
        if (HubChainErrors.isDirect(error, 'RECOVERY_CANDIDATE_REFUSED')) record.refusal = error
        throw error
      }
    })
  const readOutcome = async (): Promise<InstallOutcome> => {
    try {
      const installed = await access.readCommitted?.((held) =>
        held.recoveryReceipts.some((receipt) => equalBytes(receipt, digest)),
      )
      if (installed === true) return 'installed'
      const lowestEpoch = await access.readLowestEpoch?.()
      return lowestEpoch != null && BigInt(lowestEpoch) > epoch ? 'overtaken' : 'absent'
    } catch (error) {
      if (GroupStateErrors.isDirect(error, 'GROUP_MLS_STATE_MISSING')) return 'deleted'
      throw error
    }
  }
  const installed = (record: Attempt) => {
    finish('installed')
    if (openCandidate != null && !record.preconditionRan) {
      const error = GroupStateErrors.create('RECOVERY_PRECONDITION_SKIPPED', {
        message: 'Recovery state installed without its precondition',
      })
      logger.error('Recovery precondition skipped', { error })
      throw error
    }
  }
  const resolve = async (record: Attempt): Promise<void> => {
    const outcome = await readOutcome().catch(() => undefined)
    if (outcome == null) {
      state = 'unresolved'
      attempt = record
      throw GroupStateErrors.create('RECOVERY_INSTALL_UNRESOLVED', {
        message: 'Recovery install outcome is unresolved',
        cause: record.error,
      })
    }
    attempt = undefined
    if (outcome === 'installed') {
      installed(record)
      return
    }
    if (record.refusal != null || outcome === 'overtaken') {
      refusal =
        record.refusal ??
        HubChainErrors.create('RECOVERY_CANDIDATE_REFUSED', {
          message: 'The group has overtaken the recovery candidate',
          cause: record.error,
        })
      finish('refused')
      throw refusal
    }
    if ((openCandidate != null && discarded) || outcome === 'deleted') {
      finish('disposed')
      throw disposed()
    }
    state = 'open'
    activeAttempt = undefined
  }
  const accept = async (): Promise<void> => {
    if (state === 'installed') return
    if (state === 'refused') throw refusal
    if (state === 'disposed') throw disposed()
    if (attempt != null) {
      await resolve(attempt)
      if (group == null) return
    }
    const next = group
    if (next == null) throw disposed()
    const record: Attempt = { preconditionRan: false }
    activeAttempt = record
    let behind = false
    const guard = retainsKnownEffects(next)
    let ran = false
    try {
      await access.replace({
        next,
        guard: async (live) => {
          if (openCandidate != null && discarded) throw disposed()
          await guard(live)
          if (openCandidate != null && discarded) throw disposed()
          ran = true
          behind = live.epoch > epoch && access.readLowestEpoch != null
          if (openCandidate == null) state = 'installing'
        },
      })
      if (!ran) throw new Error('HandleAccess.replace did not run its guard')
    } catch (error) {
      if (!settles) {
        state = 'open'
        throw error
      }
      record.error = error
      await resolve(record)
      if (group != null) throw error
      return
    }
    if (settles && behind && openCandidate == null) {
      record.error = new Error('Recovery replacement did not advance the group')
      await resolve(record)
      return
    }
    installed(record)
  }
  const openAuthority = async (): Promise<CandidateAuthority<TScope> | null> => {
    if (authority != null) return authority
    const held = group
    if (held == null || openCandidate == null) return null
    opening ??= Promise.resolve()
      .then(async () => {
        const opened = await openCandidate({ group: recoverySnapshotOf(held) })
        if (state === 'open' && opened != null) authority = opened
        return opened
      })
      .finally(() => {
        opening = undefined
      })
    return opening
  }
  return {
    judgeVerdict: async (opened: OpenedRecoveryVerdict): Promise<Verdict> => {
      const did = normalizeDID(opened.signer)
      const signer: RecoverySigner = {
        did,
        binding: structuredClone(group?.bindingOfDID(did) ?? null),
      }
      const base = await judgeVerdict(opened)
      if (openCandidate == null) return base
      if (base !== 'authoritative' || state !== 'open') return 'advisory'
      try {
        const current = await openAuthority()
        if (state !== 'open' || current == null) return 'advisory'
        const allowed = await current.isSignerAllowed(structuredClone(signer))
        if (state !== 'open' || !allowed) return 'advisory'
        if (opened.verdict.verdict === 'confirmed' && !signers.has(did)) signers.set(did, signer)
        return 'authoritative'
      } catch (error) {
        logger.error('Recovery policy could not judge the signer', { error })
        return 'advisory'
      }
    },
    onDiscarded: () => {
      close()
      if (openCandidate == null) return
      discarded = true
      if (state === 'open' && pending == null) finish('disposed')
    },
    onAccepted: (): Promise<void> => {
      close()
      pending ??= accept().finally(() => {
        pending = undefined
        if (state !== 'unresolved') activeAttempt = undefined
      })
      return pending
    },
  }
}
