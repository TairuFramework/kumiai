import { normalizeDID } from '@kokuin/token'
import {
  CommitRejectedError,
  CommitValidationUnavailableError,
  type GroupHandle,
  MissingLedgerEntriesError,
  type VerifiedLedgerEntry,
  type YieldOptions,
} from '@kumiai/mls'
import {
  type AdmissionContext,
  type CommitContext,
  type ControlStore,
  createLedgerEntryResolver,
  DeliveredEntryCopyError,
  digestAppliedCommit,
  EvictionRefused,
  type ProcessCommitResult,
  type RecoveryRefusalReason,
  type RosterEntry,
} from '@kumiai/rpc'

import type { PersistContext, UnmanagedControlHandleAccess } from './access.js'
import { copyBytes } from './bytes.js'
import { assertSealedEntryBlob, deriveEntryKey, openEntries } from './crypto.js'
import { requireEvictionFencing } from './eviction-fencing.js'
import { admitHandleEviction, captureEvictionReport } from './eviction-report.js'
import { inboundCommitContext } from './inbound-commit.js'
import type { LedgerEntrySlot } from './mls.js'
import { admissionAccess } from './registry/admission-configuration.js'
import type { SourceCryptoScope } from './registry/source-crypto-commands.js'
import { trackEvictionSubmission } from './submission-tracker.js'

/** Reserved by `@kumiai/mls` for its own control entries; never surfaced to a host. */
const CONTROL_TYPE_PREFIX = 'kumiai.'

export type ApplyCommitParams = CommitContext &
  YieldOptions & {
    /** Standalone host resolver. Managed calls supply only their private owned resolver. */
    resolveLedgerEntries?: (ids: Array<string>) => Promise<Array<string>>
    handle: GroupHandle
    commit: Uint8Array
    entrySlot: LedgerEntrySlot
    /** This member's DID: its own authenticated commit is never applied as received. */
    ownDID: string
    deferNotifications?: (notify: () => void) => void
    /** Runs before the handle adopts the new state. */
    persist?: ((handle: GroupHandle, ctx?: PersistContext) => Promise<void>) | undefined
  }

export type ApplyCommitResult = {
  validation?: 'unavailable'
  refusal?: RecoveryRefusalReason
  /** The handle took the commit's state. A host keeps it even when `advanced` is false. */
  applied: boolean
  /** The epoch moved. A commit removing this member is applied without advancing it. */
  advanced: boolean
  epochBefore: number
  epochAfter: number
  rosterBefore: Array<RosterEntry>
  rosterAfter: Array<RosterEntry>
  /** Verified non-control entries the commit appended, in log order, repeats kept. */
  surfacedEntries: Array<VerifiedLedgerEntry>
  ledgerLengthBefore: number
  committerDID?: string
}

function rosterOf(handle: GroupHandle): Array<RosterEntry> {
  return handle.listMembers().map((member) => ({
    did: member.id,
    leafIndex: member.leafIndex,
    longForm: member.longForm,
    ...(member.admission != null && { admission: member.admission }),
  }))
}

/**
 * Apply a received Commit to `handle` in place, for a caller that already holds the handle's
 * lock and owns the surrounding transaction. `resolveLedgerEntries` runs inside that lock
 * and must not take it again.
 *
 * `persist` runs before the handle adopts the new state; its failure propagates and leaves the
 * handle where it was. `MissingLedgerEntriesError` and resolver faults propagate for the caller to
 * classify. Any other refusal returns `applied: false`, and a throw after the handle took the
 * commit (a callback after durable acceptance) reports it applied rather than inviting a replay.
 */
