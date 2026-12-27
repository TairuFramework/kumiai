import type { CryptoProvider } from '@kokuin/crypto'

import { LEDGER_HEAD_EXTENSION_TYPE } from './anchor.js'
import type { TokenSet } from './capability-tokens.js'
import {
  advanceTokenSet,
  citedTokenDigests,
  decodeCapabilityTokens,
  tokenSetOf,
} from './capability-tokens.js'
import type { MemberCredential, ResolveControllerChain } from './credential.js'
import { ControllerHeadUnavailableError, createControllerHeadCache } from './embedded-resolver.js'
import { decodeEnvelope, encodeEnvelope } from './engine/codec.js'
import { handleInternals } from './engine/handle-internals.js'
import { mergeReceiveEngineState } from './engine/persistence.js'
import type { EngineCheckpoint } from './engine/state.js'
import {
  historicalTokenContext,
  stateCiphersuiteID,
  stateCiphersuiteName,
  stateSummary,
} from './engine/state-access.js'
import { MLS_CIPHERSUITE_ID } from './engine/suites.js'
import { GroupStateMismatchError, LeafBindingError } from './errors.js'
import { resolveMLSContext } from './group-context.js'
import {
  createGroupHandle,
  createRecordedControlGroupHandle,
  type GroupHandle,
  type GroupHandleParams,
} from './group-handle.js'
import { treeBindings } from './group-tokens.js'
import { decodeLedgerHead, extendHead, genesisHead, headsMatch } from './head.js'
import { isRecord } from './is-record.js'
import type { VerifiedLedgerEntry } from './ledger.js'
import { assertRetainedManagers } from './removed-manager.js'

const INVALID_CREDENTIAL = 'Could not decode persisted group credential'
const INVALID_LEDGER_TOKENS = 'Could not decode persisted control-ledger tokens'
const INVALID_TOKEN_HISTORY = 'Invalid capability token history'

export type SerializedGroupState = {
  mlsState: Uint8Array
  credential: string
  epoch: number
  capabilityTokenHistory: string
  capabilityTokens: string
  ledgerEntries: string
}

export type GroupStateSummary = {
  recoveryReceipts: Array<Uint8Array>
  groupID: Uint8Array
  epoch: bigint
  treeHash: Uint8Array
}

export function readGroupStateSummary(serialized: SerializedGroupState): GroupStateSummary {
  const state = decodeState(serialized.mlsState)
  checkSerializedEpoch(serialized, state)
  return {
    ...stateSummary(state.state),
    recoveryReceipts: state.recoveryReceipts.map((receipt) => receipt.slice()),
  }
}

export type DeserializedGroupState = {
  credential: MemberCredential
  ledgerEntries: Array<string>
}

export type LedgerEntryResolver = (ids: Array<string>) => Promise<Array<string>>

export type LedgerEntrySink = (entries: Array<VerifiedLedgerEntry>) => void

export type RestoreGroupStateParams = {
  resolveControllerChain?: ResolveControllerChain
  resolveCarriedTokens?: () => Promise<Array<string>>
  crypto?: CryptoProvider
  yield?: boolean
  serialized: SerializedGroupState
  resolveLedgerEntries?: LedgerEntryResolver
  onLedgerEntries?: LedgerEntrySink
}

export type RestoreGroupStateForDeletionParams = RestoreGroupStateParams

export function serializeGroupState(group: GroupHandle): SerializedGroupState {
  return {
    mlsState: encodeEnvelope(handleInternals(group).checkpoint()),
    credential: JSON.stringify(group.credential),
    epoch: Number(group.epoch),
    ledgerEntries: JSON.stringify(group.ledgerTokens),
    capabilityTokenHistory: JSON.stringify(
      [...group.capabilityTokenHistory].map(([epoch, tokens]) => [
        String(epoch),
        [...tokens.values()],
      ]),
    ),
    capabilityTokens: JSON.stringify([...group.capabilityTokens.values()]),
  }
}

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
  const ledgerEntries =
    serialized.ledgerEntries === ''
      ? []
      : parseLedgerEntries(
          parseColumn({ text: serialized.ledgerEntries, message: INVALID_LEDGER_TOKENS }),
        )
  const credential = parseColumn({ text: serialized.credential, message: INVALID_CREDENTIAL })
  if (!isMemberCredential(credential)) throw new Error(INVALID_CREDENTIAL)
  return { credential, ledgerEntries }
}

type ParseColumnParams = { text: string; message: string }

function parseColumn({ text, message }: ParseColumnParams): unknown {
  try {
    return JSON.parse(text)
  } catch {
    // biome-ignore lint/style/useErrorCause: the parser's error quotes the column.
    throw new Error(message)
  }
}

function isMemberCredential(value: unknown): value is MemberCredential {
  return isRecord(value) && typeof value.id === 'string' && typeof value.groupID === 'string'
}

export async function restoreGroupState(params: RestoreGroupStateParams): Promise<GroupHandle> {
  const group = await restoreGroupStateWithHandle({ params, createHandle: createGroupHandle })
  await assertRetainedManagers({ group, yield: params.yield })
  return group
}

export async function restoreGroupStateForDeletion(
  params: RestoreGroupStateForDeletionParams,
): Promise<GroupHandle> {
  return deletionOnlyView(
    await restoreGroupStateWithHandle({ params, createHandle: createRecordedControlGroupHandle }),
  )
}

