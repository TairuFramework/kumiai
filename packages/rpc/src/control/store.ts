import { getRetryDelay } from '@sozai/async'

import { getAbortReason, throwIfAborted } from '../abort.js'
import type { LogPosition } from '../cursor.js'
import {
  ControlSafetyImmutableError,
  ControlWriteNotCommittedError,
  PeerDisposedError,
  StorageOutcomeUnknownError,
} from '../errors.js'
import {
  type AcceptedRejoinSettlement,
  copyRecoveryOrigin,
  type ForkRecoveryAttempt,
  raiseRecoveryEpochFloor,
} from '../recovery-types.js'
import { closeControlBuild } from './closure.js'
import type { ForkHalt, RecoveryUnavailableEvent } from './safety.js'
import { controlSafetyHeld, forkEventID, recoveryUnavailableEventID } from './safety.js'
import type {
  AdoptionExpected,
  AdoptionWrite,
  ControlChanges,
  ControlSlot,
  ControlSnapshot,
  ControlStore,
  EpochIdentity,
  GroupKey,
  Outcome,
  OwnOccurrence,
} from './types.js'

export class ControlStoreInvariantError extends Error {
  override name = 'ControlStoreInvariantError'
}

function putRows<Row, Key>(
  rows: Array<Row>,
  puts: Array<Row> | undefined,
  key: (row: Row) => Key,
): Array<Row> {
  const result = new Map(rows.map((row) => [key(row), row]))
  for (const row of puts ?? []) result.set(key(row), row)
  return [...result.values()]
}

export function cloneControlValue<TValue>(value: TValue): TValue {
  if (value instanceof Uint8Array) return Uint8Array.from(value) as TValue
  if (Array.isArray(value)) return value.map(cloneControlValue) as TValue
  if (value instanceof Map)
    return new Map(
      [...value].map(([key, child]) => [cloneControlValue(key), cloneControlValue(child)]),
    ) as TValue
  if (value !== null && typeof value === 'object') {
    const copy: Record<string, unknown> = {}
    for (const [key, child] of Object.entries(value)) copy[key] = cloneControlValue(child)
    return copy as TValue
  }
  return value
}

function cumulativeSettlements(
  previous: Array<AcceptedRejoinSettlement>,
  puts: Array<AcceptedRejoinSettlement> = [],
): Array<AcceptedRejoinSettlement> {
  const rows = new Map<string, AcceptedRejoinSettlement>()
  for (const row of [...previous, ...puts]) {
    const origin = copyRecoveryOrigin(row.origin)
    const key = JSON.stringify([origin.sourceKey.groupID, origin.sourceKey.incarnation])
    rows.set(key, {
      id: row.id,
      ...(row.kind === 'not-accepted' || row.kind === 'superseded-branch'
        ? { kind: row.kind, epoch: row.epoch }
        : {
            kind: 'accepted-unadoptable' as const,
            digest: row.digest,
            payloadDigest: row.payloadDigest,
            epochAfter: row.epochAfter,
            acceptedEpoch: row.acceptedEpoch,
            leafDigest: row.leafDigest,
          }),
      origin,
      ledgerBefore: [...new Set([...(rows.get(key)?.ledgerBefore ?? []), ...row.ledgerBefore])],
    })
  }
  return [...rows.values()]
}

export type CommitOnceWriteContext =
  | { kind: 'build'; source: AdoptionExpected; queueHeadID: string; checkpoint: LogPosition | null }
  | { kind: 'adoption'; before: EpochIdentity; after: EpochIdentity | null; removed?: true }
  | { kind: 'retirement'; key: GroupKey }
  | { kind: 'head' | 'cursor' | 'report' | 'ack' | 'abandon'; source: EpochIdentity }

function sameValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (left instanceof Uint8Array && right instanceof Uint8Array)
    return left.length === right.length && left.every((byte, index) => byte === right[index])
  if (Array.isArray(left) && Array.isArray(right))
    return (
      left.length === right.length && left.every((value, index) => sameValue(value, right[index]))
    )
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object')
    return false
  const entries = Object.entries(left)
  return (
    entries.length === Object.keys(right).length &&
    entries.every(
      ([key, value]) => Object.hasOwn(right, key) && sameValue(value, Reflect.get(right, key)),
    )
  )
}

