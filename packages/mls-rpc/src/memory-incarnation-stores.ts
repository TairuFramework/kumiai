import {
  type AppDrainExemption,
  type AppDrainNotice,
  applyChanges,
  type CommitOnceWriteContext,
  type ControlChanges,
  type ControlSnapshot,
  compareLogPositions,
  forkEventID,
  isAppLogPosition,
} from '@kumiai/rpc'

import {
  incrementOthersSeenBy,
  installedBranchMetadata,
  recordOwnBranchMessage,
} from './branch-history.js'
import { createUnlockedCheckpointStore } from './checkpoint-store.js'
import { consumeAppHoldClear } from './clear-hold.js'
import { controlBuildContexts } from './control-write-context.js'
import {
  assertMemoryWrite,
  createUnlockedGroupStateStores,
  memoryCallback,
  memoryOpen,
  memoryOperation,
  memoryReadAdmitted,
  memoryRequired,
  memorySeal,
  memoryStateWriter,
  memoryTransactionEntry,
} from './memory-group-state.js'
import type { OwnerEntry } from './owner-queue.js'
import {
  decodeStoredValue,
  encodeStoredValue,
  physicalRecordKey,
  topicLocator,
} from './persistence-codec.js'
import {
  DisplacedGroupHandleError,
  GroupStateConflictError,
  OutboxReplacementError,
} from './persistence-errors.js'
import type {
  AppOutboxEntry,
  AppPoisonRecord,
  AppSettlementObligation,
  AppStatusEvent,
  AtRestCodec,
  GroupKey,
  GroupStores,
  IncarnationStores,
  MemoryTransaction,
  PendingAppFrame,
  PersistenceEvent,
} from './persistence-types.js'
import { recoveryCompletionContexts } from './recovery-completion-context.js'
import { forkRequestAssociation, saveRecoveryRequestRecord } from './recovery-request-keys.js'

export type GroupOwnerMarker = { revision: number; mutationID: string }

export function copyStoredValue<TValue>(value: TValue): TValue {
  return decodeStoredValue(encodeStoredValue(value)) as TValue
}

export function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.length !== right.length) return false
  // A plain loop: sealed-row comparisons sit on every transition's hot path.
  for (let index = 0; index < left.length; index++) if (left[index] !== right[index]) return false
  return true
}

export function sameStoredValue(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true
  if (left instanceof Uint8Array && right instanceof Uint8Array) return sameBytes(left, right)
  if (Array.isArray(left) && Array.isArray(right))
    return (
      left.length === right.length &&
      left.every((value, index) => sameStoredValue(value, right[index]))
    )
  if (left instanceof Map && right instanceof Map) return sameStoredValue([...left], [...right])
  if (left === null || right === null || typeof left !== 'object' || typeof right !== 'object')
    return false
  const a = Object.entries(left)
  const b = Object.entries(right)
  return (
    a.length === b.length &&
    a.every(
      ([key, value]) =>
        Object.hasOwn(right, key) && sameStoredValue(value, Reflect.get(right, key)),
    )
  )
}

export function memoryRecordTable<TValue>(params: {
  tx: MemoryTransaction
  key: { groupID: string; incarnation: number | null }
  namespace: string
  atRest: AtRestCodec
  requiredOpen?: boolean
}) {
  const { tx, key, namespace, atRest } = params
  if (tx.groupID !== key.groupID) throw new GroupStateConflictError('Transaction group mismatch')
  const address = (recordID: string) => ({ ...key, namespace, recordID })
  const map = () => {
    const rows = tx.rows[namespace]
    if (rows === undefined) throw new GroupStateConflictError('Missing transaction namespace')
    return rows
  }
  const table = {
    async load(recordID: string): Promise<TValue | null> {
      const location = address(recordID)
      const id = physicalRecordKey(location)
      const value = await memoryRequired(
        tx,
        async () => {
          const rows = map()
          memoryReadAdmitted(tx, params.requiredOpen)
          const bytes = rows.get(id)
          if (bytes === undefined) return null
          if (!(bytes instanceof Uint8Array))
            throw new GroupStateConflictError('Unreadable sealed row')
          return (await memoryOpen(tx, atRest, location, bytes)) as TValue
        },
        params.requiredOpen,
      )
      map().has(id)
      return value
    },
    async save(recordID: string, value: TValue): Promise<void> {
      const location = address(recordID)
      const bytes = await memorySeal(tx, atRest, location, value)
      map().set(physicalRecordKey(location), bytes)
    },
    remove(recordID: string): boolean {
      const id = physicalRecordKey(address(recordID))
      return map().has(id) ? map().delete(id) : false
    },
    ids(): Array<string> {
      const ids: Array<string> = []
      for (const id of map().keys()) {
        const locator: unknown = JSON.parse(id)
        if (
          Array.isArray(locator) &&
          locator[0] === key.groupID &&
          locator[1] === key.incarnation &&
          typeof locator[2] === 'string'
        )
          ids.push(locator[2])
      }
      return ids
    },
    async list(): Promise<Array<TValue>> {
      const values: Array<TValue> = []
      for (const id of table.ids()) {
        const value = await table.load(id)
        if (value !== null) values.push(value)
      }
      return values
    },
  }
  return table
}

