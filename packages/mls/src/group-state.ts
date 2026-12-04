import type { CryptoProvider } from '@kokuin/crypto'

import type { MemberCredential } from './credential.js'
import { decodeEnvelope, encodeEnvelope } from './engine/codec.js'
import { handleInternals } from './engine/handle-internals.js'
import { mergeReceiveEngineState } from './engine/persistence.js'
import type { EngineCheckpoint } from './engine/state.js'
import { stateCiphersuiteName, stateSummary } from './engine/state-access.js'
import { GroupStateMismatchError } from './errors.js'
import { resolveMlsContext } from './group-context.js'
import { createGroupHandle, type GroupHandle } from './group-handle.js'
import type { VerifiedLedgerEntry } from './ledger.js'

/** A GroupHandle's persisted form: opaque EngineState bytes, credential and ledger as JSON. */
export type SerializedGroupState = {
  mlsState: Uint8Array
  credential: string
  epoch: number
  /** Ledger tokens, JSON-encoded. */
  ledgerEntries: string
}

export type GroupStateSummary = {
  groupID: Uint8Array
  epoch: bigint
  treeHash: Uint8Array
}

export function readGroupStateSummary(serialized: SerializedGroupState): GroupStateSummary {
  const state = decodeState(serialized.mlsState)
  checkSerializedEpoch(serialized, state)
  return stateSummary(state.state)
}

export type DeserializedGroupState = {
  credential: MemberCredential
  ledgerEntries: Array<string>
}

/**
 * Fetch ledger entry bodies a handle lacks, by content id. The answer is untrusted: only tokens
 * whose digest matches and whose signature verifies are kept. Pass none to let
 * `MissingLedgerEntriesError` surface instead of an empty answer.
 */
export type LedgerEntryResolver = (ids: Array<string>) => Promise<Array<string>>

/** Synchronous, so it can only collect: store writes must run after `processMessage` returns. */
export type LedgerEntrySink = (entries: Array<VerifiedLedgerEntry>) => void

export type RestoreGroupStateParams = {
  crypto?: CryptoProvider
  yield?: boolean
  serialized: SerializedGroupState
  /** Supplied only while the restored handle applies a commit, from that commit's frame. */
  resolveLedgerEntries?: LedgerEntryResolver
  onLedgerEntries?: LedgerEntrySink
}

export function serializeGroupState(group: GroupHandle): SerializedGroupState {
  return {
    mlsState: encodeEnvelope(handleInternals(group).checkpoint()),
    credential: JSON.stringify(group.credential),
    epoch: Number(group.epoch),
    // Tokens are the ledger's only export form: a restored handle refolds its roster from them.
    ledgerEntries: JSON.stringify(group.ledgerTokens),
  }
}

/**
 * Fold same-member receive ratchets and reservation evidence into a durable state.
 * The credential and ledger pass through as the durable side stored them.
 * Throws GroupStateMismatchError for different groups, epochs, tree hashes or members,
 * or a reservation ahead of its own ratchet. A consumed reservation never reverts.
 */
export function mergeReceiveState(
  durable: SerializedGroupState,
  volatile: Uint8Array,
): SerializedGroupState {
  const state = decodeState(durable.mlsState)
  checkSerializedEpoch(durable, state)
  const source = decodeState(volatile)
  mergeReceiveEngineState(state, source)
  return {
    ...durable,
    mlsState: encodeEnvelope(state),
    epoch: Number(stateSummary(state.state).epoch),
  }
}

export function deserializeGroupState(serialized: SerializedGroupState): DeserializedGroupState {
  const state = decodeState(serialized.mlsState)
  checkSerializedEpoch(serialized, state)
  return deserializeColumns(serialized)
}

function deserializeColumns(serialized: SerializedGroupState): DeserializedGroupState {
  // An empty column (no entry enacted yet) folds to the anchor-seeded roster.
  const ledgerEntries = parseLedgerEntries(
    serialized.ledgerEntries === '' ? [] : (JSON.parse(serialized.ledgerEntries) as unknown),
  )
  return { credential: JSON.parse(serialized.credential) as MemberCredential, ledgerEntries }
}

export async function restoreGroupState(params: RestoreGroupStateParams): Promise<GroupHandle> {
  const checkpoint = decodeState(params.serialized.mlsState)
  checkSerializedEpoch(params.serialized, checkpoint)
  const { credential, ledgerEntries } = deserializeColumns(params.serialized)
  const group = await createGroupHandle({
    yield: params.yield,
    ...checkpoint,
    context: await resolveMlsContext({
      crypto: params.crypto,
      ciphersuiteName: stateCiphersuiteName(checkpoint.state),
    }),
    credential,
    crypto: params.crypto,
    ...(params.resolveLedgerEntries != null
      ? { resolveLedgerEntries: params.resolveLedgerEntries }
      : {}),
    ...(params.onLedgerEntries != null ? { onLedgerEntries: params.onLedgerEntries } : {}),
  })
  await group.applyLedgerEntries(ledgerEntries, params)
  return group
}

function decodeState(encoded: Uint8Array): EngineCheckpoint {
  const state = decodeEnvelope(encoded)
  if (state == null) throw new Error('Could not decode ClientState')
  return state
}

function parseLedgerEntries(value: unknown): Array<string> {
  if (!Array.isArray(value) || value.some((token) => typeof token !== 'string'))
    throw new Error('Could not decode persisted control-ledger tokens')
  return value as Array<string>
}

function checkSerializedEpoch(serialized: SerializedGroupState, state: EngineCheckpoint): void {
  if (
    !Number.isSafeInteger(serialized.epoch) ||
    BigInt(serialized.epoch) !== stateSummary(state.state).epoch
  ) {
    throw new GroupStateMismatchError('serializedEpoch')
  }
}