/** Coverage belongs to the consuming transaction's pre-state. */
export function controlOccurrenceCoverage(
  snapshot: Pick<ControlSnapshot, 'cursor'>,
  slot: Pick<ControlSlot, 'skipped' | 'head'>,
  position: LogPosition,
): 'complete' | 'incomplete' {
  return snapshot.cursor?.incomplete !== true &&
    slot.skipped !== true &&
    (slot.head === null || position >= slot.head)
    ? 'complete'
    : 'incomplete'
}

/** Bind a recognised occurrence to the live candidate and captured coverage. */
export function controlAdoptionAllowed(
  snapshot: ControlSnapshot,
  source: AdoptionExpected,
  expected: NonNullable<AdoptionWrite['expected']>,
  compatible?: (journal: Uint8Array) => boolean,
  changes?: ControlChanges,
): boolean {
  if (
    controlSafetyHeld(snapshot) !== null ||
    snapshot.controlHold !== null ||
    !sameValue(source.key, expected.key) ||
    !sameValue(source.identity, expected.identity)
  )
    return false
  const occurrence = expected.occurrence
  const sourceAllowed = () =>
    expected.journal !== undefined && compatible !== undefined
      ? compatible(expected.journal)
      : source.stateVersion === expected.stateVersion
  if (occurrence === undefined) return sourceAllowed()
  if (snapshot.strand !== null || snapshot.cursor?.stranded === true) return false
  const slot = snapshot.commitOnce
  return (
    slot !== null &&
    source.identity !== null &&
    slotSource(slot, source.identity) &&
    sameValue(occurrence.source.key, source.key) &&
    sameValue(occurrence.source.identity, source.identity) &&
    occurrence.payloadDigest === slot.payloadDigest &&
    occurrence.coverage === controlOccurrenceCoverage(snapshot, slot, occurrence.position) &&
    (changes === undefined || controlOwnConsumptionAllowed(snapshot, occurrence, changes)) &&
    sameValue(slot.journal, expected.journal) &&
    sourceAllowed()
  )
}

/** An own installation's durable effects must agree with its captured coverage. */
export function controlOwnConsumptionAllowed(
  snapshot: ControlSnapshot,
  occurrence: OwnOccurrence,
  changes: ControlChanges,
): boolean {
  const slot = snapshot.commitOnce
  if (slot === null || changes.commitOnce !== null) return false
  const retainedWelcome = snapshot.welcomes.find((row) => row.opID === slot.opID)
  if (
    occurrence.coverage === 'complete' &&
    slot.welcome !== null &&
    retainedWelcome !== undefined &&
    (!sameValue(retainedWelcome.welcome, slot.welcome.bytes) ||
      !sameValue(retainedWelcome.recipients, slot.welcome.recipients))
  )
    return false
  const applied = changes.putApplied?.find((row) => row.epoch === slot.epoch)
  const outcome = changes.putOutcomes?.find((row) => row.opID === slot.opID)
  return (
    applied?.opID === slot.opID &&
    applied.payloadDigest === slot.payloadDigest &&
    applied.sequenceID === occurrence.position &&
    applied.removed === false &&
    changes.cursor?.position === occurrence.position &&
    changes.cursor.epoch === slot.epoch + 1 &&
    (occurrence.coverage === 'complete'
      ? outcome?.kind === 'landed' &&
        outcome.position === occurrence.position &&
        (slot.welcome === null ||
          snapshot.welcomes.some((row) => row.opID === slot.opID) ||
          changes.putWelcomes?.some(
            (row) =>
              row.opID === slot.opID &&
              sameValue(row.welcome, slot.welcome?.bytes) &&
              sameValue(row.recipients, slot.welcome?.recipients),
          ) === true)
      : outcome?.kind === 'unknown' && !changes.putWelcomes?.some((row) => row.opID === slot.opID))
  )
}

function slotSource(slot: ControlSlot, source: EpochIdentity): boolean {
  return (
    slot.incarnation === source.incarnation &&
    slot.epoch === source.epoch &&
    sameValue(slot.authenticatorBefore, source.authenticator)
  )
}

