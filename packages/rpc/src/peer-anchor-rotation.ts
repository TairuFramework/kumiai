import type { ProtocolDefinition } from '@enkaku/protocol'
import { normalizeDID } from '@kokuin/token'

import type { AnchorSlot } from './anchor.js'
import type { AnchorSlotQueue } from './anchor-slot.js'
import type { AppLane } from './app-lane.js'
import { RecoveryRequiredError } from './commit.js'
import type { ExportSecretResult, GroupMLS, RosterEntry } from './crypto.js'
import type { LogPosition } from './cursor.js'
import type { HubMux } from './hub-mux.js'
import type { CommitCursorStore } from './peer-commit-cursor.js'
import type { OwedIntent } from './peer-owed-intent.js'
import type { PeerState } from './peer-state.js'
import type { GroupPeerParams } from './peer-types.js'
import { InstalledProofUnavailableError } from './proof-readiness.js'
import { detectLeafAdmission, detectRosterChange } from './roster.js'
import { APP_TOPIC_LABEL, inboxTopic, protocolTopic } from './topic.js'

type PendingAnchorRotation = NonNullable<AnchorSlot['pending']>

function admissionsOf(entries: Array<RosterEntry>): Array<string> {
  return entries.flatMap((entry) => (entry.admission == null ? [] : [entry.admission]))
}

type ResolveAnchorRotationParams = {
  port: GroupMLS
  record?: PendingAnchorRotation
  knownUnlanded?: boolean
  initial?: boolean
  landed?: boolean
}

type AdvanceIdentity = {
  epochAfter: number
  forced: boolean
  advance: string
  recovery?: boolean
}

type AdvanceHandleParams<TResult> = {
  port: GroupMLS
  ratchet: () => Promise<TResult>
  identity: AdvanceIdentity
  floorPosition?: LogPosition
}

export type AnchorRotationHost = Pick<
  GroupPeerParams<Record<string, ProtocolDefinition>>,
  'crypto' | 'protocols'
>

export type AnchorRotationParams = {
  state: PeerState
  host: AnchorRotationHost
  mux: HubMux
  appLane: AppLane
  commitCursor: CommitCursorStore
  owed: OwedIntent
  slots: AnchorSlotQueue | undefined
  localDID: string
  appLogRetentionSeconds: number
  isLogClosed: () => boolean
  assertLive: () => void
}

export type ReleaseUnlandedParams = {
  port: GroupMLS
  advance: string
}

export type ResolveRefusedParams = {
  port: GroupMLS
  advance: string
}

export type AnchorRotation = {
  finishSealBarrier: () => void
  captureAnchor: (params?: { advance?: string; exported?: ExportSecretResult }) => Promise<void>
  requireOvertakenRecovery: (params: {
    advance: string
    epochAfter: number
    rosterBefore: Array<string>
  }) => Promise<void>
  resolveAnchorRotation: (params: ResolveAnchorRotationParams) => Promise<void>
  releaseUnlanded: (params: ReleaseUnlandedParams) => Promise<void>
  resolveRefused: (params: ResolveRefusedParams) => Promise<void>
  advanceHandle: <TResult>(params: AdvanceHandleParams<TResult>) => Promise<TResult>
}

