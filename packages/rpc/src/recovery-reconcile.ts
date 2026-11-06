import { controlSafetyHeld, isHardControlHold } from './control/safety.js'
import { applyResolved } from './control/store.js'
import type { ControlSnapshot, ControlStore, GroupKey } from './control/types.js'
import type { AcceptedRejoinSettlement, CapturedRejoinRecord } from './recovery-types.js'

export function manualRecoveryBound(
  snapshot: ControlSnapshot,
  authority?: { authorisationID: string; source: GroupKey },
): boolean {
  const record = snapshot.rejoin
  return (
    authority !== undefined &&
    record !== null &&
    'format' in record &&
    record.trigger === 'manual' &&
    record.authorisationID === authority.authorisationID &&
    record.source.key.groupID === authority.source.groupID &&
    record.source.key.incarnation === authority.source.incarnation
  )
}

export function recoveryHeld(
  snapshot: ControlSnapshot,
  authority?: { authorisationID: string; source: GroupKey },
): boolean {
  if (manualRecoveryBound(snapshot, authority)) return false
  return controlSafetyHeld(snapshot) !== null || isHardControlHold(snapshot.controlHold)
}

/** Persist obligations before releasing the only durable copy of X's private state. */
export async function settleRecovery(params: {
  control: ControlStore
  releaseRecoveryRequest(requestKey: Uint8Array): void
  record: CapturedRejoinRecord
  provenance:
    | { kind: 'not-accepted'; epoch: number }
    | { kind: 'accepted-unadoptable'; epoch: number; leafDigest: string }
  mutationID: string
  recoveryEpochFloor?: number | null
  signal?: AbortSignal
  manualRecovery?: { authorisationID: string; source: GroupKey }
}): Promise<void> {
  const { control, record, provenance } = params
  const snapshot = await control.load()
  if (recoveryHeld(snapshot, params.manualRecovery)) throw new Error('Recovery settlement is held')
  if (snapshot.rejoin?.id !== record.id) return
  if (
    provenance.kind === 'not-accepted' &&
    (record.stage === 'confirmed' || record.stage === 'adopted')
  )
    throw new Error('Accepted recovery cannot be discarded')
  const common = {
    id: record.id,
    origin: { sourceKey: record.source.key, target: record.target, searchFrom: record.searchFrom },
    ledgerBefore: record.ledgerBefore,
  }
  const settlement: AcceptedRejoinSettlement =
    provenance.kind === 'not-accepted'
      ? { ...common, kind: 'not-accepted', epoch: provenance.epoch }
      : {
          ...common,
          kind: 'accepted-unadoptable',
          digest: record.digest,
          payloadDigest: record.payloadDigest,
          epochAfter: record.epochAfter,
          acceptedEpoch: provenance.epoch,
          leafDigest: provenance.leafDigest,
        }
  await applyResolved(
    control,
    {
      putSettledRejoins: [settlement],
      deleteRejoin: true,
      recoveryEpochFloor:
        params.recoveryEpochFloor === undefined ? provenance.epoch : params.recoveryEpochFloor,
    },
    params.mutationID,
    undefined,
    params.signal,
  )
  params.releaseRecoveryRequest(record.requestKey)
  record.requestKey.fill(0)
  record.candidate.fill(0)
}