export function assertCommitOnceChange(
  previous: ControlSlot | null,
  next: ControlSlot | null,
  context: CommitOnceWriteContext | null,
): void {
  if (sameValue(previous, next)) return
  if (context?.kind === 'build' && next !== null) {
    const identity = context.source.identity
    if (
      identity !== null &&
      sameValue(context.source.key, {
        groupID: identity.groupID,
        incarnation: identity.incarnation,
      }) &&
      slotSource(next, identity) &&
      next.opID === context.queueHeadID &&
      next.head === context.checkpoint &&
      previous === null
    )
      return
  }
  if (
    context?.kind === 'retirement' &&
    previous !== null &&
    next === null &&
    previous.incarnation === context.key.incarnation
  )
    return
  if (
    context?.kind === 'adoption' &&
    previous !== null &&
    next === null &&
    slotSource(previous, context.before) &&
    context.after !== null &&
    context.after.groupID === context.before.groupID &&
    context.after.incarnation === context.before.incarnation &&
    (context.after.epoch > context.before.epoch || context.removed === true)
  )
    return
  if (
    context?.kind === 'abandon' &&
    previous !== null &&
    next === null &&
    slotSource(previous, context.source)
  )
    return
  if (
    previous !== null &&
    next !== null &&
    context !== null &&
    'source' in context &&
    context.kind !== 'build' &&
    slotSource(previous, context.source)
  ) {
    const {
      expectedHead: beforeHead,
      skipped: beforeSkip,
      retryForbidden: beforeRetry,
      reported: beforeReport,
      acceptedAs: beforeAck,
      ...before
    } = previous
    const {
      expectedHead: afterHead,
      skipped: afterSkip,
      retryForbidden: afterRetry,
      reported: afterReport,
      acceptedAs: afterAck,
      ...after
    } = next
    if (sameValue(before, after)) {
      if (
        context.kind === 'head' &&
        sameValue(beforeRetry, afterRetry) &&
        sameValue(beforeSkip, afterSkip) &&
        sameValue(beforeReport, afterReport) &&
        sameValue(beforeAck, afterAck)
      )
        return
      if (
        context.kind === 'cursor' &&
        afterSkip === true &&
        (sameValue(beforeRetry, afterRetry) ||
          afterRetry === true ||
          (beforeRetry === undefined && beforeSkip !== true && afterRetry === false)) &&
        sameValue(beforeHead, afterHead) &&
        sameValue(beforeReport, afterReport) &&
        sameValue(beforeAck, afterAck)
      )
        return
      if (
        context.kind === 'report' &&
        sameValue(beforeRetry, afterRetry) &&
        afterReport === true &&
        sameValue(beforeHead, afterHead) &&
        sameValue(beforeSkip, afterSkip) &&
        sameValue(beforeAck, afterAck)
      )
        return
      if (
        context.kind === 'ack' &&
        sameValue(beforeRetry, afterRetry) &&
        afterAck !== undefined &&
        sameValue(beforeHead, afterHead) &&
        sameValue(beforeSkip, afterSkip) &&
        sameValue(beforeReport, afterReport) &&
        (beforeAck === undefined || beforeAck === afterAck)
      )
        return
    }
  }
  throw new ControlStoreInvariantError('Commit-once slot change requires provider-verified context')
}

function materializeForkEvidence(value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value
  const body = value as Record<string, unknown>
  const kind = body.kind
  const epoch = body.epoch
  switch (kind) {
    case 'digest-divergence':
      return {
        kind,
        epoch,
        position: body.position,
        localDigest: body.localDigest,
        remoteDigest: body.remoteDigest,
      }
    case 'epoch-authenticator': {
      const local = body.local
      const remote = body.remote
      return {
        kind,
        epoch,
        local: local instanceof Uint8Array ? Uint8Array.from(local) : local,
        remote: remote instanceof Uint8Array ? Uint8Array.from(remote) : remote,
      }
    }
    case 'unexplained-own-commit':
      return { kind, epoch, position: body.position, digest: body.digest }
    default:
      return { kind, epoch }
  }
}

