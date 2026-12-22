import type { SignedEvent } from '@kokuin/controller'
import { normalizeDID } from '@kokuin/token'
import { HubChainErrors } from '@kumiai/hub-chain'
import {
  createControllerHeadCache,
  defaultCommitPolicy,
  type GroupExtension,
  type GroupHandle,
  MLSErrors,
  readHubAnchorKeys,
  readMessageEpoch,
  type VerifiedLedgerEntry,
  type YieldOptions,
} from '@kumiai/mls'
import type {
  CommitContext,
  CommitTransition,
  RecoveryRefusalReason,
  RosterEntry,
} from '@kumiai/rpc'
import { getErrorDetails } from '@sozai/error'

import {
  HubTransitionError,
  readCommitTransitionParent,
  verifyCommitTransition,
} from './hub-transition.js'
import type { LedgerEntrySlot } from './mls.js'

const CONTROL_TYPE_PREFIX = 'kumiai.'

export type ApplyCommitParams = CommitContext &
  YieldOptions & {
    handle: GroupHandle
    commit: Uint8Array
    transition?: CommitTransition
    entrySlot: LedgerEntrySlot
    ownDID: string
    persist?: ((handle: GroupHandle) => Promise<void>) | undefined
  }

export type ApplyCommitResult = {
  controllerChains?: Array<Array<SignedEvent>>
  refusal?: RecoveryRefusalReason
  applied: boolean
  advanced: boolean
  epochBefore: number
  epochAfter: number
  rosterBefore: Array<RosterEntry>
  rosterAfter: Array<RosterEntry>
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

export async function applyCommit(params: ApplyCommitParams): Promise<ApplyCommitResult> {
  const { handle, commit, entrySlot, ownDID, persist } = params
  const controllerHeadCache = createControllerHeadCache()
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

  if (readHubAnchorKeys(handle.anchor) != null && params.transition == null)
    return refused(undefined, 'transition')

  const header = await handle.readCommitHeader(commit, { yield: params.yield })
  if (header == null || readMessageEpoch(commit) !== before) return refused()
  const committerDID = header.committerDID
  if (
    header.committerLeafIndex != null
      ? header.committerLeafIndex === handle.ownLeafIndex
      : committerDID != null && normalizeDID(committerDID) === normalizeDID(ownDID)
  ) {
    return refused(committerDID)
  }

  if (header.external !== true) {
    for (const chain of (await params.resolveControllerChains?.()) ?? [])
      controllerHeadCache.addChainSource(chain)
  }

  let candidateExtensions: Array<GroupExtension> = handle.extensions()
  const callerPolicy = handle.commitPolicy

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
          resolverFailed = true
          throw error
        }
      }),
  )
  try {
    const parent = params.transition == null ? undefined : await readCommitTransitionParent(handle)
    await handle.processMessage({
      message: commit,
      controllerHeadCache,
      ...(params.transition != null && {
        commitPolicy: (change, context) => {
          if (change.kind === 'commit') {
            for (const proposal of change.proposals) {
              if (proposal.kind === 'groupContextExtensions')
                candidateExtensions = proposal.extensions
            }
          }
          if (callerPolicy != null) return callerPolicy(change, context)
          return handle.anchor.controller == null
            ? defaultCommitPolicy({ incoming: change, context })
            : 'accept'
        },
      }),
      resolveCarriedTokens: params.resolveCarriedTokens,
      yield: params.yield,
      ...((persist != null || params.transition != null) && {
        persist: async (current: GroupHandle) => {
          if (parent != null && params.transition != null) {
            await verifyCommitTransition({
              parent,
              candidate: current,
              candidateExtensions,
              transition: params.transition,
              committerDID: committerDID ?? null,
              senderDID: params.senderDID,
            })
          }
          if (persist == null) return
          try {
            await persist(current)
            persisted = true
          } catch (error) {
            persistFailed = true
            throw error
          }
        },
      }),
    })
  } catch (error) {
    if (
      MLSErrors.isDirect(error, 'CONTROLLER_HEAD_UNAVAILABLE') ||
      HubChainErrors.isDirect(error, 'LEDGER_ENTRIES_MISSING') ||
      persistFailed ||
      resolverFailed
    )
      throw error
    threw = true
    if (MLSErrors.isDirect(error, 'COMMIT_REJECTED')) {
      const detail = getErrorDetails(error)?.data.detail
      if (
        detail === 'binding' ||
        detail === 'lapse' ||
        detail === 'floor' ||
        detail === 'policy' ||
        detail === 'invalid'
      )
        refusal = detail
    }
    if (error instanceof HubTransitionError) refusal = 'transition'
  } finally {
    entrySlot.install(undefined)
  }
  if (handle.epoch === before) {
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
    controllerChains: controllerHeadCache.verifiedChains(),
    epochBefore: Number(before),
    epochAfter: Number(handle.epoch),
    rosterBefore,
    rosterAfter: rosterOf(handle),
    surfacedEntries: surfaced(),
    ledgerLengthBefore,
    ...(committerDID != null && { committerDID }),
  }
}