export function groupOwnerKey(groupID: string): string {
  return physicalRecordKey({
    groupID,
    incarnation: null,
    namespace: 'group-owner',
    recordID: 'current',
  })
}

export function groupMutationID(tx: MemoryTransaction, groupID: string): string {
  const value = tx.rows['group-owner']?.get(groupOwnerKey(groupID)) as GroupOwnerMarker | undefined
  if (value === undefined) throw new GroupStateConflictError('Missing group mutation owner')
  return value.mutationID
}

export function statusEventID(
  mutationID: string,
  seq: number,
  kind: AppStatusEvent['kind'],
): string {
  return JSON.stringify([mutationID, seq, kind])
}

export type ControlRecord = { snapshot: ControlSnapshot; mutationID: string }

export const emptyControl = (): ControlSnapshot => ({
  schemaVersion: 1,
  commitOnce: null,
  spentSource: null,
  controlHold: null,
  forkHalt: null,
  recoveryUnavailable: null,
  strand: null,
  operations: [],
  rejoin: null,
  forkRecoveryAttempt: null,
  recoveryEpochFloor: null,
  settledRejoins: [],
  outcomes: [],
  welcomes: [],
  applied: [],
  responses: [],
  cursor: null,
})

export function copyControlChanges(changes: ControlChanges, key: GroupKey): ControlChanges {
  const { forkHalt, recoveryUnavailable, clearAppHold, ...ordinary } = changes
  // Materialize safety before an own-property clone can erase supplied fields.
  const safety = applyChanges(
    emptyControl(),
    {
      ...('forkHalt' in changes ? { forkHalt } : {}),
      ...('recoveryUnavailable' in changes ? { recoveryUnavailable } : {}),
    },
    null,
    key,
  )
  return {
    ...copyStoredValue(ordinary),
    ...('clearAppHold' in changes ? { clearAppHold: copyStoredValue(clearAppHold) } : {}),
    ...(safety.forkHalt === null ? {} : { forkHalt: safety.forkHalt }),
    ...(safety.recoveryUnavailable === null
      ? {}
      : { recoveryUnavailable: safety.recoveryUnavailable }),
  }
}

const settlementID = (seq: number) => JSON.stringify(['settlement', seq])
const eventID = (id: string) => JSON.stringify(['event', id])