function materializeSafetyBody(field: 'forkHalt' | 'recoveryUnavailable', value: unknown): unknown {
  if (value === null || typeof value !== 'object') return value
  const body = value as Record<string, unknown>
  const producer = field === 'forkHalt' ? body.producer : undefined
  return field === 'forkHalt'
    ? {
        ...(producer === undefined ? {} : { producer }),
        eventID: body.eventID,
        evidence: materializeForkEvidence(body.evidence),
        detectedAt: body.detectedAt,
      }
    : {
        groupID: body.groupID,
        incarnation: body.incarnation,
        id: body.id,
        kind: body.kind,
        reason: body.reason,
      }
}

function validForkEvidence(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false
  const evidence = value as Record<string, unknown>
  if (typeof evidence.epoch !== 'number' || !Number.isFinite(evidence.epoch)) return false
  switch (evidence.kind) {
    case 'digest-divergence':
      return (
        typeof evidence.position === 'string' &&
        typeof evidence.localDigest === 'string' &&
        typeof evidence.remoteDigest === 'string'
      )
    case 'epoch-authenticator':
      return evidence.local instanceof Uint8Array && evidence.remote instanceof Uint8Array
    case 'unexplained-own-commit':
      return typeof evidence.position === 'string' && typeof evidence.digest === 'string'
    default:
      return false
  }
}

function assertSafetyIdentity(
  field: 'forkHalt' | 'recoveryUnavailable',
  value: unknown,
  key: GroupKey | null,
): void {
  if (
    key === null ||
    typeof key.groupID !== 'string' ||
    typeof key.incarnation !== 'number' ||
    !Number.isFinite(key.incarnation)
  )
    throw new TypeError('Safety changes require a group key')
  if (value === null) throw new ControlSafetyImmutableError(field)
  if (typeof value !== 'object') throw new TypeError(`Invalid safety field: ${field}`)
  const body = value as Record<string, unknown>
  const valid =
    field === 'forkHalt'
      ? (body.producer === undefined ||
          body.producer === 'app-report' ||
          body.producer === 'internal') &&
        body.eventID === forkEventID(key) &&
        typeof body.detectedAt === 'number' &&
        Number.isFinite(body.detectedAt) &&
        validForkEvidence(body.evidence)
      : body.id === recoveryUnavailableEventID(key) &&
        body.kind === 'group:recovery-unavailable' &&
        body.groupID === key.groupID &&
        body.incarnation === key.incarnation &&
        body.reason === 'trust-unreadable'
  if (!valid) throw new TypeError(`Safety field does not bind the group key: ${field}`)
}