export async function applyCommit(params: ApplyCommitParams): Promise<ApplyCommitResult> {
  const { handle, commit, entrySlot, ownDID, persist } = params
  const before = handle.epoch
  const rosterBefore = rosterOf(handle)
  const ledgerLengthBefore = handle.ledger.length
  const refused = (
    committerDID?: string,
    refusal: RecoveryRefusalReason = 'invalid',
  ): ApplyCommitResult => ({
    refusal,
    applied: false,
    advanced: false,
    epochBefore: Number(before),
    epochAfter: Number(before),
    rosterBefore,
    rosterAfter: rosterBefore,
    surfacedEntries: [],
    ledgerLengthBefore,
    ...(committerDID != null && { committerDID }),
  })

  const surfaced = (): Array<VerifiedLedgerEntry> =>
    handle.ledger
      .slice(ledgerLengthBefore)
      .map((entry) => entry.verified)
      .filter((verified) => !verified.entry.type.startsWith(CONTROL_TYPE_PREFIX))

  let header: Awaited<ReturnType<GroupHandle['readCommitHeader']>>
  try {
    header = await handle.readCommitHeader(commit)
  } catch (error) {
    if (error instanceof CommitValidationUnavailableError)
      return { ...refused(), validation: 'unavailable' }
    throw error
  }
  if (header?.committerDID === undefined || header.epoch !== before) return refused()
  const committerDID = header.committerDID
  // An external replacement of this identity cannot use this leaf's old private keys. This is
  // a policy refusal, not evidence that our member leaf authored the frame.
  if (header.external === true && normalizeDID(committerDID) === normalizeDID(ownDID))
    return refused(committerDID, 'policy')
  if (
    header.external !== true &&
    committerDID != null &&
    normalizeDID(committerDID) === normalizeDID(ownDID)
  ) {
    return refused(committerDID)
  }

  let persistFailed = false
  let persisted = false
  let resolverFailed = false
  let threw = false
  let refusal: RecoveryRefusalReason = 'invalid'
  const resolve = params.resolveLedgerEntries
  entrySlot.install(
    resolve &&
      (async (ids) => {
        try {
          return await resolve(ids)
        } catch (error) {
          // A fault fetching bodies says nothing about the commit, which may apply on retry.
          resolverFailed = true
          throw error
        }
      }),
  )
  try {
    await handle.processMessage({
      message: commit,
      deferNotifications: params.deferNotifications,
      yield: params.yield,
      ...(persist != null && {
        persist: async (current: GroupHandle, ctx) => {
          try {
            await persist(current, ctx)
            persisted = true
          } catch (error) {
            persistFailed = true
            throw error
          }
        },
      }),
    })
  } catch (error) {
    if (error instanceof MissingLedgerEntriesError || persistFailed || resolverFailed) throw error
    if (error instanceof CommitValidationUnavailableError) {
      if (error.reason === 'missing-proposal')
        throw new DeliveredEntryCopyError('Delivered commit references an unavailable proposal', {
          cause: error,
        })
      return { ...refused(committerDID), validation: 'unavailable' }
    }
    threw = true
    if (error instanceof CommitRejectedError) {
      refusal = error.reason
    }
  } finally {
    entrySlot.install(undefined)
  }
  if (handle.epoch === before) {
    // A commit removing this member changes the tree without ratcheting the handle, and a host
    // callback may throw after that state was stored.
    const rosterAfter = rosterOf(handle)
    const changed =
      rosterAfter.length !== rosterBefore.length ||
      rosterAfter.some((entry, index) => entry.did !== rosterBefore[index]?.did)
    if (threw && !persisted && !changed) return refused(committerDID, refusal)
    const { refusal: _refusal, ...unchanged } = refused(committerDID)
    return { ...unchanged, applied: true, rosterAfter, surfacedEntries: surfaced() }
  }

  return {
    applied: true,
    advanced: true,
    epochBefore: Number(before),
    epochAfter: Number(handle.epoch),
    rosterBefore,
    rosterAfter: rosterOf(handle),
    surfacedEntries: surfaced(),
    ledgerLengthBefore,
    ...(committerDID != null && { committerDID }),
  }
}