function laneOrder(
  left: { frame: PendingAppFrame['frame'] | AppPoisonRecord['frame'] },
  right: { frame: PendingAppFrame['frame'] | AppPoisonRecord['frame'] },
): number {
  const a = left.frame
  const b = right.frame
  const topicOrder = a.topicID < b.topicID ? -1 : a.topicID > b.topicID ? 1 : 0
  const positionOrder = compareLogPositions(a.position, b.position)
  return (
    a.incarnation - b.incarnation ||
    a.segment - b.segment ||
    topicOrder ||
    positionOrder ||
    (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
  )
}

// Only callers already holding the transaction lock use these helpers.
export function createUnlockedIncarnationStores(params: {
  tx: MemoryTransaction
  key: GroupKey
  atRest: AtRestCodec
  adoptionContext?: () => Promise<CommitOnceWriteContext | null>
  requiredOpen?: boolean
  allowRetiredCursor?: boolean
}): IncarnationStores {
  const { tx, atRest } = params
  const key = { ...params.key }
  const stateStores = createUnlockedGroupStateStores({
    tx,
    groupID: key.groupID,
    atRest,
    requiredOpen: params.requiredOpen,
  })
  const journalStores: GroupStores<MemoryTransaction> = {
    ...stateStores,
    tx,
    checkpoints: createUnlockedCheckpointStore({ tx, groupID: key.groupID, atRest }),
    incarnation: (incarnation) =>
      createUnlockedIncarnationStores({ ...params, key: { ...key, incarnation } }),
  }
  const table = <TValue>(namespace: string) =>
    memoryRecordTable<TValue>({ tx, key, namespace, atRest, requiredOpen: params.requiredOpen })
  const control = table<ControlRecord>('control')
  const anchor = table<Awaited<ReturnType<IncarnationStores['anchor']['load']>>>('anchor')
  const pending = table<PendingAppFrame>('pending')
  const poison = table<AppPoisonRecord>('poison')
  const cursor = table<{ topicID: string; position: string }>('cursor')
  const outbox = table<AppOutboxEntry>('outbox')
  const meta = table<AppSettlementObligation | PersistenceEvent>('meta')
  const exemptions = table<AppDrainExemption>('app-drain-exemption')
  const adopted = table<{ transition: string; exemptions: Array<AppDrainExemption> }>(
    'app-drain-adopted',
  )
  const done = table<{
    frameID: string
    topicID: string
    position: string
    notice?: AppDrainNotice
  }>('app-drain-done')
  const notices = memoryRecordTable<AppDrainNotice>({
    tx,
    key: { groupID: key.groupID, incarnation: null },
    namespace: 'app-drain-notice',
    atRest,
    requiredOpen: params.requiredOpen,
  })
  async function active(): Promise<void> {
    const life = await stateStores.lifetime.load()
    if (life?.activeIncarnation !== key.incarnation)
      throw new DisplacedGroupHandleError('Inactive group incarnation')
  }
  function frameKey(frame: PendingAppFrame['frame'] | AppPoisonRecord['frame']): void {
    if (frame.groupID !== key.groupID || frame.incarnation !== key.incarnation)
      throw new GroupStateConflictError('Frame identity mismatch')
    if (!isAppLogPosition(frame.position))
      throw new GroupStateConflictError('Invalid lane position')
  }
  async function putEvent(event: PersistenceEvent): Promise<void> {
    if (event.groupID !== key.groupID || event.incarnation !== key.incarnation)
      throw new GroupStateConflictError('Event identity mismatch')
    const id = eventID(event.id)
    const previous = await meta.load(id)
    if (previous !== null && !sameStoredValue(previous, event))
      throw new GroupStateConflictError('Conflicting persistence event')
    if (previous === null) await meta.save(id, event)
  }
  async function events(): Promise<Array<PersistenceEvent>> {
    const values: Array<PersistenceEvent> = []
    for (const id of meta.ids()) {
      if (JSON.parse(id)[0] !== 'event') continue
      const value = await meta.load(id)
      if (value !== null) values.push(value as PersistenceEvent)
    }
    return values
  }
  async function loadSettlement(seq: number): Promise<AppSettlementObligation | null> {
    return (await meta.load(settlementID(seq))) as AppSettlementObligation | null
  }
  async function remove(seq: number): Promise<void> {
    const entry = await outbox.load(String(seq))
    if (entry === null) return
    const obligation = await loadSettlement(seq)
    if (obligation !== null) {
      const published = (await events()).find(
        (event) =>
          event.kind === 'published' &&
          event.entry.seq === seq &&
          sameStoredValue(event.entry, entry) &&
          event.occurrence.incarnation === key.incarnation &&
          event.occurrence.position === obligation.sequenceID &&
          event.occurrence.topicID === obligation.topicID &&
          event.occurrence.segment === entry.lastAttempt?.segment &&
          entry.lastAttempt.publishID === obligation.attemptID,
      )
      if (published === undefined)
        throw new GroupStateConflictError('Certified entry requires its original occurrence')
    } else {
      const existing = (await events()).some(
        (event) =>
          (event.kind === 'failed' &&
            (event.reason === 'incarnation-abandoned' || event.reason === 'deleted') &&
            event.id === JSON.stringify([event.reason, key.groupID, key.incarnation, seq]) &&
            sameStoredValue(event.entry, entry)) ||
          ((event.kind === 'published' || event.kind === 'failed') &&
            event.entry.seq === seq &&
            event.id.startsWith(`[${JSON.stringify(groupMutationID(tx, key.groupID))},`)),
      )
      if (!existing)
        await putEvent({
          ...key,
          id: statusEventID(groupMutationID(tx, key.groupID), seq, 'failed'),
          kind: 'failed',
          reason: 'removed',
          entry,
        })
    }
    outbox.remove(String(seq))
    meta.remove(settlementID(seq))
  }
  return {
    state: stateStores.state(key.incarnation),
    control: {
      async load() {
        const snapshot = (await control.load('current'))?.snapshot ?? emptyControl()
        if (snapshot.schemaVersion !== 1)
          throw new GroupStateConflictError('Control snapshot requires migration mark')
        return {
          ...snapshot,
          forkRecoveryAttempt: snapshot.forkRecoveryAttempt ?? null,
          recoveryEpochFloor: snapshot.recoveryEpochFloor ?? null,
          settledRejoins: snapshot.settledRejoins ?? [],
        }
      },
      async apply(changes, mutationID) {
        const owned = copyControlChanges(changes, key)
        if (mutationID !== groupMutationID(tx, key.groupID))
          throw new GroupStateConflictError('Control mutation mismatch')
        const owedOnly = Object.keys(owned).every(
          (name) => name === 'deleteOutcomes' || name === 'deleteWelcomes',
        )
        const previous = (await control.load('current'))?.snapshot ?? emptyControl()
        let context: CommitOnceWriteContext | null = controlBuildContexts.get(tx) ?? null
        if ((owned.commitOnce === null || owned.spentSource === null) && context === null)
          context = (await params.adoptionContext?.()) ?? null
        if (owned.commitOnce === null && owned.spentSource != null && context === null) {
          const state = await stateStores.state(key.incarnation).load()
          if (state !== null && !state.deleted)
            context = {
              kind: 'abandon',
              source: {
                ...key,
                epoch: state.epoch,
                authenticator: state.epochAuthenticator,
              },
            }
        }
        if (owned.commitOnce != null && context === null) {
          const state = await stateStores.state(key.incarnation).load()
          if (state !== null && !state.deleted)
            context = {
              kind:
                owned.cursor !== undefined
                  ? 'cursor'
                  : owned.commitOnce?.reported === true && previous.commitOnce?.reported !== true
                    ? 'report'
                    : owned.commitOnce?.acceptedAs !== undefined &&
                        previous.commitOnce?.acceptedAs === undefined
                      ? 'ack'
                      : 'head',
              source: { ...key, epoch: state.epoch, authenticator: state.epochAuthenticator },
            }
        }
        const slotOnly = Object.keys(owned).every(
          (name) => name === 'commitOnce' || name === 'spentSource',
        )
        const completion = recoveryCompletionContexts.get(tx)
        const completing =
          completion !== undefined &&
          sameStoredValue(completion.key, key) &&
          sameStoredValue(completion.changes, owned)
        if (
          !owedOnly &&
          !completing &&
          !(slotOnly && context?.kind === 'retirement' && sameStoredValue(context.key, key))
        )
          await active()
        let snapshot: ControlSnapshot
        if (completing && completion.abandonForkRecovery === true) {
          if (Object.keys(owned).length !== 0 || completion.forkRecovery?.attempt !== null)
            throw new GroupStateConflictError('Fork intent abandonment permits no other changes')
          // Abandonment must not normalise unrelated legacy control rows.
          snapshot = { ...copyStoredValue(previous), forkRecoveryAttempt: null }
        } else {
          const appHoldClear = consumeAppHoldClear({
            tx,
            key,
            changes: owned,
            halt: previous.forkHalt,
            mutationID,
            records: 'clearAppHold' in owned ? await stateStores.checkpoints.list() : [],
          })
          snapshot = applyChanges(
            previous,
            owned,
            context,
            key,
            completing ? completion.forkRecovery : undefined,
            appHoldClear,
          )
        }
        if (previous.forkHalt === null && snapshot.forkHalt !== null) {
          // The stable event ID replays the current incident. Earlier evidence remains in history.
          const existing = await meta.load(eventID(forkEventID(key)))
          if (
            existing !== null &&
            'kind' in existing &&
            existing.kind === 'group:fork' &&
            (await stateStores.checkpoints.list()).some(
              (row) =>
                row.kind === 'hold-history' &&
                sameStoredValue(row.key, key) &&
                sameStoredValue(row.halt, existing.halt),
            )
          )
            meta.remove(eventID(existing.id))
          await putEvent({
            ...key,
            id: forkEventID(key),
            kind: 'group:fork',
            halt: snapshot.forkHalt,
          })
        }
        if (previous.recoveryUnavailable === null && snapshot.recoveryUnavailable !== null)
          await putEvent(snapshot.recoveryUnavailable)
        if (!sameStoredValue(previous.rejoin, snapshot.rejoin))
          await saveRecoveryRequestRecord({
            tx,
            key,
            atRest,
            previous: previous.rejoin,
            next: snapshot.rejoin,
          })
        if (!sameStoredValue(previous.forkRecoveryAttempt, snapshot.forkRecoveryAttempt))
          await saveRecoveryRequestRecord({
            tx,
            key,
            atRest,
            previous: forkRequestAssociation(previous.forkRecoveryAttempt),
            next: forkRequestAssociation(snapshot.forkRecoveryAttempt),
            slot: 'fork',
          })
        await control.save('current', { snapshot, mutationID })
      },
    },
    anchor: {
      async load() {
        return await anchor.load('current')
      },
      async save(slot) {
        const owned = copyStoredValue(slot)
        await active()
        if (owned === null) anchor.remove('current')
        else await anchor.save('current', owned)
      },
    },
    pending: {
      async recordGiveUp(notice) {
        const owned = copyStoredValue(notice)
        const exemption = owned.exemption
        await active()
        if (
          owned.id !== exemption.id ||
          !sameStoredValue(exemption.key, key) ||
          exemption.scope.kind !== 'source' ||
          !sameStoredValue(exemption.scope.key, key) ||
          (exemption.cause !== 'replace' && exemption.cause !== 'delete') ||
          !exemption.transition
        )
          throw new GroupStateConflictError('Invalid lifecycle give-up notice')
        const previous = await notices.load(owned.id)
        if (previous !== null && !sameStoredValue(previous, owned))
          throw new GroupStateConflictError('Conflicting lifecycle give-up notice')
        if (previous === null) await notices.save(owned.id, owned)
      },
      async abandon(input) {
        const owned = copyStoredValue(input)
        const { drop } = owned
        const exemption = owned.exemption ?? owned.notice.exemption
        const rowFree = owned.exemption === undefined
        const payload: AppDrainNotice = owned.notice ?? { id: exemption.id, exemption }
        await active()
        if (
          !sameStoredValue(exemption.key, key) ||
          (exemption.scope.kind === 'source' && !sameStoredValue(exemption.scope.key, key))
        )
          throw new DisplacedGroupHandleError('Exemption source key mismatch')
        if (
          (rowFree && (drop === undefined || exemption.cause !== 'drop-frame')) ||
          (drop !== undefined) !== (exemption.cause === 'drop-frame') ||
          (drop !== undefined &&
            (exemption.scope.kind !== 'occurrence' ||
              exemption.scope.frameID !== drop.frameID ||
              exemption.scope.topicID !== drop.topicID ||
              exemption.scope.position !== drop.position))
        )
          throw new GroupStateConflictError('Drop must match its drop-frame exemption')
        const previous = await exemptions.load(exemption.id)
        const notice = await notices.load(exemption.id)
        if (
          (previous !== null && !sameStoredValue(previous, exemption)) ||
          (notice !== null && !sameStoredValue(notice.exemption, exemption))
        )
          throw new GroupStateConflictError('Conflicting app drain exemption')
        if (rowFree && (payload.id !== exemption.id || exemption.transition !== null))
          throw new GroupStateConflictError('Invalid drop notice')
        const receipts = (await done.list()).flatMap((row) =>
          row.notice === undefined ? [] : [row.notice],
        )
        const receipt = receipts.find((row) => row.id === exemption.id)
        if (receipt !== undefined) {
          if (!sameStoredValue(receipt, payload))
            throw new GroupStateConflictError('Conflicting app drain exemption')
          return false
        }
        const consumed =
          exemption.transition === null ? null : await adopted.load(exemption.transition)
        if (consumed !== null) {
          if (!consumed.exemptions.some((row) => sameStoredValue(row, exemption)))
            throw new GroupStateConflictError('Conflicting app drain exemption')
          return false
        }
        // A surviving notice also covers decisions consumed before transition tombstones existed.
        if (previous !== null || notice !== null) return false
        if (
          (await adopted.list()).some((row) =>
            row.exemptions.some((old) => old.id === exemption.id),
          )
        )
          throw new GroupStateConflictError('Conflicting app drain exemption')
        const saved = await control.load('current')
        if (saved?.snapshot.applied.some((row) => row.digest === exemption.transition))
          throw new GroupStateConflictError('App drain transition already adopted')
        if (drop !== undefined && !isAppLogPosition(drop.position))
          throw new GroupStateConflictError('Invalid drop position')
        if (drop !== undefined) {
          const earlier = [...(await pending.list()), ...(await poison.list())].some(
            (row) =>
              row.frame.topicID === drop.topicID &&
              compareLogPositions(row.frame.position, drop.position) < 0,
          )
          if (earlier)
            throw new GroupStateConflictError('Drop would skip earlier application records')
        }
        if (!rowFree && owned.exemption !== undefined)
          await exemptions.save(exemption.id, owned.exemption)
        if (notice === null && previous === null) await notices.save(exemption.id, payload)
        if (drop !== undefined) {
          const doneID = JSON.stringify([drop.topicID, drop.position, drop.frameID])
          await done.save(doneID, { ...drop, ...(rowFree ? { notice: payload } : {}) })
          for (const table of [pending, poison]) {
            const row = await table.load(drop.frameID)
            if (row?.frame.topicID === drop.topicID && row.frame.position === drop.position)
              table.remove(drop.frameID)
          }
          const locator = await topicLocator(drop.topicID)
          const covered = await cursor.load(locator)
          if (covered === null || compareLogPositions(covered.position, drop.position) < 0)
            await cursor.save(locator, { topicID: drop.topicID, position: drop.position })
        }
        return true
      },
      async exemptions(source) {
        if (!sameStoredValue(source, key))
          throw new DisplacedGroupHandleError('Exemption source key mismatch')
        return await exemptions.list()
      },
      async listAppDrainNotices() {
        return await notices.list()
      },
      async ackAppDrainNotice(id) {
        notices.remove(id)
      },
      async adoptTransition(transition) {
        const removed = (await exemptions.list()).filter((row) => row.transition === transition)
        if (removed.length === 0) return
        for (const row of removed) exemptions.remove(row.id)
        await adopted.save(transition, { transition, exemptions: removed })
      },
      async done(frame) {
        return await done.load(JSON.stringify([frame.topicID, frame.position, frame.id]))
      },
      async list() {
        return (await pending.list()).sort(laneOrder)
      },
      async put(records) {
        const owned = copyStoredValue(records)
        await active()
        const state = await stateStores.state(key.incarnation).load()
        const accepted = new Map<number, number>()
        for (const record of owned) {
          frameKey(record.frame)
          const previous = await pending.load(record.frame.id)
          const position = await cursor.load(await topicLocator(record.frame.topicID))
          if (
            position !== null &&
            compareLogPositions(position.position, record.frame.position) >= 0
          )
            continue
          if (previous !== null) continue
          await pending.save(record.frame.id, record)
          if (state !== null && !state.deleted && record.senderDID !== state.credential.id)
            accepted.set(record.epoch, (accepted.get(record.epoch) ?? 0) + 1)
        }
        for (const [epoch, count] of accepted) {
          const branch = await installedBranchMetadata(journalStores.checkpoints, key, epoch)
          if (branch !== null) await incrementOthersSeenBy(journalStores, { key, ...branch }, count)
        }
      },
      async poison(records) {
        const owned = copyStoredValue(records)
        for (const record of owned) {
          frameKey(record.frame)
          await poison.save(record.frame.id, record)
        }
      },
      async listPoison() {
        return (await poison.list()).sort(laneOrder)
      },
      async complete(ids) {
        for (const id of [...ids]) {
          pending.remove(id)
          poison.remove(id)
        }
      },
    },
    cursor: {
      async load(topicID) {
        const value = await cursor.load(await topicLocator(topicID))
        if (value !== null && value.topicID !== topicID)
          throw new GroupStateConflictError('Cursor topic mismatch')
        return value?.position ?? null
      },
      async save(topicID, position) {
        if (params.allowRetiredCursor) {
          const life = await stateStores.lifetime.load()
          if (life === null || key.incarnation < 1 || key.incarnation > life.latestIncarnation)
            throw new DisplacedGroupHandleError('Unknown completion incarnation')
        } else await active()
        await cursor.save(await topicLocator(topicID), { topicID, position })
      },
      async clear() {
        for (const id of cursor.ids()) cursor.remove(id)
      },
    },
    outbox: {
      async list() {
        return (await outbox.list()).sort((a, b) => a.seq - b.seq)
      },
      async put(entries) {
        const owned = copyStoredValue(entries)
        await active()
        for (const entry of owned) {
          if (!Number.isSafeInteger(entry.seq) || entry.seq < 0)
            throw new GroupStateConflictError('Invalid outbox sequence')
          if (entry.lastAttempt !== null && entry.lastAttempt.incarnation !== key.incarnation)
            throw new GroupStateConflictError('Attempt incarnation mismatch')
          const previous = await outbox.load(String(entry.seq))
          if (previous !== null) {
            if (
              previous.protocol !== entry.protocol ||
              previous.prc !== entry.prc ||
              !sameStoredValue(previous.data, entry.data)
            )
              throw new OutboxReplacementError('Immutable outbox data changed')
            if ((await loadSettlement(entry.seq)) !== null && !sameStoredValue(previous, entry))
              throw new GroupStateConflictError('Obligated entry cannot change')
          }
          if (!sameStoredValue(previous, entry)) await outbox.save(String(entry.seq), entry)
          if (entry.lastAttempt !== null) {
            const branch = await installedBranchMetadata(
              journalStores.checkpoints,
              key,
              entry.lastAttempt.epoch,
            )
            if (branch !== null)
              await recordOwnBranchMessage(journalStores, {
                key,
                message: { id: entry.lastAttempt.publishID, ...branch },
              })
          }
        }
      },
      async remove(seqs) {
        for (const seq of [...seqs]) await remove(seq)
      },
      async clear() {
        for (const entry of await outbox.list()) await remove(entry.seq)
      },
    },
    meta: {
      loadSettlement,
      async putSettlement(seq, value) {
        const owned = copyStoredValue(value)
        const previous = await loadSettlement(seq)
        if (owned === null) {
          if (previous !== null && (await outbox.load(String(seq))) !== null)
            throw new GroupStateConflictError('Certified settlement cannot be discarded')
          meta.remove(settlementID(seq))
        } else {
          if (previous !== null && !sameStoredValue(previous, owned))
            throw new GroupStateConflictError('Conflicting settlement')
          if (previous === null) await meta.save(settlementID(seq), owned)
        }
      },
      events,
      async putEvents(values) {
        for (const event of copyStoredValue(values)) await putEvent(event)
      },
      async ackEvent(id) {
        meta.remove(eventID(id))
      },
    },
    async clearTransport() {
      const previous = await control.load('current')
      if (previous?.snapshot.commitOnce != null)
        throw new GroupStateConflictError('Live control build prevents transport clearing')
      if (pending.ids().length !== 0)
        throw new GroupStateConflictError('Pending application records prevent transport clearing')
      for (const id of meta.ids())
        if (JSON.parse(id)[0] === 'settlement')
          throw new GroupStateConflictError('Unresolved settlement obligation')
      for (const entry of await outbox.list()) await remove(entry.seq)
      for (const rows of [anchor, pending, poison, cursor])
        for (const id of rows.ids()) rows.remove(id)
      if (previous !== null && previous.snapshot.rejoin?.stage !== 'adopted')
        await saveRecoveryRequestRecord({
          tx,
          key,
          atRest,
          previous: previous.snapshot.rejoin,
          next: null,
        })
      if (previous !== null)
        await control.save('current', {
          mutationID: previous.mutationID,
          snapshot: {
            ...emptyControl(),
            spentSource: previous.snapshot.spentSource,
            controlHold: previous.snapshot.controlHold,
            forkHalt: previous.snapshot.forkHalt,
            recoveryUnavailable: previous.snapshot.recoveryUnavailable,
            strand: previous.snapshot.strand,
            forkRecoveryAttempt: previous.snapshot.forkRecoveryAttempt ?? null,
            recoveryEpochFloor: previous.snapshot.recoveryEpochFloor ?? null,
            settledRejoins: previous.snapshot.settledRejoins ?? [],
            outcomes: previous.snapshot.outcomes,
            welcomes: previous.snapshot.welcomes,
            // Adopted recovery remains owed until explicit continuation settlement.
            rejoin: previous.snapshot.rejoin?.stage === 'adopted' ? previous.snapshot.rejoin : null,
            cursor: previous.snapshot.controlHold !== null ? previous.snapshot.cursor : null,
          },
        })
    },
  }
}

export function createIncarnationStores(
  params: Parameters<typeof createUnlockedIncarnationStores>[0],
): IncarnationStores {
  const stores = createUnlockedIncarnationStores(params)
  const { tx } = params
  const key = { ...params.key }
  const applyControl = memoryOperation(tx, stores.control.apply, 'side')
  return {
    state: {
      loadInitialIdentity: memoryOperation(tx, stores.state.loadInitialIdentity),
      loadMetadata: memoryOperation(tx, stores.state.loadMetadata),
      load: memoryOperation(tx, stores.state.load),
      save: memoryStateWriter(
        tx,
        key.incarnation,
        memoryOperation(tx, stores.state.save, 'domain'),
      ),
    },
    control: {
      load: memoryOperation(tx, stores.control.load),
      apply: async (changes, mutationID) => {
        assertMemoryWrite(tx, 'side')
        const owned = memoryCallback(tx, () => copyControlChanges(changes, key))
        await applyControl(owned, mutationID)
      },
    },
    anchor: {
      load: memoryOperation(tx, stores.anchor.load),
      save: memoryOperation(tx, stores.anchor.save, 'side'),
    },
    pending: {
      recordGiveUp: memoryOperation(tx, stores.pending.recordGiveUp, 'side'),
      abandon: memoryOperation(tx, stores.pending.abandon, 'side'),
      exemptions: memoryOperation(tx, stores.pending.exemptions),
      listAppDrainNotices: memoryOperation(tx, stores.pending.listAppDrainNotices),
      ackAppDrainNotice: memoryOperation(tx, stores.pending.ackAppDrainNotice, 'side'),
      adoptTransition: memoryOperation(tx, stores.pending.adoptTransition, 'side'),
      done: memoryOperation(tx, stores.pending.done),
      list: memoryOperation(tx, stores.pending.list),
      put: memoryOperation(tx, stores.pending.put, 'side'),
      poison: memoryOperation(tx, stores.pending.poison, 'side'),
      listPoison: memoryOperation(tx, stores.pending.listPoison),
      complete: memoryOperation(tx, stores.pending.complete, 'side'),
    },
    cursor: {
      load: memoryOperation(tx, stores.cursor.load),
      save: memoryOperation(tx, stores.cursor.save, 'side'),
      clear: memoryOperation(tx, stores.cursor.clear, 'side'),
    },
    outbox: {
      list: memoryOperation(tx, stores.outbox.list),
      put: memoryOperation(tx, stores.outbox.put, 'side'),
      remove: memoryOperation(tx, stores.outbox.remove, 'side'),
      clear: memoryOperation(tx, stores.outbox.clear, 'side'),
    },
    meta: {
      loadSettlement: memoryOperation(tx, stores.meta.loadSettlement),
      putSettlement: memoryOperation(tx, stores.meta.putSettlement, 'side'),
      events: memoryOperation(tx, stores.meta.events),
      putEvents: memoryOperation(tx, stores.meta.putEvents, 'side'),
      ackEvent: memoryOperation(tx, stores.meta.ackEvent, 'side'),
    },
    clearTransport: memoryOperation(tx, stores.clearTransport, 'side'),
  }
}

/** Separate restore writer; public failure events never authorise certified deletion. */
export function createRestoreQuarantineWriter(params: {
  tx: MemoryTransaction
  key: GroupKey
  atRest: AtRestCodec
  workID: string
  entry: OwnerEntry
}): () => Promise<Array<AppStatusEvent>> {
  const { tx, atRest, entry, workID } = params
  const key = { ...params.key }
  const attempt = entry.attempt()
  let consumed = false
  return async () => {
    attempt.assertLive()
    if (
      consumed ||
      entry.kind !== 'combined' ||
      entry.phase !== 'finalise' ||
      entry.scopes.ownerDID === null ||
      entry.scopes.groupID !== key.groupID ||
      entry.attempt() !== attempt ||
      memoryTransactionEntry(tx.rows) !== entry
    )
      throw new GroupStateConflictError('Expired restore writer')
    assertMemoryWrite(tx, 'domain')
    consumed = true
    const outbox = memoryRecordTable<AppOutboxEntry>({ tx, key, namespace: 'outbox', atRest })
    const meta = memoryRecordTable<PersistenceEvent>({ tx, key, namespace: 'meta', atRest })
    const events: Array<AppStatusEvent> = []
    for (const id of outbox.ids()) {
      const saved = await outbox.load(id)
      if (
        saved === null ||
        !Number.isSafeInteger(saved.seq) ||
        saved.seq < 0 ||
        String(saved.seq) !== id ||
        typeof saved.protocol !== 'string' ||
        typeof saved.prc !== 'string' ||
        !(saved.data instanceof Uint8Array) ||
        !['accepted', 'failed'].includes(saved.status)
      )
        throw new GroupStateConflictError('Invalid restored outbox entry')
      const event: AppStatusEvent = {
        ...key,
        id: JSON.stringify(['database-restored', workID, key.groupID, key.incarnation, saved.seq]),
        kind: 'failed',
        reason: 'database-restored',
        entry: { ...saved, status: 'failed' },
      }
      const previous = await meta.load(eventID(event.id))
      if (previous !== null && !sameStoredValue(previous, event))
        throw new GroupStateConflictError('Conflicting restore failure event')
      if (previous === null) await meta.save(eventID(event.id), event)
      outbox.remove(id)
      meta.remove(settlementID(saved.seq))
      events.push(event)
    }
    return events
  }
}