/** Deletes precede puts so a replacement at the fork epoch survives settlement. */
export function applyChanges(
  snapshot: Omit<ControlSnapshot, 'recoveryEpochFloor' | 'settledRejoins'> &
    Partial<Pick<ControlSnapshot, 'recoveryEpochFloor' | 'settledRejoins'>>,
  changes: ControlChanges,
  context: CommitOnceWriteContext | null = null,
  key: GroupKey | null = null,
  forkRecovery?: { attempt: ForkRecoveryAttempt | null; supersededID?: string },
  appHoldClear?: { eventID: string; reportMutationID: string },
): ControlSnapshot {
  if (
    'clearAppHold' in changes &&
    (appHoldClear === undefined ||
      !sameValue(changes.clearAppHold, appHoldClear) ||
      snapshot.forkHalt?.producer !== 'app-report' ||
      snapshot.forkHalt.eventID !== appHoldClear.eventID ||
      'forkHalt' in changes)
  )
    throw new ControlStoreInvariantError('App hold release requires coordinator authority')
  if ('forkRecoveryAttempt' in changes)
    throw new ControlStoreInvariantError('Fork recovery intent requires coordinator authority')
  if (
    changes.putSettledRejoins?.some(
      (row) => row.kind === 'superseded-branch' && row.id !== forkRecovery?.supersededID,
    )
  )
    throw new ControlStoreInvariantError('Branch settlement requires coordinator authority')
  const intent = snapshot.forkRecoveryAttempt ?? null
  if (
    changes.putRejoin !== undefined &&
    'format' in changes.putRejoin &&
    changes.putRejoin.forkRecovery !== undefined
  ) {
    const record = changes.putRejoin
    const authority = record.forkRecovery
    if (
      intent === null ||
      record.id !== intent.id ||
      !sameValue(record.source.key, intent.source) ||
      !sameValue(authority, intent.forkRecovery)
    )
      throw new ControlStoreInvariantError('Fork recovery record requires its bound intent')
  }
  if (
    intent !== null &&
    changes.putRejoin !== undefined &&
    forkRecovery === undefined &&
    (!('format' in changes.putRejoin) ||
      changes.putRejoin.id !== intent.id ||
      !sameValue(changes.putRejoin.forkRecovery, intent.forkRecovery))
  )
    throw new ControlStoreInvariantError('Fork recovery record requires its bound intent')
  if (
    intent !== null &&
    changes.deleteRejoin &&
    snapshot.rejoin?.id === intent.id &&
    forkRecovery === undefined
  )
    throw new ControlStoreInvariantError('Fork recovery settlement requires coordinator authority')
  const safety: Pick<ControlChanges, 'forkHalt' | 'recoveryUnavailable'> = {}
  const fields = ['forkHalt', 'recoveryUnavailable'] as const
  if ('forkHalt' in changes) {
    const body = materializeSafetyBody('forkHalt', changes.forkHalt)
    assertSafetyIdentity('forkHalt', body, key)
    safety.forkHalt = body as ForkHalt
  }
  if ('recoveryUnavailable' in changes) {
    const body = materializeSafetyBody('recoveryUnavailable', changes.recoveryUnavailable)
    assertSafetyIdentity('recoveryUnavailable', body, key)
    safety.recoveryUnavailable = body as RecoveryUnavailableEvent
  }
  for (const field of fields) {
    if (field in safety && snapshot[field] !== null && !sameValue(snapshot[field], safety[field]))
      throw new ControlSafetyImmutableError(field)
  }
  const nextSlot = changes.commitOnce === undefined ? snapshot.commitOnce : changes.commitOnce
  const deleteOutcomes = new Set(changes.deleteOutcomes)
  if (context?.kind === 'abandon' && snapshot.commitOnce !== null) {
    for (const row of snapshot.outcomes) {
      if (row.opID === snapshot.commitOnce.opID && row.kind === 'unknown')
        deleteOutcomes.add(row.id)
    }
  }
  const replacesBuildReport =
    nextSlot === null &&
    snapshot.commitOnce !== null &&
    changes.putOutcomes?.some(
      (row) =>
        row.opID === snapshot.commitOnce?.opID &&
        !snapshot.outcomes.some((old) => old.id === row.id),
    ) === true
  if (snapshot.commitOnce !== null && nextSlot?.reported === true) {
    const built = snapshot.commitOnce
    const reports = changes.putOutcomes?.filter((row) => row.opID === built.opID) ?? []
    if (
      (!built.reported &&
        (context?.kind !== 'report' ||
          reports.length !== 1 ||
          reports[0]?.kind !== 'unknown' ||
          reports[0].id === built.opID ||
          snapshot.outcomes.some((row) => row.id === reports[0]?.id))) ||
      (built.reported &&
        reports.some((row) => !snapshot.outcomes.some((old) => sameValue(row, old))))
    )
      throw new ControlStoreInvariantError('Reported requires one fresh provisional unknown')
  }
  if (context?.kind === 'abandon') {
    const built = snapshot.commitOnce
    const final = changes.putOutcomes?.filter((row) => row.opID === built?.opID) ?? []
    if (
      built === null ||
      nextSlot !== null ||
      changes.spentSource?.epoch !== built.epoch ||
      (changes.spentSource.opID !== undefined && changes.spentSource.opID !== built.opID) ||
      final.length !== 1 ||
      final[0]?.kind !== 'unknown' ||
      final[0].id === built.opID ||
      snapshot.outcomes.some(
        (row) =>
          row.id === final[0]?.id ||
          (row.opID === built.opID && (row.kind !== 'unknown' || !deleteOutcomes.has(row.id))),
      )
    )
      throw new ControlStoreInvariantError(
        'Abandonment requires a fresh final report and source fuse',
      )
  }
  if (changes.spentSource !== undefined && !sameValue(snapshot.spentSource, changes.spentSource)) {
    const canClear =
      context?.kind === 'retirement' ||
      (context?.kind === 'adoption' &&
        context.after !== null &&
        context.after.epoch > context.before.epoch &&
        !context.removed)
    if (changes.spentSource === null ? !canClear : context?.kind !== 'abandon')
      throw new ControlStoreInvariantError(
        'Spent source requires abandonment or authenticated consumption',
      )
  }
  const consumes =
    context?.kind === 'retirement' ||
    (context?.kind === 'adoption' &&
      (context.removed === true ||
        (context.after !== null && context.after.epoch > context.before.epoch)))
  if (consumes && nextSlot !== null)
    throw new ControlStoreInvariantError('Consumption must close the live build')
  if (
    context?.kind === 'adoption' &&
    context.removed === true &&
    (snapshot.operations.some((row) => !changes.deleteOperations?.includes(row.id)) ||
      (snapshot.rejoin !== null && !changes.deleteRejoin))
  )
    throw new ControlStoreInvariantError('Removal must close intents and rejoin work')
  assertCommitOnceChange(snapshot.commitOnce, nextSlot, context)
  if (
    context?.kind === 'cursor' &&
    (snapshot.commitOnce?.skipped !== nextSlot?.skipped ||
      snapshot.commitOnce?.retryForbidden !== nextSlot?.retryForbidden) &&
    (changes.cursor?.position === undefined ||
      changes.cursor.position === null ||
      (snapshot.cursor?.position !== null &&
        snapshot.cursor?.position !== undefined &&
        changes.cursor.position <= snapshot.cursor.position))
  )
    throw new ControlStoreInvariantError('Skipped requires an advancing cursor')
  return cloneControlValue({
    schemaVersion: snapshot.schemaVersion,
    commitOnce: changes.commitOnce === undefined ? snapshot.commitOnce : changes.commitOnce,
    spentSource: changes.spentSource === undefined ? snapshot.spentSource : changes.spentSource,
    controlHold: changes.controlHold === undefined ? snapshot.controlHold : changes.controlHold,
    forkHalt: 'clearAppHold' in changes ? null : (snapshot.forkHalt ?? safety.forkHalt ?? null),
    recoveryUnavailable: snapshot.recoveryUnavailable ?? safety.recoveryUnavailable ?? null,
    strand: changes.strand === undefined ? snapshot.strand : changes.strand,
    operations: putRows(
      snapshot.operations.filter((row) => !changes.deleteOperations?.includes(row.id)),
      changes.putOperations,
      (row) => row.id,
    ).sort((a, b) => a.seq - b.seq),
    forkRecoveryAttempt: forkRecovery === undefined ? intent : forkRecovery.attempt,
    rejoin: changes.putRejoin ?? (changes.deleteRejoin ? null : snapshot.rejoin),
    recoveryEpochFloor:
      changes.recoveryEpochFloor == null
        ? (snapshot.recoveryEpochFloor ?? null)
        : raiseRecoveryEpochFloor(snapshot.recoveryEpochFloor ?? null, changes.recoveryEpochFloor),
    settledRejoins: cumulativeSettlements(snapshot.settledRejoins ?? [], changes.putSettledRejoins),
    outcomes: putRows(
      snapshot.outcomes.filter(
        (row) =>
          !deleteOutcomes.has(row.id) &&
          !(
            replacesBuildReport &&
            snapshot.commitOnce !== null &&
            row.opID === snapshot.commitOnce.opID
          ),
      ),
      changes.putOutcomes,
      (row) => row.id,
    ),
    welcomes: putRows(
      snapshot.welcomes.filter((row) => !changes.deleteWelcomes?.includes(row.opID)),
      changes.putWelcomes,
      (row) => row.opID,
    ),
    applied: putRows(
      snapshot.applied.filter(
        (row) => changes.deleteAppliedBelow == null || row.epoch >= changes.deleteAppliedBelow,
      ),
      changes.putApplied,
      (row) => row.epoch,
    ).sort((a, b) => a.epoch - b.epoch),
    responses: putRows(
      snapshot.responses.filter(
        (row) =>
          row.kind === 'applied' &&
          (changes.deleteResponsesBelow == null || row.epoch >= changes.deleteResponsesBelow),
      ),
      changes.putResponses?.filter((row) => row.kind === 'applied'),
      (row) => row.position,
    ),
    cursor: changes.cursor === undefined ? snapshot.cursor : changes.cursor,
  })
}

