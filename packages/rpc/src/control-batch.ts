import type { AdmissionContext } from './admission.js'
import type { AnchorSlot } from './anchor.js'
import type { ControlLogFrame, ControlValidationPort } from './control/search.js'
import type { consumeOwnOccurrence } from './control/slot.js'
import { cloneControlValue } from './control/store.js'
import type {
  AdoptionExpected,
  ControlAdoptionPort,
  ControlChanges,
  ControlSnapshot,
  GroupKey,
  PublicControlSnapshot,
} from './control/types.js'
import type { GroupCrypto, GroupMLS } from './crypto.js'

export type ReadyControlScope = {
  source: AdoptionExpected
  control(): PublicControlSnapshot
  anchor(): AnchorSlot | null
  readEpoch: GroupMLS['readEpoch']
  readCommitHeader: GroupMLS['readCommitHeader']
  rosterEntries: GroupMLS['rosterEntries']
  isLedgerComplete: GroupMLS['isLedgerComplete']
  exportSecret: GroupCrypto['exportSecret']
  validation: ControlValidationPort
  prepareCommit: GroupMLS['processCommit']
  prepareOwn: ControlAdoptionPort['adopt']
  consumeOwnOccurrence(
    frame: ControlLogFrame,
    at: number,
    mutationID: string,
    outcomeID: string,
  ): ReturnType<typeof consumeOwnOccurrence>
  stageControl(
    changes: ControlChanges,
    mutationID: string,
    skipBuild?: { retryForbidden: boolean },
  ): void
  stageAnchor(slot: AnchorSlot): void
}
export type ControlBatchBinding = {
  key: GroupKey
  run<T>(input: {
    admission?: AdmissionContext
    source: string
    signal?: AbortSignal
    prepare(scope: ReadyControlScope): Promise<T>
  }): Promise<{
    value: T
    epoch: number
    control: PublicControlSnapshot
    anchor: AnchorSlot | null
  }>
}

const bindings = new WeakMap<GroupMLS, ControlBatchBinding>()

export function bindControlBatch(mls: GroupMLS, binding: ControlBatchBinding): void {
  const existing = bindings.get(mls)
  if (existing !== undefined && existing !== binding)
    throw new Error('MLS already has a control batch binding')
  bindings.set(mls, binding)
}

export function controlBatch(mls: GroupMLS): ControlBatchBinding | undefined {
  return bindings.get(mls)
}

export function publicControlSnapshot(snapshot: ControlSnapshot): PublicControlSnapshot {
  const { commitOnce, rejoin, outcomes, ...publicRows } = snapshot
  return cloneControlValue({
    ...publicRows,
    commitOnce: commitOnce === null ? null : omitJournal(commitOnce),
    outcomes: outcomes.map((outcome) => {
      if (outcome.kind !== 'unknown' || outcome.lostCommit === undefined) return outcome
      const { lostCommit: _lostCommit, ...publicOutcome } = outcome
      return publicOutcome
    }),
    rejoin: rejoin === null ? null : publicRejoin(rejoin),
  })
}

function omitJournal<T extends { journal: Uint8Array }>(value: T): Omit<T, 'journal'> {
  const { journal: _journal, ...publicValue } = value
  return publicValue
}

function publicRejoin(
  value: NonNullable<ControlSnapshot['rejoin']>,
): PublicControlSnapshot['rejoin'] {
  const { candidate: _candidate, requestKey: _requestKey, ...publicValue } = value
  if ('format' in publicValue) {
    const { source, ...publicRows } = publicValue
    const { trust: _trust, ...publicSource } = source
    return { ...publicRows, source: publicSource }
  }
  return publicValue
}