export function createAnchorRotation(params: AnchorRotationParams): AnchorRotation {
  const {
    state,
    mux,
    appLane,
    commitCursor,
    owed,
    slots,
    localDID,
    appLogRetentionSeconds,
    isLogClosed,
    assertLive,
  } = params
  const { crypto, protocols } = params.host
  const finishSealBarrier = (): void => {
    state.sealBarrier = undefined
    state.releaseSealBarrier?.()
    state.releaseSealBarrier = undefined
  }

  const captureAnchor = async (params?: {
    advance?: string
    exported?: ExportSecretResult
  }): Promise<void> => {
    const advance = params?.advance
    const { secret, epoch } =
      params?.exported ?? (await crypto.exportSecret({ label: APP_TOPIC_LABEL }))
    if (state.disposed) return
    if (state.hubIdentity == null)
      for (const name of Object.keys(protocols)) {
        mux.retainTopic(protocolTopic({ secret, epoch, protocol: name }), {
          retention: appLogRetentionSeconds,
        })
      }
    if (state.hubIdentity == null)
      mux.retainTopic(inboxTopic({ secret, epoch, memberDID: localDID }), {
        retention: appLogRetentionSeconds,
      })
    state.anchor = { secret, epoch }
    if (advance != null) {
      state.capturedAdvance = advance
      state.anchorReadOwed = true
    }
    state.anchorPending = undefined
    state.sealError = undefined
    finishSealBarrier()
    appLane.reset()
    const captured = state.anchor
    await slots?.mutate({ kind: 'anchor', update: () => ({ anchor: captured }) })
  }

  const keepAnchor = async (): Promise<void> => {
    state.anchorPending = undefined
    state.sealError = undefined
    finishSealBarrier()
    const captured = state.anchor
    await slots?.mutate({ kind: 'anchor', update: () => ({ anchor: captured }) })
  }
  const requireAnchorRecovery = (): void => {
    state.anchorRecoveryPending = true
    state.healRequested = true
    state.sealError = new Error('app anchor requires confirmed recovery')
  }

  const requireOvertakenRecovery: AnchorRotation['requireOvertakenRecovery'] = async ({
    advance,
    epochAfter,
    rosterBefore,
  }) => {
    const pending = state.anchorPending
    const record: PendingAnchorRotation = {
      epochBefore: epochAfter,
      epochAfter,
      forced: true,
      recovery: true,
      advance,
      rosterBefore,
    }
    if (
      pending?.advance !== advance ||
      pending.recovery !== true ||
      pending.epochBefore !== epochAfter ||
      pending.epochAfter !== epochAfter
    ) {
      const captured = state.anchor
      await slots?.mutate({ kind: 'anchor', update: () => ({ anchor: captured, pending: record }) })
      assertLive()
    }
    state.anchorPending = record
    if (state.sealBarrier == null)
      state.sealBarrier = new Promise<void>((resolve) => {
        state.releaseSealBarrier = resolve
      })
    requireAnchorRecovery()
  }

  const resolveAnchorRotation = async (params: ResolveAnchorRotationParams): Promise<void> => {
    const { port, knownUnlanded = false, initial = false, landed = false } = params
    if (state.anchorPending == null) return
    const record = params.record ?? state.anchorPending
    if (record.recovery === true) {
      const answer = await port.recoveryInstallState({
        commitDigest: record.advance,
        epoch: record.epochAfter,
        label: APP_TOPIC_LABEL,
      })
      assertLive()
      if (answer.kind === 'current') {
        if (record.advance === state.capturedAdvance) {
          answer.exported.secret.fill(0)
          await keepAnchor()
        } else await captureAnchor({ advance: record.advance, exported: answer.exported })
        return
      }
      if (answer.kind === 'overtaken' || landed) {
        await requireOvertakenRecovery(record)
        return
      }
      if (!answer.isCertain && initial) {
        requireAnchorRecovery()
        return
      }
      const epoch = await port.readEpoch()
      assertLive()
      if (epoch !== record.epochBefore) {
        requireAnchorRecovery()
        return
      }
      if (!knownUnlanded && !initial) return
      if (record.epochAfter === record.epochBefore && !knownUnlanded) {
        requireAnchorRecovery()
        return
      }
      await keepAnchor()
      return
    }
    const epoch = await port.readEpoch()
    assertLive()
    const sameNumber = record.epochAfter === record.epochBefore
    const landedHere = sameNumber && landed && record.advance !== state.capturedAdvance
    if (epoch === record.epochBefore && !landedHere) {
      if (!knownUnlanded && !initial) return
      if (sameNumber && !knownUnlanded) {
        requireAnchorRecovery()
        return
      }
      await keepAnchor()
      return
    }
    if (epoch !== record.epochAfter) {
      requireAnchorRecovery()
      return
    }
    const entries = await port.rosterEntries()
    const roster = entries.map((entry) => normalizeDID(entry.did))
    const admitted =
      record.admissionsBefore != null &&
      detectLeafAdmission({ before: record.admissionsBefore, after: admissionsOf(entries) })
    if (
      record.forced ||
      admitted ||
      detectRosterChange({ before: record.rosterBefore, after: roster })
    ) {
      await captureAnchor({ advance: record.advance })
    } else {
      await keepAnchor()
    }
  }

  const releaseUnlanded = async ({ port, advance }: ReleaseUnlandedParams): Promise<void> => {
    const record = state.anchorPending
    if (
      record == null ||
      record.advance !== advance ||
      record.epochAfter === record.epochBefore ||
      state.anchorRecoveryPending
    )
      return
    const epoch = await port.readEpoch()
    assertLive()
    if (epoch !== record.epochBefore || state.anchorPending !== record) return
    state.anchorPending = undefined
    state.sealError = undefined
    finishSealBarrier()
  }

  const resolveRefused = async ({ port, advance }: ResolveRefusedParams): Promise<void> => {
    const record = state.anchorPending
    if (state.anchorRecoveryPending || record?.advance !== advance) return
    if (record.recovery === true) {
      const answer = await port.recoveryInstallState({
        commitDigest: record.advance,
        epoch: record.epochAfter,
        label: APP_TOPIC_LABEL,
      })
      assertLive()
      if (answer.kind === 'current') {
        await captureAnchor({ advance, exported: answer.exported })
        return
      }
      if (answer.kind === 'overtaken') {
        await requireOvertakenRecovery(record)
        return
      }
    }
    const epoch = await port.readEpoch()
    assertLive()
    if (epoch !== record.epochBefore) {
      await resolveAnchorRotation({ port, knownUnlanded: true })
      return
    }
    const captured = state.anchor
    await slots?.mutate({ kind: 'anchor', update: () => ({ anchor: captured }) })
    assertLive()
    if (state.anchorPending !== record) return
    state.anchorPending = undefined
    state.sealError = undefined
    finishSealBarrier()
  }

  const advanceHandle = async <TResult>(params: AdvanceHandleParams<TResult>): Promise<TResult> => {
    const { port, ratchet, identity, floorPosition } = params
    if (state.hubIdentity == null) await commitCursor.qualifyCommitCursor()
    assertLive()
    await resolveAnchorRotation({ port })
    assertLive()
    const pending = state.anchorPending
    const retry = pending?.advance === identity.advance
    const confirmedRecovery = identity.recovery === true && state.anchorRecoveryPending
    if (
      (state.anchorRecoveryPending && !confirmedRecovery) ||
      (state.anchorPending != null && !retry && !confirmedRecovery)
    ) {
      throw new RecoveryRequiredError('an earlier anchor rotation is unresolved')
    }
    if (!confirmedRecovery && !isLogClosed()) {
      let readable = true
      if (identity.recovery === true && state.hubIdentity != null && state.proofs != null) {
        try {
          await state.proofs.epochProof()
        } catch (error) {
          if (!(error instanceof InstalledProofUnavailableError)) throw error
          readable = false
        }
      }
      if (readable) await appLane.deliver()
    }
    assertLive()
    const entriesBefore = retry && pending != null ? [] : await port.rosterEntries()
    const rosterBefore =
      retry && pending != null
        ? pending.rosterBefore
        : entriesBefore.map((entry) => normalizeDID(entry.did))
    const epochBefore = await port.readEpoch()
    assertLive()
    const record: PendingAnchorRotation =
      retry && pending != null
        ? pending
        : {
            epochBefore,
            epochAfter: identity.epochAfter,
            rosterBefore,
            admissionsBefore: admissionsOf(entriesBefore),
            forced: identity.forced,
            advance: identity.advance,
            ...(identity.recovery === true ? { recovery: true as const } : {}),
            ...(floorPosition != null && identity.recovery !== true
              ? { cursor: { from: commitCursor.readPosition(), to: floorPosition } }
              : {}),
          }
    const keepsEarlier = confirmedRecovery && pending != null && !retry
    if (!keepsEarlier) {
      const captured = state.anchor
      await slots?.mutate({ kind: 'anchor', update: () => ({ anchor: captured, pending: record }) })
      assertLive()
      state.anchorPending = record
      if (state.sealBarrier == null)
        state.sealBarrier = new Promise<void>((resolve) => {
          state.releaseSealBarrier = resolve
        })
    }
    const observe = async (): Promise<void> => {
      const epoch = await port.readEpoch()
      const roster = (await port.rosterEntries()).map((entry) => normalizeDID(entry.did))
      if (rosterBefore.includes(localDID) && !roster.includes(localDID)) {
        state.locallyRemoved = true
        state.logDelivery?.removed()
      }
      if (epoch === identity.epochAfter && epoch !== record.epochBefore && floorPosition != null)
        state.floor = { epoch, position: floorPosition, covered: true }
    }
    try {
      const advanced = await ratchet()
      state.handleGeneration = {}
      if (state.hubIdentity == null && floorPosition != null)
        await commitCursor.saveCommitCursor(floorPosition)
      await observe()
      await resolveAnchorRotation({ port, record, knownUnlanded: true, landed: true })
      if (confirmedRecovery && state.anchorPending == null) state.anchorRecoveryPending = false
      await owed.settleHeldEntries({ port })
      return advanced
    } catch (error) {
      try {
        await observe()
        await resolveAnchorRotation({ port, record })
      } catch {}
      if (state.anchorPending != null && !keepsEarlier) {
        state.sealError = new Error('app anchor unavailable after failed epoch advance', {
          cause: error,
        })
      }
      throw error
    } finally {
      if (state.anchorPending == null && !state.anchorRecoveryPending) finishSealBarrier()
    }
  }

  return {
    finishSealBarrier,
    captureAnchor,
    requireOvertakenRecovery,
    resolveAnchorRotation,
    releaseUnlanded,
    resolveRefused,
    advanceHandle,
  }
}