/** Deleting intents never deletes independently owed Welcome obligations. */
export function deleteOperationChanges(
  _snapshot: ControlSnapshot,
  operationIDs: Array<string>,
): Pick<ControlChanges, 'deleteOperations'> {
  return { deleteOperations: operationIDs }
}

export function controlSettled(snapshot: ControlSnapshot): boolean {
  return (
    snapshot.commitOnce === null &&
    snapshot.operations.length === 0 &&
    snapshot.rejoin === null &&
    snapshot.outcomes.length === 0 &&
    snapshot.welcomes.length === 0
  )
}

/** The host co-commits this reset with the joined state and a cleared anchor slot. */
export function readmissionChanges(snapshot: ControlSnapshot): ControlChanges {
  const at = Date.now()
  const closure = closeControlBuild(snapshot, { kind: 'unknown' }, at, crypto.randomUUID())
  const outcomes: Array<Outcome> = snapshot.operations.map(({ id }) => ({
    id,
    opID: id,
    at,
    kind: 'unknown',
  }))
  if (snapshot.rejoin != null && snapshot.rejoin.stage !== 'refused') {
    outcomes.push({ id: snapshot.rejoin.id, opID: null, at, kind: 'unknown' })
  }
  let newestResponseEpoch = 0
  for (const { epoch } of snapshot.responses) {
    newestResponseEpoch = Math.max(newestResponseEpoch, epoch)
  }
  return {
    ...closure,
    ...deleteOperationChanges(
      snapshot,
      snapshot.operations.map(({ id }) => id),
    ),
    deleteRejoin: true,
    putOutcomes: [...(closure.putOutcomes ?? []), ...outcomes],
    deleteAppliedBelow: Number.MAX_SAFE_INTEGER + 1,
    deleteResponsesBelow: newestResponseEpoch + 1,
    cursor: null,
    strand: null,
  }
}