async function restoreGroupStateWithHandle({
  params,
  createHandle,
}: {
  params: RestoreGroupStateParams
  createHandle: (params: GroupHandleParams) => Promise<GroupHandle>
}): Promise<GroupHandle> {
  const controllerHeadCache = createControllerHeadCache()
  const checkpoint = decodeState(params.serialized.mlsState)
  if (stateCiphersuiteID(checkpoint.state) !== MLS_CIPHERSUITE_ID)
    throw new GroupStateMismatchError('ciphersuite')
  checkSerializedEpoch(params.serialized, checkpoint)
  const { credential, ledgerEntries } = deserializeColumns(params.serialized)
  const group = await createHandle({
    controllerHeadCache,
    resolveControllerChain: params.resolveControllerChain,
    resolveCarriedTokens: params.resolveCarriedTokens,
    yield: params.yield,
    ...checkpoint,
    context: await resolveMLSContext({
      resolveControllerChain: params.resolveControllerChain,
      crypto: params.crypto,
      ciphersuiteName: stateCiphersuiteName(checkpoint.state),
    }),
    credential,
    capabilityTokenHistory: decodeTokenHistory(params.serialized.capabilityTokenHistory),
    capabilityTokens: tokenSetOf(
      decodeCapabilityTokens(new TextEncoder().encode(params.serialized.capabilityTokens)),
    ),
    crypto: params.crypto,
    ...(params.resolveLedgerEntries != null
      ? { resolveLedgerEntries: params.resolveLedgerEntries }
      : {}),
    ...(params.onLedgerEntries != null ? { onLedgerEntries: params.onLedgerEntries } : {}),
  })
  await group.applyLedgerEntries(ledgerEntries, { ...params, controllerHeadCache })
  advanceTokenSet({
    held: new Map(),
    carried: tokenSetOf(
      decodeCapabilityTokens(new TextEncoder().encode(params.serialized.capabilityTokens)),
    ),
    cited: citedTokenDigests({ leaves: treeBindings(group.members()), ledger: [...group.ledger] }),
  })
  for (const [epoch, held] of group.capabilityTokenHistory) {
    const historical = historicalTokenContext(checkpoint.state, epoch)
    if (historical == null) throw new LeafBindingError('capability-invalid')
    const extension = historical.extensions.find((item) => item.type === LEDGER_HEAD_EXTENSION_TYPE)
    const expected = extension == null ? null : decodeLedgerHead(extension.data)
    if (expected == null) throw new LeafBindingError('capability-invalid')
    let head = genesisHead(group.groupID)
    const ledger = []
    for (const entry of group.ledger) {
      if (headsMatch({ expected: expected.head, actual: head })) break
      ledger.push(entry)
      head = extendHead({ head, entryIDs: [entry.entryID] })
    }
    if (!headsMatch({ expected: expected.head, actual: head }))
      throw new LeafBindingError('capability-invalid')
    advanceTokenSet({
      held: new Map(),
      carried: held,
      cited: citedTokenDigests({ leaves: treeBindings(historical.tree), ledger }),
    })
  }
  return group
}

function decodeState(encoded: Uint8Array): EngineCheckpoint {
  const state = decodeEnvelope(encoded)
  if (state == null) throw new Error('Could not decode ClientState')
  return state
}

function parseLedgerEntries(value: unknown): Array<string> {
  if (!Array.isArray(value) || value.some((token) => typeof token !== 'string'))
    throw new Error(INVALID_LEDGER_TOKENS)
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

function isEpochText(value: unknown): value is string {
  return typeof value === 'string' && /^\d+$/.test(value)
}

function decodeTokenHistory(raw: string): ReadonlyMap<bigint, TokenSet> {
  const value = parseColumn({ text: raw, message: INVALID_TOKEN_HISTORY })
  if (!Array.isArray(value)) throw new Error(INVALID_TOKEN_HISTORY)
  const history = new Map<bigint, TokenSet>()
  for (const entry of value) {
    if (!Array.isArray(entry) || entry.length !== 2 || !isEpochText(entry[0]))
      throw new Error(INVALID_TOKEN_HISTORY)
    history.set(BigInt(entry[0]), tokenSetOf(parseLedgerEntries(entry[1])))
  }
  return history
}

const DELETION_READS = new Set<PropertyKey>([
  'members',
  'extensions',
  'pendingProposals',
  'senderGeneration',
  'receiveGenerations',
  'receiveUnusedGenerations',
  'tokenLookup',
  'capabilityTokenDigests',
  'currentDenySet',
  'revokedDevices',
  'isLedgerComplete',
  'getLedger',
  'findMemberLeafIndex',
  'findMemberLongForm',
  'listMembers',
  'bindingOfDID',
])

function deletionOnlyView(group: GroupHandle): GroupHandle {
  return new Proxy(group, {
    get(target, property) {
      const value: unknown = Reflect.get(target, property, target)
      if (typeof value !== 'function') return value
      if (DELETION_READS.has(property)) return value.bind(target)
      return () => {
        throw new ControllerHeadUnavailableError()
      }
    },
    set() {
      throw new ControllerHeadUnavailableError()
    },
    defineProperty() {
      throw new ControllerHeadUnavailableError()
    },
    deleteProperty() {
      throw new ControllerHeadUnavailableError()
    },
    setPrototypeOf() {
      throw new ControllerHeadUnavailableError()
    },
  })
}
