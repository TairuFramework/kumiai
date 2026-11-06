import type { ForkRecoveryAttempt, StoredRejoinRecord } from '@kumiai/rpc'
import { toB64U } from '@sozai/codec'

import { copyBytes } from './bytes.js'
import { type EntryReads, entryReadsAttempt } from './entry-capability.js'
import {
  memoryOperation,
  memoryTransactionEntry,
  memoryTransactionOwners,
} from './memory-group-state.js'
import { copyStoredValue, memoryRecordTable, sameStoredValue } from './memory-incarnation-stores.js'
import { decodeStoredValue } from './persistence-codec.js'
import { GroupStateConflictError } from './persistence-errors.js'
import type { AtRestCodec, GroupKey, MemoryTransaction } from './persistence-types.js'
import { RecoveryCandidateError } from './recovery-codec.js'
import { assertCryptoBinding } from './registry/source-executor.js'
import type { SourceBinding, SourceExecutor } from './registry/source-executor-types.js'

type RequestAssociation = {
  requestKey: Uint8Array
  requestID: string
  source: { key: GroupKey }
  candidate?: Uint8Array
}
type Flight = {
  executor: SourceExecutor
  binding: SourceBinding
  requestID: string
  key: Uint8Array
}
type Saved = {
  slot: string
  reference: Uint8Array
  requestID: string
  key: Uint8Array
  record: RequestAssociation
}
export type RecoveryRequestAssociation = {
  record?: RequestAssociation
}
type TrackedAssociation = RecoveryRequestAssociation & {
  executor: SourceExecutor
  binding: SourceBinding
  reference: Uint8Array
  slot: string
}
type Vault = Map<string, Flight>
const candidateAssociations = new WeakMap<Vault, Set<TrackedAssociation>>()
type KeyReads = {
  vault: Vault
  binding?: SourceBinding
  load(key: GroupKey, reference: Uint8Array): Promise<Array<Saved>>
}
const vaults = new WeakMap<object, Vault>()
const readers = new WeakMap<object, KeyReads>()
const executors = new WeakMap<SourceExecutor, Vault>()
function vault(owner: object): Vault {
  let value = vaults.get(owner)
  if (value === undefined) {
    value = new Map()
    vaults.set(owner, value)
  }
  return value
}
function keyTable(tx: MemoryTransaction, key: GroupKey, atRest: AtRestCodec) {
  return memoryRecordTable<Saved>({ tx, key, namespace: 'recovery-request', atRest })
}
const rowID = (reference: Uint8Array, slot: string) => JSON.stringify([toB64U(reference), slot])
function immutableRecord(record: RequestAssociation): Record<string, unknown> {
  const value = copyStoredValue(record) as Record<string, unknown>
  // Publication, confirmation and adoption update these fields on the same request.
  for (const field of [
    'candidate',
    'stage',
    'expectedHead',
    'position',
    'verdict',
    'refusal',
    'switchMutationID',
    'destinationKey',
  ])
    delete value[field]
  return value
}
async function savedKeys(
  table: ReturnType<typeof keyTable>,
  reference: Uint8Array,
): Promise<Array<Saved>> {
  const values: Array<Saved> = []
  for (const id of table.ids()) {
    if (JSON.parse(id)[0] !== toB64U(reference)) continue
    const row = await table.load(id)
    if (row !== null) values.push(row)
  }
  return values
}
export function bindRecoveryKeyReads(
  reads: EntryReads,
  tx: MemoryTransaction,
  atRest: AtRestCodec,
): void {
  readers.set(entryReadsAttempt(reads), {
    vault: vault(memoryTransactionOwners(tx.rows)),
    load: memoryOperation(tx, async (key: GroupKey, reference: Uint8Array) => {
      if (key.groupID !== tx.groupID)
        throw new GroupStateConflictError('Recovery key group mismatch')
      return await savedKeys(keyTable(tx, key, atRest), reference)
    }),
  })
}
export function bindRecoveryKeyScope(reads: EntryReads, binding: SourceBinding): void {
  const state = readers.get(entryReadsAttempt(reads))
  if (state === undefined) throw new GroupStateConflictError('Recovery key ownership required')
  state.binding = copyStoredValue(binding)
}
export function retainRecoveryRequest(
  reads: EntryReads,
  binding: SourceBinding,
  requestID: string,
  key: Uint8Array,
  executor: SourceExecutor,
): Uint8Array {
  const state = readers.get(entryReadsAttempt(reads))
  if (state === undefined) throw new GroupStateConflictError('Recovery key ownership required')
  const reference = crypto.getRandomValues(new Uint8Array(32))
  state.vault.set(toB64U(reference), {
    executor,
    binding: copyStoredValue(binding),
    requestID,
    key: copyBytes(key),
  })
  executors.set(executor, state.vault)
  return reference
}
export function releaseRecoveryRequest(
  executor: SourceExecutor,
  binding: SourceBinding | GroupKey,
  reference: Uint8Array,
): void {
  const map = executors.get(executor)
  const id = toB64U(reference)
  const flight = map?.get(id)
  if (
    flight !== undefined &&
    ('generation' in binding
      ? sameStoredValue(flight.binding, binding)
      : sameStoredValue(flight.binding.key, binding))
  ) {
    flight.key.fill(0)
    map?.delete(id)
  }
  reference.fill(0)
}
async function resolveRecoveryRequest(
  reads: EntryReads,
  binding: SourceBinding,
  reference: Uint8Array,
  expected: {
    requestID?: string
    candidate?: Uint8Array | Array<Uint8Array>
    record?: StoredRejoinRecord
    allowUnrecordedCandidate?: boolean
    slot?: string
    association?: RequestAssociation
  } = {},
): Promise<{ key: Uint8Array; candidate?: Uint8Array; record?: RequestAssociation }> {
  const state = readers.get(entryReadsAttempt(reads))
  if (state === undefined) throw new GroupStateConflictError('Recovery key ownership required')
  const saved = await state.load(binding.key, reference)
  if (saved.length !== 0) {
    const candidates =
      expected.candidate instanceof Uint8Array ? [expected.candidate] : expected.candidate
    const recordedCandidates = saved.filter((row) =>
      expected.slot === undefined
        ? row.slot === 'control' || row.slot.startsWith('manual:')
        : row.slot === expected.slot,
    )
    const associations =
      candidates === undefined
        ? saved
        : recordedCandidates.length !== 0
          ? recordedCandidates
          : saved.filter(
              (row) =>
                row.slot === 'fork' && (expected.slot === undefined || expected.slot === 'control'),
            )
    const association = associations.find(
      (row) =>
        sameStoredValue(row.reference, reference) &&
        sameStoredValue(row.record.source.key, binding.key) &&
        (expected.requestID === undefined || row.requestID === expected.requestID) &&
        (expected.record === undefined || sameStoredValue(row.record, expected.record)) &&
        (expected.association === undefined ||
          sameStoredValue(immutableRecord(row.record), immutableRecord(expected.association))) &&
        (candidates === undefined ||
          candidates.some((candidate) => sameStoredValue(row.record.candidate, candidate)) ||
          (expected.allowUnrecordedCandidate === true && row.slot === 'fork')),
    )
    if (association === undefined)
      throw new RecoveryCandidateError('Recovery request association mismatch')
    return {
      key: copyBytes(association.key),
      record:
        association.record.candidate === undefined
          ? undefined
          : copyStoredValue(association.record),
      candidate:
        association.record.candidate === undefined
          ? undefined
          : copyBytes(association.record.candidate),
    }
  }
  if (expected.record !== undefined || expected.association !== undefined)
    throw new RecoveryCandidateError('Recovery request record is absent')
  const flight = state.vault.get(toB64U(reference))
  if (
    flight === undefined ||
    !sameStoredValue(flight.binding, binding) ||
    (expected.requestID !== undefined && flight.requestID !== expected.requestID)
  )
    throw new RecoveryCandidateError('Recovery request reference is unavailable')
  return { key: copyBytes(flight.key) }
}
export async function recoveryRequestKey(
  ...args: Parameters<typeof resolveRecoveryRequest>
): Promise<Uint8Array> {
  return (await resolveRecoveryRequest(...args)).key
}
// A nested operation owns its temporary reference without consuming its caller's request.
export async function borrowRecoveryRequest(
  reads: EntryReads,
  binding: SourceBinding,
  requestID: string,
  reference: Uint8Array,
  executor: SourceExecutor,
): Promise<Uint8Array> {
  const key = await recoveryRequestKey(reads, binding, reference, { requestID })
  try {
    return retainRecoveryRequest(reads, binding, requestID, key, executor)
  } finally {
    key.fill(0)
  }
}
export async function recoveryCandidateRequestKey(
  reads: EntryReads,
  binding: SourceBinding,
  reference: Uint8Array,
  candidates: Array<Uint8Array>,
  slot: string,
  expected: { association?: RequestAssociation; allowUnrecordedCandidate?: boolean } = {},
) {
  return await resolveRecoveryRequest(reads, binding, reference, {
    candidate: candidates,
    allowUnrecordedCandidate: expected.allowUnrecordedCandidate ?? true,
    slot,
    association: expected.association,
  })
}
// Live candidates retain the first proven committed association, before another entry can replace it.
export function trackRecoveryCandidateRecord(
  reads: EntryReads,
  binding: SourceBinding,
  reference: Uint8Array,
  slot: string,
  executor: SourceExecutor,
  record?: RequestAssociation,
): RecoveryRequestAssociation {
  const state = readers.get(entryReadsAttempt(reads))
  if (state === undefined) throw new GroupStateConflictError('Recovery key ownership required')
  const association: TrackedAssociation = {
    executor,
    binding: copyStoredValue(binding),
    reference: copyBytes(reference),
    slot,
    record: copyStoredValue(record),
  }
  if (association.record === undefined) {
    const tracked = candidateAssociations.get(state.vault) ?? new Set<TrackedAssociation>()
    tracked.add(association)
    candidateAssociations.set(state.vault, tracked)
  }
  executors.set(executor, state.vault)
  return association
}
export async function recoveryRecordKey(
  reads: EntryReads,
  record: StoredRejoinRecord,
): Promise<Uint8Array> {
  const binding = readers.get(entryReadsAttempt(reads))?.binding
  if (binding === undefined || !sameStoredValue(binding.key, record.source.key))
    throw new GroupStateConflictError('Recovery source binding required')
  return await recoveryRequestKey(reads, binding, record.requestKey, { record })
}
export async function recoveryReplyKey(
  reads: EntryReads,
  key: GroupKey,
  reply: { requestKey: Uint8Array; requestID: string },
): Promise<Uint8Array> {
  const binding = readers.get(entryReadsAttempt(reads))?.binding
  if (binding === undefined || !sameStoredValue(binding.key, key))
    throw new GroupStateConflictError('Recovery source binding required')
  return await recoveryRequestKey(reads, binding, reply.requestKey, { requestID: reply.requestID })
}
// Retirement removes the sealed row without opening it, including source-free completion.
export async function saveRecoveryRequestRecord(params: {
  tx: MemoryTransaction
  key: GroupKey
  atRest: AtRestCodec
  previous: RequestAssociation | null
  next: RequestAssociation | null
  slot?: string
}): Promise<void> {
  const { tx, key, atRest, previous, next } = params
  // Standalone unregistered stores have no managed authority or reference representation.
  if (memoryTransactionEntry(tx.rows) === undefined) return
  const slot = params.slot ?? 'control'
  const table = keyTable(tx, key, atRest)
  if (next !== null) {
    const id = toB64U(next.requestKey)
    const saved = (await savedKeys(table, next.requestKey)).find(
      (row) => row.requestID === next.requestID && sameStoredValue(row.record.source.key, key),
    )
    const map = vault(memoryTransactionOwners(tx.rows))
    const flight = map.get(id)
    if (
      saved === undefined &&
      (flight === undefined ||
        !sameStoredValue(flight.binding.key, key) ||
        flight.requestID !== next.requestID)
    )
      throw new GroupStateConflictError('Recovery record requires its private request key')
    if (saved === undefined && flight !== undefined)
      assertCryptoBinding(flight.executor, flight.binding)
    await table.save(rowID(next.requestKey, slot), {
      slot,
      reference: copyBytes(next.requestKey),
      requestID: next.requestID,
      key: copyBytes(saved?.key ?? (flight as Flight).key),
      record: copyStoredValue(next),
    })
    tx.onCommit(() => {
      if (next.candidate !== undefined) {
        for (const association of candidateAssociations.get(map) ?? []) {
          if (
            association.record === undefined &&
            association.slot === slot &&
            sameStoredValue(association.binding.key, key) &&
            sameStoredValue(association.reference, next.requestKey)
          ) {
            association.record = copyStoredValue(next)
            candidateAssociations.get(map)?.delete(association)
          }
        }
      }
      const current = map.get(id)
      current?.key.fill(0)
      map.delete(id)
    })
  }
  if (
    previous !== null &&
    (next === null || !sameStoredValue(previous.requestKey, next.requestKey))
  )
    table.remove(rowID(previous.requestKey, slot))
}

export function forkRequestAssociation(
  attempt: ForkRecoveryAttempt | null | undefined,
): RequestAssociation | null {
  if (attempt == null) return null
  const evidence = decodeStoredValue(attempt.forkRecovery.evidence) as {
    requestKey: Uint8Array
    requestID: string
  }
  if (!(evidence.requestKey instanceof Uint8Array) || typeof evidence.requestID !== 'string')
    throw new GroupStateConflictError('Invalid fork request association')
  return { ...evidence, source: { key: attempt.source } }
}

export function disposeRecoveryRequests(executor: SourceExecutor): void {
  const map = executors.get(executor)
  if (map !== undefined) {
    for (const request of map.values()) request.key.fill(0)
    map.clear()
    candidateAssociations.delete(map)
  }
  executors.delete(executor)
}