/** The sole writer must remain paused until the ambiguous write has been read back. */
export async function applyResolved(
  store: ControlStore,
  changes: ControlChanges,
  mutationID: string,
  sleep?: (delay: number) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  try {
    await store.apply(changes, mutationID)
    return
  } catch (error) {
    if (
      !(error instanceof StorageOutcomeUnknownError) &&
      !(error instanceof Error && error.name === 'StorageOutcomeUnknownError')
    )
      throw error
  }
  await resolveControlMutation(store, mutationID, sleep, signal)
}

/** Read completion proof without repeating the state-changing transaction. */
export async function resolveControlMutation(
  store: ControlStore,
  mutationID: string,
  sleep?: (delay: number) => Promise<void>,
  signal?: AbortSignal,
): Promise<void> {
  let delay = 100
  for (;;) {
    throwIfAborted(signal)
    let last: string | null
    try {
      last = await abortable(store.lastMutation(), signal)
    } catch (error) {
      throwIfAborted(signal)
      if (
        error instanceof PeerDisposedError ||
        (error instanceof Error && error.name === 'PeerDisposedError')
      )
        throw error
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await abortable(
          sleep?.(delay) ??
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, delay)
            }),
          signal,
        )
      } finally {
        if (timer != null) clearTimeout(timer)
      }
      delay = getRetryDelay(
        {
          maxAttempts: 1,
          backoff: { initialMs: delay, multiplier: 2, maxMs: 15_000, jitter: false },
        },
        2,
      )
      continue
    }
    if (last !== mutationID) throw new ControlWriteNotCommittedError()
    return
  }
}

async function abortable<TValue>(promise: Promise<TValue>, signal?: AbortSignal): Promise<TValue> {
  if (signal == null) return await promise
  let onAbort!: () => void
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(getAbortReason(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
  })
  try {
    return await Promise.race([promise, aborted])
  } finally {
    signal.removeEventListener('abort', onAbort)
  }
}

export function pruneWindow(
  snapshot: Pick<ControlSnapshot, 'applied' | 'responses'>,
  newestEpoch: number,
): ControlChanges {
  const oldestEpoch = newestEpoch - 63
  const changes: ControlChanges = {}
  if (snapshot.applied.some((row) => row.epoch < oldestEpoch)) {
    changes.deleteAppliedBelow = oldestEpoch
  }
  if (snapshot.responses.some((row) => row.epoch < oldestEpoch)) {
    changes.deleteResponsesBelow = oldestEpoch
  }
  return changes
}
