import type { CryptoProvider } from '@kokuin/crypto'
import { equalBytes } from '@sozai/bytes'

import { type ClientState, decodeClientState, encodeClientState } from './codec.js'
import type { MemberCredential } from './credential.js'
import { mergeReservations, ownHandshakeGeneration } from './engine/reservation.js'
import { GroupStateMismatchError } from './errors.js'
import { restoreGroup } from './group-create.js'
import type { GroupHandle } from './group-handle.js'
import { engineStateFor } from './group-handle.js'
import type { VerifiedLedgerEntry } from './ledger.js'
import { mergeReceiveSecretTree } from './secret-tree.js'

/** A GroupHandle's persisted form: opaque ClientState bytes, credential and ledger as JSON. */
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
  return {
    groupID: state.groupContext.groupId.slice(),
    epoch: state.groupContext.epoch,
    treeHash: state.groupContext.treeHash.slice(),
  }
}

export type DeserializedGroupState = {
  state: ClientState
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
    mlsState: encodeClientState(engineStateFor(group)),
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
  if (!equalBytes(state.groupContext.groupId, source.groupContext.groupId)) {
    throw new GroupStateMismatchError('groupID')
  }
  if (state.groupContext.epoch !== source.groupContext.epoch) {
    throw new GroupStateMismatchError('epoch')
  }
  if (!equalBytes(state.groupContext.treeHash, source.groupContext.treeHash)) {
    throw new GroupStateMismatchError('treeHash')
  }
  if (state.privatePath.leafIndex !== source.privatePath.leafIndex) {
    throw new GroupStateMismatchError('leafIndex')
  }
  const secretTree = mergeReceiveSecretTree({ target: state.secretTree, source: source.secretTree })
  const reservation = mergeReservations({
    epoch: state.groupContext.epoch,
    durable: state,
    volatile: source,
    mergedGeneration: ownHandshakeGeneration({ ...state, secretTree }),
  })
  state.secretTree = secretTree
  if (reservation === undefined) delete state.handshakeReservation
  else state.handshakeReservation = reservation
  return {
    ...durable,
    mlsState: encodeClientState(state),
    epoch: Number(state.groupContext.epoch),
  }
}

export function deserializeGroupState(serialized: SerializedGroupState): DeserializedGroupState {
  // Order matches the source: state, then ledger, then credential, so a bad row fails the same way.
  const state = decodeState(serialized.mlsState)
  checkSerializedEpoch(serialized, state)
  // An empty column (no entry enacted yet) folds to the anchor-seeded roster.
  const ledgerEntries = parseLedgerEntries(
    serialized.ledgerEntries === '' ? [] : (JSON.parse(serialized.ledgerEntries) as unknown),
  )
  return { state, credential: JSON.parse(serialized.credential) as MemberCredential, ledgerEntries }
}

export async function restoreGroupState(params: RestoreGroupStateParams): Promise<GroupHandle> {
  const { state, credential, ledgerEntries } = deserializeGroupState(params.serialized)
  return await restoreGroup({
    yield: params.yield,
    state,
    credential,
    ledgerEntries,
    options: {
      crypto: params.crypto,
      ...(params.resolveLedgerEntries != null
        ? { resolveLedgerEntries: params.resolveLedgerEntries }
        : {}),
      ...(params.onLedgerEntries != null ? { onLedgerEntries: params.onLedgerEntries } : {}),
    },
  })
}

function decodeState(encoded: Uint8Array): ClientState {
  const state = decodeClientState(encoded)
  if (state == null) throw new Error('Could not decode ClientState')
  return state
}

function parseLedgerEntries(value: unknown): Array<string> {
  if (!Array.isArray(value) || value.some((token) => typeof token !== 'string'))
    throw new Error('Could not decode persisted control-ledger tokens')
  return value as Array<string>
}

function checkSerializedEpoch(serialized: SerializedGroupState, state: ClientState): void {
  if (
    !Number.isSafeInteger(serialized.epoch) ||
    BigInt(serialized.epoch) !== state.groupContext.epoch
  ) {
    throw new GroupStateMismatchError('serializedEpoch')
  }
}