/** Internal body. Managed callers supply entry-bound access under their existing attempt. */
export async function processOwnedCommit(params: {
  access: UnmanagedControlHandleAccess
  admission?: AdmissionContext
  identity: { id: string }
  entrySlot: LedgerEntrySlot
  control?: ControlStore
  commit: Uint8Array
  context: CommitContext
  entryLabel?: string
  sourceScope?: SourceCryptoScope
  deferNotifications?: (notify: () => void) => void
}): Promise<ProcessCommitResult> {
  const commit = copyBytes(params.commit)
  const context = {
    ...params.context,
    sealedEntries:
      params.context.sealedEntries === undefined
        ? undefined
        : copyBytes(params.context.sealedEntries),
  }
  const { access, identity, entrySlot, deferNotifications } = params
  const call: SourceCryptoScope['call'] = params.sourceScope?.call ?? ((fn) => fn())
  const eligible = await access.readControl(async (scope) => {
    const group = scope.handle
    const bindResult =
      params.control !== undefined && (await scope.loadControl(params.control)).commitOnce !== null
    let header: Awaited<ReturnType<GroupHandle['readCommitHeader']>>
    try {
      header = await group.readCommitHeader(commit)
    } catch (error) {
      if (error instanceof CommitValidationUnavailableError)
        return {
          eligible: false,
          epoch: Number(group.epoch),
          validation: 'unavailable' as const,
        }
      throw error
    }
    return {
      key: scope.source.key,
      eligible: header?.committerDID !== undefined && header.epoch === group.epoch,
      bindResult,
      frameEpoch: header?.epoch,
      epoch: Number(group.epoch),
      refusal:
        header != null && header.epoch === group.epoch && header.committerDID === undefined
          ? ('invalid' as const)
          : undefined,
    }
  })
  if (!eligible.eligible) {
    return {
      applied: false,
      advanced: false,
      epochBefore: eligible.epoch,
      epochAfter: eligible.epoch,
      ...(eligible.validation === undefined ? {} : { validation: eligible.validation }),
      ...(eligible.refusal === undefined ? {} : { refusal: eligible.refusal }),
    }
  }
  const frameEpoch = eligible.frameEpoch
  const ignored = Symbol('ignored commit')
  let refusedEpoch: number | undefined
  let refusal: RecoveryRefusalReason | undefined
  let validation: 'unavailable' | undefined
  let submission: ReturnType<typeof trackEvictionSubmission> | undefined
  let committed = false
  try {
    requireEvictionFencing(access, 'mutate')
    const outcome = await access.mutate(async (group, persist) => {
      if (group.epoch !== frameEpoch) {
        // Standalone access may move between inspection and mutation.
        refusedEpoch = Number(group.epoch)
        throw ignored
      }
      const before = {
        epoch: Number(group.epoch),
        authenticator: group.state.keySchedule.epochAuthenticator.slice(),
      }
      const reportCandidate = captureEvictionReport(group)
      const result = await applyCommit({
        ...context,
        handle: group,
        deferNotifications,
        commit,
        resolveLedgerEntries: createLedgerEntryResolver({
          sealedEntries: context.sealedEntries ?? new Uint8Array(),
          openEntries: async (blob) => {
            params.sourceScope?.assertLive()
            assertSealedEntryBlob(blob)
            const key = await call(() =>
              deriveEntryKey({ handle: group, label: params.entryLabel }),
            )
            try {
              params.sourceScope?.assertLive()
              return call(() => openEntries({ key, sealed: blob }))
            } finally {
              key.fill(0)
            }
          },
        }),
        entrySlot,
        ownDID: identity.id,
        persist: (candidate, ctx) => {
          const submit = admitHandleEviction({
            access,
            key: eligible.key,
            before: group,
            capture: reportCandidate,
            transition: digestAppliedCommit(commit),
            path: 'received',
            candidate,
            removal: candidate.state.groupActiveState.kind === 'removedFromGroup',
            admission: params.admission,
          })
          if (submit !== undefined && admissionAccess(access).mode !== 'managed')
            submission = trackEvictionSubmission(submit)
          return persist(
            candidate,
            inboundCommitContext(
              group,
              before,
              candidate,
              commit,
              {
                ...ctx,
                submit: submission?.submit ?? submit,
                appDrainTransition: digestAppliedCommit(commit),
              },
              eligible.bindResult || candidate.state.groupActiveState.kind === 'removedFromGroup',
            ),
          )
        },
      })
      // Thrown so the adapter does not save a handle the commit left untouched.
      if (!result.applied) {
        refusedEpoch = result.epochBefore
        refusal = result.refusal
        validation = result.validation
        throw ignored
      }
      return {
        applied: result.applied,
        advanced: result.advanced,
        epochBefore: result.epochBefore,
        epochAfter: result.epochAfter,
        ...(result.validation === undefined ? {} : { validation: result.validation }),
      }
    }, context.adoption)
    submission?.assertComplete()
    committed = true
    return outcome
  } catch (error) {
    if (error instanceof EvictionRefused)
      return {
        applied: false,
        advanced: false,
        prerequisite: { kind: 'app-drain', report: error.report },
      }
    if (error === ignored && refusedEpoch != null)
      return {
        applied: false,
        advanced: false,
        epochBefore: refusedEpoch,
        epochAfter: refusedEpoch,
        ...(refusal == null ? {} : { refusal }),
        ...(validation === undefined ? {} : { validation }),
      }
    throw error
  } finally {
    submission?.settle(committed ? 'committed' : 'rolled-back')
  }
}
