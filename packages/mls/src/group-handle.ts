import type { CryptoProvider } from '@kokuin/crypto'
import {
  assertTimeClaimsValid,
  type CryptoOptions,
  decodeSignedToken,
  normalizeDID,
} from '@kokuin/token'
import { createMutex, type Mutex, maybeYield } from '@sozai/async'
import { equalBytes } from '@sozai/bytes'
import { LRUCache } from '@sozai/cache'
import { toB64 } from '@sozai/codec'
import { CodedError } from '@sozai/error'
import { EventEmitter, type EventsSource } from '@sozai/event'

import { bindingLimitsOf, encodeGroupAnchor, type GroupAnchor, readGroupAnchor } from './anchor.js'
import {
  advanceTokenSet,
  citedTokenDigests,
  type TokenLookup,
  type TokenSet,
  tokenSetOf,
} from './capability-tokens.js'
import { assertCreatorManagedMembers } from './creator-managed-join.js'
import type { ResolveControllerChain } from './credential.js'
import {
  type GroupMember,
  type MemberCredential,
  type MLSCredentialIdentity,
  parseMLSCredentialIdentity,
} from './credential.js'
import { type LeafBinding, verifyDeviceEntry } from './device-proof.js'
import type { ControllerHeadCache, ControllerHeadResolutionOptions } from './embedded-resolver.js'
import { ControllerHeadUnavailableError, createControllerHeadCache } from './embedded-resolver.js'
import { credentialContext } from './engine/authentication.js'
import { decodeEnvelope, encodeEnvelope } from './engine/codec.js'
import { fromEngineExtensions } from './engine/extensions.js'
import {
  cloneEngineContext,
  deriveEngineContext,
  ensureClientConfig,
} from './engine/group-context.js'
import { HANDLE_INTERNALS, handleInternals } from './engine/handle-internals.js'
import { type IncomingFacts, toIncomingChange } from './engine/incoming.js'
import { type LeafTransition, leafTransition } from './engine/leaf-changes.js'
import { assertStateHasNoPendingLeafProposals } from './engine/pending-proposals.js'
import {
  authenticatedCommitHeader,
  createSelfRemovalProposal,
  decodeFrame,
  decrypt,
  decryptStaged,
  isCommitFrame,
  type ProcessedFrame,
  processFrame,
  type ReceiveCallback,
  readApplicationFrame,
  readExternalCommit,
  readExternalLeaf,
  readPrivateCommit,
  readProposalEpoch,
  readPublicCommitData,
  selfRemovalFacts,
} from './engine/receive.js'
import { deriveRecoverySecret } from './engine/recovery.js'
import {
  advanceSenderGeneration,
  checkCanSendApplicationMessages,
  consumeHandshake,
  encryptApplication,
  exportSecret,
  reserveHandshake,
  zeroFreshSecrets,
} from './engine/send.js'
import type {
  EngineCheckpoint,
  EngineContext,
  EngineState,
  HandshakeReservation,
} from './engine/state.js'
import {
  applicationSenderFacts,
  type OwnedTree,
  ownLeaf,
  retainedEpochs,
  stateEpoch,
  stateLeafTree,
  stateLeaves,
  stateMemberCount,
  statePendingProposals,
  stateRemoved,
  stateSummary,
} from './engine/state-access.js'
import {
  canAdvanceSender,
  ownLeafIndex,
  ownSenderGeneration,
  receiveGenerations,
  receiveUnusedGenerations,
} from './engine/state-facts.js'
import { type TreeView, treeView } from './engine/tree.js'
import { decodeControlEnvelope } from './envelope.js'
import { foldEnvelope, GROUP_TYPE_PREFIX } from './envelope-fold.js'
import { MLSErrors } from './error-registry.js'
import {
  LeafBindingError,
  LeafLapsedError,
  LeaveEntryError,
  RevokeProofError,
  StandaloneProposalRefusedError,
} from './errors.js'
import type { FoldInput } from './fold.js'
import { deviceDenyHolderFor } from './group-context.js'
import { treeBindings } from './group-tokens.js'
import {
  assertHeadMatches,
  computeHead,
  decodeLedgerHead,
  encodeLedgerHead,
  extendHead,
  genesisHead,
  headsMatch,
  readLedgerHead,
  readLedgerHeadExtension,
} from './head.js'
import { settleAdvisory } from './history.js'
import { readHubControllerKey } from './hub-controller.js'
import type { HubValue } from './hub-entry.js'
import { ledgerEntryDigest, type VerifiedLedgerEntry, verifyLedgerEntry } from './ledger.js'
import {
  assertSenderNotLapsed,
  type CommitRejectionReason,
  isLapsed,
  isUnchangedCredential,
  type LifecycleGate,
  prepareLifecycleGate,
  rejectionReason,
} from './lifecycle.js'
import type { ProofRef } from './member-root.js'
import {
  type CommitPolicyContext,
  checkCreatorManagedChange,
  creatorManagedRefusal,
  defaultCommitPolicy,
  MissingLedgerEntriesError,
} from './policy.js'
import {
  beaconOf,
  controllerOf,
  DEVICE_ENTRY_TYPE,
  type DeviceOp,
  type DeviceRegistry,
  type DeviceValue,
  denySetOf,
  type FoldControlResult,
  foldControl,
  isDeviceValue,
  mayReadmitResetDevice,
  recordedLogOf,
  revocationOf,
} from './registry.js'
import { type EnactedRemoval, enactedRemovalsIn } from './removal-entry.js'
import { assertRetainedManagers, isRemovedManager } from './removed-manager.js'
import type { RosterState } from './roster.js'
import { freezeSnapshot, immutableSnapshot } from './snapshot.js'
import type {
  CommitPolicy,
  GroupExtension,
  IncomingProposal,
  PendingProposal,
  YieldOptions,
} from './types.js'

const MUTEXES = new WeakMap<GroupHandle, Mutex>()

const CLONE_SOURCE = Symbol('cloneSource')
type CloneGroupHandleParams = GroupHandleParams & { [CLONE_SOURCE]: GroupHandle }
const FOLDED_CONTROL = Symbol('foldedControl')
type FoldedControl = {
  anchor: GroupAnchor
  roster: RosterState
  registry: DeviceRegistry
  hub: HubValue | null
  removed: ReadonlySet<string>
  admission: SendAdmission | undefined
}
type FoldedGroupHandleParams = GroupHandleParams & { [FOLDED_CONTROL]: FoldedControl }

async function computeAdmission(
  view: Pick<GroupHandle, 'anchor' | 'registry' | 'tokenLookup'> & {
    state: EngineState
  } & CryptoOptions &
    YieldOptions &
    ControllerHeadResolutionOptions,
): Promise<SendAdmission> {
  const leaf = ownLeaf(view.state)
  const epoch = Number(stateEpoch(view.state))
  if (
    leaf != null &&
    view.anchor.controller != null &&
    leaf.identity != null &&
    (await isRemovedManager({
      registry: view.registry,
      controller: view.anchor.controller,
      did: parseMLSCredentialIdentity(leaf.identity).id,
      crypto: view.crypto,
      yield: view.yield,
    }))
  )
    throw new LeafBindingError('member-removed')
  return Object.freeze(
    leaf != null &&
      (await isLapsed({
        group: { ...view, members: () => treeView(view.state) },
        leaf,
        registry: view.registry,
        options: view,
      }))
      ? { epoch, admissible: false, reason: 'lapsed' }
      : { epoch, admissible: true },
  )
}

const HISTORICAL_REGISTRIES = new WeakMap<GroupHandle, LRUCache<string, DeviceRegistry>>()

export type RegistryAtParams = YieldOptions & {
  group: GroupHandle
  head: Uint8Array
}

export async function registryAt({
  group,
  head,
  ...options
}: RegistryAtParams): Promise<DeviceRegistry> {
  let cache = HISTORICAL_REGISTRIES.get(group)
  if (cache == null) {
    cache = new LRUCache({ maxEntries: 8 })
    HISTORICAL_REGISTRIES.set(group, cache)
  }
  const key = toB64(head)
  const cached = cache.get(key)
  if (cached != null) return cached
  let held = genesisHead(group.groupID)
  let length = 0
  for (const entry of group.ledger) {
    if (headsMatch({ expected: held, actual: head })) break
    held = extendHead({ head: held, entryIDs: [entry.entryID] })
    length++
  }
  if (!headsMatch({ expected: held, actual: head })) throw new Error('Unknown epoch ledger head')
  const registry = (
    await foldLedgerControl({
      ledger: group.ledger.slice(0, length),
      anchor: group.anchor,
      groupID: group.groupID,
      tokens: group.tokenLookup(),
      options: {
        resolveControllerChain: group.resolveControllerChain,
        crypto: group.crypto,
        yield: options?.yield,
      },
    })
  ).registry
  const snapshot = copyRegistry(registry)
  cache.set(key, snapshot)
  return snapshot
}

export function mutexFor(handle: GroupHandle): Mutex {
  let mutex = MUTEXES.get(handle)
  if (mutex === undefined) {
    mutex = createMutex()
    MUTEXES.set(handle, mutex)
  }
  return mutex
}

export type GroupHandleEvents = {
  memberRemoved: Array<{
    controller: string
    member: { did: string; add: string }
    removedLeaves: Array<string>
  }>
  deviceRevoked: Array<{
    device: string
    controller: string
    proofRef?: ProofRef
    reason?: 'reset'
    cascadedFrom?: string
  }>
  controllerBeaconChanged: { controller: string; logLength: number; headDigest: string }
}

export type SendAdmission =
  { epoch: number; admissible: true } | { epoch: number; admissible: false; reason: 'lapsed' }

const EMITTERS = new WeakMap<GroupHandle, EventEmitter<GroupHandleEvents>>()

export function emitterOf(group: GroupHandle): EventEmitter<GroupHandleEvents> {
  const emitter = EMITTERS.get(group)
  if (emitter == null)
    throw new Error('unreachable: every GroupHandle sets its emitter in the constructor')
  return emitter
}

function zeroAll(buffers: Array<Uint8Array>): void {
  for (const buffer of buffers) buffer.fill(0)
}

export type CommitRejectedErrorParams = {
  proposals: Array<IncomingProposal>
  senderLeafIndex?: number
  reason?: CommitRejectionReason
}

export class CommitRejectedError extends CodedError {
  #proposals: Array<IncomingProposal>
  #senderLeafIndex?: number
  #detail: CommitRejectionReason

  constructor({ proposals, senderLeafIndex, reason = 'policy' }: CommitRejectedErrorParams) {
    super(
      MLSErrors.params('COMMIT_REJECTED', {
        message: 'Commit rejected by group commit policy',
        data: { detail: reason },
      }),
    )
    this.name = 'CommitRejectedError'
    this.#detail = reason
    this.#proposals = proposals
    this.#senderLeafIndex = senderLeafIndex
  }

  get detail(): CommitRejectionReason {
    return this.#detail
  }

  get proposals(): Array<IncomingProposal> {
    return this.#proposals
  }

  get senderLeafIndex(): number | undefined {
    return this.#senderLeafIndex
  }
}

type RejectedCommit = { proposals: Array<IncomingProposal>; senderLeafIndex?: number }

type CommitCapture = {
  rejected?: RejectedCommit
  proofError?: RevokeProofError | LeaveEntryError
  bindingError?: LeafBindingError
  ruleError?: Error
  reason?: CommitRejectionReason
}

type CommitPipeline = {
  tokens: TokenLookup
  candidateRegistry: DeviceRegistry
  callback: ReceiveCallback | undefined
  prejudge: (incoming: IncomingFacts) => Promise<void>
  capture: CommitCapture
  applyOnAccept: (notify?: boolean) => Promise<() => void>
  postApply: (state: EngineState, bindings: ReadonlyMap<string, LeafBinding>) => Promise<void>
}

function wrapCommitPolicy(
  callback: ReceiveCallback | undefined,
  capture: { rejected?: RejectedCommit },
): ReceiveCallback | undefined {
  if (callback == null) return undefined
  return (incoming) => {
    const action = callback(incoming)
    if (incoming.kind === 'commit') {
      const senderLeafIndex =
        incoming.committer?.kind === 'member' ? incoming.committer.leafIndex : undefined
      const projected = toIncomingChange(incoming)
      capture.rejected = {
        proposals: projected.kind === 'commit' ? projected.proposals : [],
        senderLeafIndex,
      }
    }
    return action
  }
}

export type HeldLedgerEntry = {
  token: string
  verified: VerifiedLedgerEntry
}

export type LedgerLogEntry = HeldLedgerEntry & { entryID: string }

const VERIFIED_LEDGER_ENTRIES = new WeakMap<VerifiedLedgerEntry, HeldLedgerEntry>()
const VERIFIED_LEDGER_TOKENS = new WeakMap<
  Array<string>,
  { crypto: CryptoProvider | undefined; held: Array<HeldLedgerEntry | undefined> }
>()
export const VERIFIED_LEDGER_TOKEN_CACHE_SIZE = 4096
type LedgerTokenCache = LRUCache<string, VerifiedLedgerEntry>
const DEFAULT_LEDGER_TOKEN_CACHE: LedgerTokenCache = new LRUCache({
  maxEntries: VERIFIED_LEDGER_TOKEN_CACHE_SIZE,
})
const PROVIDER_LEDGER_TOKEN_CACHES = new WeakMap<CryptoProvider, LedgerTokenCache>()

function ledgerTokenCache(options?: CryptoOptions): LedgerTokenCache {
  const crypto = options?.crypto
  if (crypto == null) return DEFAULT_LEDGER_TOKEN_CACHE
  let cache = PROVIDER_LEDGER_TOKEN_CACHES.get(crypto)
  if (cache == null) {
    cache = new LRUCache({ maxEntries: VERIFIED_LEDGER_TOKEN_CACHE_SIZE })
    PROVIDER_LEDGER_TOKEN_CACHES.set(crypto, cache)
  }
  return cache
}

function cachedLedgerEntry(
  token: string,
  options?: CryptoOptions,
): VerifiedLedgerEntry | null | undefined {
  const cache = ledgerTokenCache(options)
  const verified = cache.get(token)
  if (verified == null) return undefined
  try {
    assertTimeClaimsValid({ payload: decodeSignedToken(token).payload })
    return immutableSnapshot(verified)
  } catch {
    return null
  }
}

type CacheLedgerEntryParams = {
  token: string
  verified: VerifiedLedgerEntry
  options?: CryptoOptions
}

function cacheLedgerEntry({ token, verified, options }: CacheLedgerEntryParams): void {
  const cache = ledgerTokenCache(options)
  cache.set(token, immutableSnapshot(verified))
}

async function verifyCachedLedgerEntry(
  token: string,
  options?: CryptoOptions & YieldOptions & ControllerHeadResolutionOptions,
): Promise<VerifiedLedgerEntry | null> {
  const cached = cachedLedgerEntry(token, options)
  if (cached !== undefined) return cached
  const verified = await verifyLedgerEntry({ token, ...options })
  if (verified != null) cacheLedgerEntry({ token, verified, options })
  return verified
}

type LedgerLogEntryParams = {
  entryID: string
  token: string
  verified: VerifiedLedgerEntry
}

function ledgerLogEntry({ entryID, token, verified }: LedgerLogEntryParams): LedgerLogEntry {
  verified = immutableSnapshot(verified)
  const held = freezeSnapshot({ entryID, token, verified })
  VERIFIED_LEDGER_ENTRIES.set(verified, held)
  return held
}

function snapshotLedgerEntry(entry: LedgerLogEntry): LedgerLogEntry {
  const copied = immutableSnapshot(entry)
  const remembered = VERIFIED_LEDGER_ENTRIES.get(entry.verified)
  if (remembered != null) VERIFIED_LEDGER_ENTRIES.set(copied.verified, remembered)
  return copied
}

function copyTokenHistory(history: ReadonlyMap<bigint, TokenSet>): ReadonlyMap<bigint, TokenSet> {
  return new Map([...history].map(([epoch, tokens]) => [epoch, new Map(tokens)]))
}

function copyRecords<T>(records: ReadonlyMap<string, T>): ReadonlyMap<string, T> {
  return new Map([...records].map(([key, record]) => [key, immutableSnapshot(record)]))
}

function copyRoster(roster: RosterState): RosterState {
  return Object.freeze({ roles: new Map(roster.roles) })
}

function copyRegistry(registry: DeviceRegistry): DeviceRegistry {
  const controllers = new Map(
    [...registry.controllers].map(([did, projection]) => [
      did,
      Object.freeze({
        ...projection,
        recordedLog: immutableSnapshot(projection.recordedLog),
        beacon: immutableSnapshot(projection.beacon),
        attestations: new Map(projection.attestations),
        removedMembers: copyRecords(projection.removedMembers),
        survivorGrants: new Map(projection.survivorGrants),
      }),
    ]),
  )
  return Object.freeze({
    devices: copyRecords(registry.devices),
    leaves: copyRecords(registry.leaves),
    controllers,
  })
}

type RegistryWithTreeBindingsParams = {
  registry: DeviceRegistry
  tree: OwnedTree
  anchor: GroupAnchor
  options?: CryptoOptions & YieldOptions & ControllerHeadResolutionOptions
}

async function registryWithTreeBindings({
  registry,
  tree,
  anchor,
  options,
}: RegistryWithTreeBindingsParams): Promise<DeviceRegistry> {
  if (anchor.controller == null) return registry
  const devices = new Map(registry.devices)
  for (const leaf of tree.leaves) {
    if (leaf?.identity == null) continue
    let parsed: MLSCredentialIdentity
    try {
      parsed = parseMLSCredentialIdentity(leaf.identity)
    } catch {
      continue
    }
    if (!(await mayReadmitResetDevice({ registry, parsed, options }))) continue
    const did = normalizeDID(parsed.id)
    const record = devices.get(did)
    if (record == null) continue
    devices.set(did, {
      controller: record.controller,
      status: 'active',
      ...(record.label == null ? {} : { label: record.label }),
    })
  }
  return { ...registry, devices }
}

type FoldLedgerControlParams = {
  ledger: ReadonlyArray<LedgerLogEntry>
  anchor: GroupAnchor
  groupID: string
  tokens: TokenLookup
  options?: CryptoOptions & YieldOptions & ControllerHeadResolutionOptions
}

async function foldLedgerControl({
  ledger,
  anchor,
  groupID,
  tokens,
  options,
}: FoldLedgerControlParams): Promise<FoldControlResult> {
  const entries = ledger.map(({ verified, entryID }) => ({ verified, entryID }) as FoldInput)
  return await foldControl({ entries, anchor, groupID, tokens, ...options })
}

export type GroupHandleParams = CryptoOptions &
  ControllerHeadResolutionOptions &
  YieldOptions & {
    resolveControllerChain?: ResolveControllerChain
    capabilityTokenHistory?: ReadonlyMap<bigint, TokenSet>
    capabilityTokens?: TokenSet
    resolveCarriedTokens?: () => Promise<Array<string>>
    state: EngineState
    recoveryReceipts: Array<Uint8Array>
    joinReceipt?: Uint8Array | null
    reservation?: HandshakeReservation | null
    credential: MemberCredential
    context: EngineContext
    ledger?: ReadonlyArray<LedgerLogEntry>
    commitPolicy?: CommitPolicy
    resolveLedgerEntries?: (ids: Array<string>) => Promise<Array<string>>
    onLedgerEntries?: (entries: Array<VerifiedLedgerEntry>) => void
    events?: EventEmitter<GroupHandleEvents>
    speculative?: boolean
    lastTransition?: LeafTransition | null
  }

declare const constructionBrand: unique symbol
type GroupHandleToken = { [constructionBrand]: true }
const CONSTRUCTION_PARAMS = new WeakMap<
  GroupHandleToken,
  CloneGroupHandleParams | FoldedGroupHandleParams
>()
function constructionToken(
  params: CloneGroupHandleParams | FoldedGroupHandleParams,
): GroupHandleToken {
  const token = Object.freeze({}) as GroupHandleToken
  CONSTRUCTION_PARAMS.set(token, params)
  return token
}

export type GroupHandleBootstrapLedgerParams = ControllerHeadResolutionOptions &
  YieldOptions & {
    tokens: Array<string>
    persist?: (handle: GroupHandle) => Promise<void> | void
  }

type BootstrapLedgerWithPendingParams = ControllerHeadResolutionOptions &
  YieldOptions & {
    tokens: Array<string>
    pending: GroupHandle
  }

export type GroupHandleExportSecretParams = {
  label: string
  context: Uint8Array
  length?: number
}

export type GroupHandleEncryptParams = {
  plaintext: Uint8Array
  aad?: Uint8Array
  permit?: symbol
}

export type GroupHandleAdvanceSenderGenerationParams = {
  target: number
  maxSteps?: number
}

export type GroupHandleDecryptParams = {
  message: Uint8Array
  expectedAAD?: Uint8Array
}

export type GroupHandleDecryptStagedParams = {
  message: Uint8Array
  opts: { expectedAAD?: Uint8Array }
  persist: (
    stagedState: Uint8Array,
    opened: { payload: Uint8Array; senderDID: string; aad: Uint8Array },
  ) => Promise<void>
}

export type GroupHandleProcessMessageParams = YieldOptions & {
  controllerHeadCache?: ControllerHeadCache
  message: Uint8Array
  resolveCarriedTokens?: () => Promise<Array<string>>
  commitPolicy?: CommitPolicy
  persist?: (handle: GroupHandle) => Promise<void> | void
}

export class GroupHandle {
  #capabilityTokenHistory: ReadonlyMap<bigint, TokenSet>
  #capabilityTokens: TokenSet
  #resolveCarriedTokens?: () => Promise<Array<string>>
  #checkpoint: EngineCheckpoint
  #joinReceipt: Uint8Array | null
  #credential: MemberCredential
  #context: EngineContext
  #resolveControllerChain?: ResolveControllerChain
  #crypto: CryptoProvider | undefined
  #commitPolicy?: CommitPolicy
  #resolveLedgerEntries?: (ids: Array<string>) => Promise<Array<string>>
  #onLedgerEntries?: (entries: Array<VerifiedLedgerEntry>) => void
  #anchor: GroupAnchor
  #ledger: Array<LedgerLogEntry>
  #entryBodies: Map<string, HeldLedgerEntry>
  #roster: RosterState
  #registry: DeviceRegistry
  #hub: HubValue | null
  #removed: ReadonlySet<string>
  #admission: SendAdmission | undefined
  #lastTransition: LeafTransition | null
  #pendingControlEvents?: Array<VerifiedLedgerEntry>
  #encryptionPermit?: symbol

  constructor(token: GroupHandleToken) {
    const params = CONSTRUCTION_PARAMS.get(token)
    if (params == null) throw new Error('Invalid group construction token')
    CONSTRUCTION_PARAMS.delete(token)
    this.#checkpoint = {
      state: params.state,
      reservation: params.reservation ?? null,
      recoveryReceipts: params.recoveryReceipts.map((receipt) => receipt.slice()),
    }
    this.#joinReceipt = params.joinReceipt?.slice() ?? null
    HANDLE_INTERNALS.set(this, {
      checkpoint: () => this.#checkpoint,
      context: () => this.#context,
      encryptionPermit: () => this.#encryptionPermit,
    })
    this.#capabilityTokenHistory = copyTokenHistory(params.capabilityTokenHistory ?? new Map())
    this.#capabilityTokens = new Map(params.capabilityTokens)
    this.#resolveCarriedTokens = params.resolveCarriedTokens
    this.#credential = params.credential
    this.#context = params.context
    ensureClientConfig(this.#context)
    this.#resolveControllerChain =
      params.resolveControllerChain ?? deviceDenyHolderFor(params.context)?.resolveControllerChain
    this.#crypto = params.crypto
    this.#commitPolicy = params.commitPolicy
    this.#resolveLedgerEntries = params.resolveLedgerEntries
    this.#onLedgerEntries = params.onLedgerEntries
    this.#lastTransition = params.lastTransition ?? null
    const source = (params as Partial<CloneGroupHandleParams>)[CLONE_SOURCE]
    if (source != null) {
      this.#capabilityTokens = new Map(source.#capabilityTokens)
      this.#capabilityTokenHistory = copyTokenHistory(source.#capabilityTokenHistory)
      this.#anchor = immutableSnapshot(source.#anchor)
      this.#ledger = immutableSnapshot(source.#ledger)
      this.#entryBodies = new Map(source.#entryBodies)
      this.#roster = copyRoster(source.#roster)
      this.#registry = copyRegistry(source.#registry)
      this.#hub = immutableSnapshot(source.#hub)
      this.#removed = new Set(source.#removed)
      this.#admission = source.#admission
    } else {
      const control = (params as FoldedGroupHandleParams)[FOLDED_CONTROL]
      this.#anchor = immutableSnapshot(control.anchor)
      this.#ledger = freezeSnapshot([...(params.ledger ?? [])])
      this.#entryBodies = new Map(
        this.#ledger.map(({ entryID, token, verified }) => [entryID, { token, verified }]),
      )
      this.#roster = copyRoster(control.roster)
      this.#registry = copyRegistry(control.registry)
      this.#hub = immutableSnapshot(control.hub)
      this.#removed = control.removed
      this.#admission = control.admission
    }
    const anchor = this.#anchor
    const denyHolder = deviceDenyHolderFor(this.#context)
    if (denyHolder != null) {
      denyHolder.tokens = () => this.tokenLookup()
      denyHolder.resolveControllerChain = this.#resolveControllerChain
      denyHolder.crypto = this.#crypto
      denyHolder.provider = () => this.currentDenySet()
      denyHolder.judging = () => ({
        registry: anchor.controller == null ? undefined : this.registry,
        stage: 'full',
        mode: 'admit',
      })
      denyHolder.limits = bindingLimitsOf(anchor)
    }
    EMITTERS.set(this, params.events ?? new EventEmitter<GroupHandleEvents>())
    this.#pendingControlEvents = params.speculative ? [] : undefined
  }

  get joinReceipt(): Uint8Array | null {
    return this.#joinReceipt?.slice() ?? null
  }

  get recoveryReceipts(): Array<Uint8Array> {
    return this.#checkpoint.recoveryReceipts.map((receipt) => receipt.slice())
  }

  retainRecoveryReceipts(held: Array<Uint8Array>): void {
    const own = this.#joinReceipt
    this.#checkpoint.recoveryReceipts = (
      own != null && !held.some((receipt) => equalBytes(receipt, own)) ? [own, ...held] : held
    )
      .slice(0, 16)
      .map((receipt) => receipt.slice())
  }

  get resolveControllerChain(): ResolveControllerChain | undefined {
    return this.#resolveControllerChain
  }

  setControllerChainResolver(resolveControllerChain: ResolveControllerChain): void {
    this.#resolveControllerChain = resolveControllerChain
    const holder = deviceDenyHolderFor(this.#context)
    if (holder != null) holder.resolveControllerChain = resolveControllerChain
  }

  clone(options?: {
    resolveControllerChain?: ResolveControllerChain
    resolveCarriedTokens?: () => Promise<Array<string>>
    resolveLedgerEntries?: (ids: Array<string>) => Promise<Array<string>>
    onLedgerEntries?: (entries: Array<VerifiedLedgerEntry>) => void
  }): GroupHandle {
    const context = cloneEngineContext({
      source: this.#context,
      anchor: this.#anchor,
      options: { resolveControllerChain: this.#resolveControllerChain, crypto: this.#crypto },
    })
    const checkpoint = decodeEnvelope(encodeEnvelope(this.#checkpoint))
    if (checkpoint == null) throw new Error('Could not decode ClientState')
    const params: CloneGroupHandleParams = {
      [CLONE_SOURCE]: this,
      resolveControllerChain: options?.resolveControllerChain ?? this.#resolveControllerChain,
      resolveCarriedTokens: options?.resolveCarriedTokens ?? this.#resolveCarriedTokens,
      crypto: this.#crypto,
      ...checkpoint,
      joinReceipt: this.#joinReceipt,
      credential: structuredClone(this.#credential),
      context,
      commitPolicy: this.#commitPolicy,
      resolveLedgerEntries: options?.resolveLedgerEntries ?? this.#resolveLedgerEntries,
      onLedgerEntries: options?.onLedgerEntries ?? this.#onLedgerEntries,
      lastTransition: this.#lastTransition,
    }
    const cloned = new GroupHandle(constructionToken(params))
    inheritEncryptionPermit({ source: this, target: cloned })
    return cloned
  }

  restrictEncryption(permit: symbol): void {
    if (this.#encryptionPermit != null) this.#assertEncryptionPermitted(permit)
    this.#encryptionPermit = permit
  }

  #assertEncryptionPermitted(permit: symbol | undefined): void {
    if (this.#encryptionPermit != null && this.#encryptionPermit !== permit)
      throw MLSErrors.create('ENCRYPTION_RESTRICTED', {
        message: `Encryption for group ${this.groupID} is restricted to the owner of this handle`,
      })
  }

  sendAdmission(): SendAdmission {
    if (this.#admission == null) throw new ControllerHeadUnavailableError()
    return this.#admission
  }

  confirmAdopted(): void {
    const pending = this.#pendingControlEvents
    this.#pendingControlEvents = undefined
    if (pending != null) this.emitControlEvents(pending)
  }

  members(): TreeView {
    return treeView(this.#checkpoint.state)
  }

  get groupID(): string {
    return this.#credential.groupID
  }

  get epoch(): bigint {
    return stateEpoch(this.#checkpoint.state)
  }

  get treeHash(): Uint8Array {
    return stateSummary(this.#checkpoint.state).treeHash
  }

  get lastTransition(): LeafTransition | null {
    return this.#lastTransition
  }

  extensions(): Array<GroupExtension> {
    return fromEngineExtensions(this.#checkpoint.state)
  }

  pendingProposals(): Array<PendingProposal> {
    return statePendingProposals(this.#checkpoint.state)
  }

  get ownLeafIndex(): number {
    return ownLeafIndex(this.#checkpoint.state)
  }

  senderGeneration(): number {
    return ownSenderGeneration(this.#checkpoint.state)
  }

  receiveGenerations(): Map<number, number> {
    return receiveGenerations(this.#checkpoint.state)
  }

  receiveUnusedGenerations(): Map<number, Set<number>> {
    return receiveUnusedGenerations(this.#checkpoint.state)
  }

  get canAdvanceSender(): boolean {
    return canAdvanceSender(this.#checkpoint.state)
  }

  get capabilityTokens(): TokenSet {
    return new Map(this.#capabilityTokens)
  }

  get capabilityTokenHistory(): ReadonlyMap<bigint, TokenSet> {
    return copyTokenHistory(this.#capabilityTokenHistory)
  }

  tokenLookup(epoch = this.epoch): TokenLookup {
    const held =
      epoch === this.epoch ? this.#capabilityTokens : this.#capabilityTokenHistory.get(epoch)
    if (held == null) throw new LeafBindingError('capability-missing')
    return { held, carried: new Map() }
  }

  capabilityTokenDigests(): Array<string> {
    return [...this.#capabilityTokens.keys()]
  }

  get resolveCarriedTokens(): (() => Promise<Array<string>>) | undefined {
    return this.#resolveCarriedTokens
  }

  get credential(): MemberCredential {
    return this.#credential
  }

  get crypto(): CryptoProvider | undefined {
    return this.#crypto
  }

  get commitPolicy(): CommitPolicy | undefined {
    return this.#commitPolicy
  }

  get resolveLedgerEntries(): ((ids: Array<string>) => Promise<Array<string>>) | undefined {
    return this.#resolveLedgerEntries
  }

  get onLedgerEntries(): ((entries: Array<VerifiedLedgerEntry>) => void) | undefined {
    return this.#onLedgerEntries
  }

  get anchor(): GroupAnchor {
    return immutableSnapshot(this.#anchor)
  }

  get ledger(): ReadonlyArray<LedgerLogEntry> {
    return Object.isFrozen(this.#ledger) ? this.#ledger : structuredClone(this.#ledger)
  }

  get ledgerTokens(): Array<string> {
    const tokens = this.#ledger.map(({ token }) => token)
    VERIFIED_LEDGER_TOKENS.set(tokens, {
      crypto: this.#crypto,
      held: this.#ledger.map(({ verified }) => VERIFIED_LEDGER_ENTRIES.get(verified)),
    })
    return tokens
  }

  get roster(): RosterState {
    return this.#roster
  }

  get registry(): DeviceRegistry {
    return this.#registry
  }

  get hub(): HubValue | null {
    return this.#hub == null ? null : { ...this.#hub }
  }

  get removedDIDs(): ReadonlySet<string> {
    return this.#removed
  }

  async settleAdvisory(): Promise<'ok' | 'prompt' | 'blocked'> {
    const controller = this.#anchor.controller
    const log =
      controller == null ? undefined : recordedLogOf({ registry: this.#registry, controller })
    return log == null ? 'ok' : await settleAdvisory({ log, crypto: this.#crypto })
  }

  currentDenySet(): ReadonlySet<string> {
    return denySetOf(this.#registry)
  }

  get events(): EventsSource<GroupHandleEvents> {
    return emitterOf(this)
  }

  revokedDevices(): ReadonlyArray<{ device: string; controller: string; label?: string }> {
    const out: Array<{ device: string; controller: string; label?: string }> = []
    for (const [device, record] of this.#registry.devices) {
      if (record.status === 'revoked') {
        out.push({
          device,
          controller: record.controller,
          ...(record.label !== undefined ? { label: record.label } : {}),
        })
      }
    }
    return out
  }

  /** @internal */
  emitControlEvents(enacted: ReadonlyArray<VerifiedLedgerEntry>): void {
    if (this.#pendingControlEvents != null) {
      this.#pendingControlEvents.push(...enacted)
      return
    }
    const emitter = emitterOf(this)
    const revoked: GroupHandleEvents['deviceRevoked'] = []
    const removed: GroupHandleEvents['memberRemoved'] = []
    for (const { entry } of enacted) {
      if (entry.type !== DEVICE_ENTRY_TYPE || !isDeviceValue(entry.value)) continue
      const value: DeviceValue = entry.value
      const subject = normalizeDID(entry.subject)
      if (this.#anchor.controller != null && (value.op === 'revoke' || value.op === 'reset')) {
        for (const claim of value.effects ?? []) {
          if (claim.kind !== 'remove') continue
          removed.push({
            controller: subject,
            member: { did: normalizeDID(claim.member.did), add: claim.member.add },
            removedLeaves: (value.removed ?? [])
              .filter(
                ({ cascadedFrom }) => normalizeDID(cascadedFrom) === normalizeDID(claim.member.did),
              )
              .map(({ did }) => normalizeDID(did)),
          })
        }
        for (const effect of [
          ...(value.revoked ?? []),
          ...(value.effects ?? []).flatMap((claim) =>
            claim.kind === 'deny' &&
            !value.revoked?.some(({ did }) => normalizeDID(did) === normalizeDID(claim.did))
              ? [{ did: claim.did }]
              : [],
          ),
        ]) {
          const device = normalizeDID(effect.did)
          const record = revocationOf({ group: this, did: device })
          if (record != null) revoked.push({ device, ...record })
        }
      } else if (value.op === 'revoke') {
        const controller = controllerOf({ registry: this.#registry, deviceDID: subject })
        if (controller != null) revoked.push({ device: subject, controller })
      } else if (value.op === 'beacon' && value.logLength != null && value.headDigest != null) {
        emitter.fire('controllerBeaconChanged', {
          controller: subject,
          logLength: value.logLength,
          headDigest: value.headDigest,
        })
      }
    }
    if (revoked.length > 0) emitter.fire('deviceRevoked', revoked)
    if (removed.length > 0) emitter.fire('memberRemoved', removed)
  }

  #notifyAccepted(
    surfaced: Array<VerifiedLedgerEntry>,
    enactedDevice: Array<VerifiedLedgerEntry>,
  ): void {
    const errors: Array<unknown> = []
    try {
      if (surfaced.length > 0) this.#onLedgerEntries?.(surfaced)
    } catch (error) {
      if (error instanceof ControllerHeadUnavailableError) throw error
      errors.push(error)
    }
    try {
      this.emitControlEvents(enactedDevice)
    } catch (error) {
      if (error instanceof ControllerHeadUnavailableError) throw error
      errors.push(error)
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'host notifications failed')
  }

  async applyLedgerEntries(
    tokens: Array<string>,
    options?: YieldOptions & ControllerHeadResolutionOptions,
  ): Promise<Array<VerifiedLedgerEntry>> {
    const controllerHeadCache = options?.controllerHeadCache ?? createControllerHeadCache()
    return mutexFor(this).run(async () => {
      const appended: Array<VerifiedLedgerEntry> = []
      const candidates: Array<LedgerLogEntry> = []
      const remembered = VERIFIED_LEDGER_TOKENS.get(tokens)
      const memo =
        remembered != null && remembered.crypto === this.#crypto ? remembered.held : undefined
      const nextMemo: Array<HeldLedgerEntry | undefined> = []
      for (const [index, token] of tokens.entries()) {
        if (options?.yield !== false) await maybeYield()
        const held = memo?.[index]
        let verified: VerifiedLedgerEntry | null
        if (held?.token === token) {
          try {
            assertTimeClaimsValid({ payload: decodeSignedToken(token).payload })
          } catch {
            continue
          }
          verified = immutableSnapshot(held.verified)
        } else {
          verified = await verifyCachedLedgerEntry(token, {
            crypto: this.#crypto,
            yield: options?.yield,
          })
        }
        if (verified == null || verified.entry.groupID !== this.groupID) continue
        const entryID = ledgerEntryDigest(token)
        const entry = ledgerLogEntry({ entryID, token, verified })
        candidates.push(entry)
        nextMemo[index] = VERIFIED_LEDGER_ENTRIES.get(verified)
        appended.push(verified)
      }
      const ledger = [...this.#ledger, ...candidates]
      const folded = await foldLedgerControl({
        ledger,
        anchor: this.#anchor,
        groupID: this.groupID,
        tokens: this.tokenLookup(),
        options: {
          controllerHeadCache,
          crypto: this.#crypto,
          yield: options?.yield,
        },
      })
      const registry =
        this.#admission == null
          ? folded.registry
          : await registryWithTreeBindings({
              registry: folded.registry,
              tree: stateLeafTree(this.#checkpoint.state),
              anchor: this.#anchor,
              options: {
                controllerHeadCache,
                resolveControllerChain: this.#resolveControllerChain,
                crypto: this.#crypto,
                yield: options?.yield,
              },
            })
      const admission =
        this.#admission == null
          ? undefined
          : await computeAdmission({
              controllerHeadCache,
              resolveControllerChain: this.#resolveControllerChain,
              state: this.#checkpoint.state,
              tokenLookup: () => this.tokenLookup(),
              anchor: this.#anchor,
              registry,
              crypto: this.#crypto,
              yield: options?.yield,
            })
      this.#capabilityTokens = advanceTokenSet({
        held: this.#capabilityTokens,
        carried: new Map(),
        cited: citedTokenDigests({
          leaves: treeBindings(treeView(this.#checkpoint.state)),
          ledger,
        }),
      })
      this.#ledger = freezeSnapshot(ledger)
      for (const { entryID, token, verified } of candidates) {
        this.#entryBodies.set(entryID, { token, verified })
      }
      VERIFIED_LEDGER_TOKENS.set(tokens, { crypto: this.#crypto, held: nextMemo })
      this.#roster = copyRoster(folded.roster)
      this.#registry = copyRegistry(registry)
      this.#hub = immutableSnapshot(folded.hub)
      this.#removed = folded.removed
      this.#admission = admission
      if (this.#pendingControlEvents != null) {
        this.emitControlEvents(appended.filter(({ entry }) => entry.type === DEVICE_ENTRY_TYPE))
      }
      return appended
    })
  }

  async isLedgerComplete(): Promise<boolean> {
    return mutexFor(this).run(async () => {
      const authenticated = readLedgerHead(this)
      if (authenticated == null) {
        return false
      }
      return headsMatch({
        expected: authenticated.head,
        actual: computeHead({
          groupID: this.groupID,
          entryIDs: this.#ledger.map(({ entryID }) => entryID),
        }),
      })
    })
  }

  async getLedger(): Promise<Array<string>> {
    return mutexFor(this).run(async () => this.ledgerTokens)
  }

  async bootstrapLedger({ tokens, ...opts }: GroupHandleBootstrapLedgerParams): Promise<void> {
    await this.#bootstrapLedger({ tokens, ...opts })
  }

  async bootstrapLedgerWithPending({
    pending,
    ...params
  }: BootstrapLedgerWithPendingParams): Promise<void> {
    const options = {
      ...params,
      controllerHeadCache: params.controllerHeadCache ?? createControllerHeadCache(),
    }
    const folded = await this.#bootstrapLedger({ ...options, checkTree: false })
    await pending.#bootstrapLedger(options, folded)
  }

  async #bootstrapLedger(
    {
      tokens,
      checkTree = true,
      ...opts
    }: GroupHandleBootstrapLedgerParams & { checkTree?: boolean },
    sharedFold?: FoldControlResult,
  ): Promise<FoldControlResult> {
    const controllerHeadCache = opts.controllerHeadCache ?? createControllerHeadCache()
    return mutexFor(this).run(async () => {
      const authenticated = readLedgerHead(this)
      if (authenticated == null) {
        throw new Error('bootstrapLedger: the group has no ledger head extension')
      }

      const entryIDs = tokens.map(ledgerEntryDigest)
      assertHeadMatches({
        expected: authenticated.head,
        actual: computeHead({ groupID: this.groupID, entryIDs }),
      })

      const log: Array<LedgerLogEntry> = []
      for (let index = 0; index < tokens.length; index++) {
        if (opts?.yield !== false) await maybeYield()
        const token = tokens[index] as string
        const verified = await verifyCachedLedgerEntry(token, {
          crypto: this.#crypto,
          yield: opts?.yield,
        })
        if (verified == null || verified.entry.groupID !== this.groupID) {
          throw new Error(
            'bootstrapLedger: the gathered ledger holds an unverifiable or cross-group entry',
          )
        }
        log.push(ledgerLogEntry({ entryID: entryIDs[index] as string, token, verified }))
      }

      const surfaced = log
        .filter(
          ({ entryID, verified }) =>
            !this.#entryBodies.has(entryID) && !verified.entry.type.startsWith(GROUP_TYPE_PREFIX),
        )
        .map(({ verified }) => verified)

      const enactedDevice = log
        .filter(
          ({ entryID, verified }) =>
            !this.#entryBodies.has(entryID) && verified.entry.type === DEVICE_ENTRY_TYPE,
        )
        .map(({ verified }) => verified)

      const previous = {
        capabilityTokens: this.#capabilityTokens,
        state: this.#checkpoint.state,
        ledger: this.#ledger,
        entryBodies: this.#entryBodies,
        roster: this.#roster,
        registry: this.#registry,
        hub: this.#hub,
        removed: this.#removed,
        admission: this.#admission,
      }
      const folded =
        sharedFold ??
        (await foldLedgerControl({
          ledger: log,
          anchor: this.#anchor,
          groupID: this.groupID,
          tokens: this.tokenLookup(),
          options: {
            controllerHeadCache,
            crypto: this.#crypto,
            yield: opts?.yield,
          },
        }))
      assertCreatorManagedMembers({
        anchor: this.#anchor,
        groupID: this.groupID,
        ownDID: this.#credential.id,
        members: this.#iterateMembers(),
        roster: folded.roster,
        removed: folded.removed,
        ledgerComplete: true,
      })
      const registry = await registryWithTreeBindings({
        registry: folded.registry,
        tree: stateLeafTree(this.#checkpoint.state),
        anchor: this.#anchor,
        options: {
          controllerHeadCache,
          resolveControllerChain: this.#resolveControllerChain,
          crypto: this.#crypto,
          yield: opts?.yield,
        },
      })
      if (checkTree) await assertRetainedManagers({ group: this, registry, yield: opts?.yield })
      const admission = await computeAdmission({
        controllerHeadCache,
        resolveControllerChain: this.#resolveControllerChain,
        state: this.#checkpoint.state,
        tokenLookup: () => this.tokenLookup(),
        anchor: this.#anchor,
        registry,
        crypto: this.#crypto,
        yield: opts?.yield,
      })
      this.#capabilityTokens = advanceTokenSet({
        held: this.#capabilityTokens,
        carried: new Map(),
        cited: citedTokenDigests({
          leaves: treeBindings(treeView(this.#checkpoint.state)),
          ledger: log,
        }),
      })
      this.#ledger = freezeSnapshot(log)
      this.#entryBodies = new Map(
        log.map(({ entryID, token, verified }) => [entryID, { token, verified }]),
      )
      this.#roster = copyRoster(folded.roster)
      this.#registry = copyRegistry(registry)
      this.#hub = immutableSnapshot(folded.hub)
      this.#removed = folded.removed
      this.#admission = admission
      try {
        await opts?.persist?.(this)
      } catch (error) {
        this.#capabilityTokens = previous.capabilityTokens
        this.#checkpoint.state = previous.state
        this.#ledger = previous.ledger
        this.#entryBodies = previous.entryBodies
        this.#roster = previous.roster
        this.#registry = previous.registry
        this.#hub = previous.hub
        this.#removed = previous.removed
        this.#admission = previous.admission
        throw error
      }

      this.#notifyAccepted(surfaced, enactedDevice)
      return folded
    })
  }

  get memberCount(): number {
    return stateMemberCount(this.#checkpoint.state)
  }

  *#iterateMembers(): Generator<GroupMember> {
    for (const { leafIndex, leaf } of stateLeaves(this.#checkpoint.state)) {
      if (leaf.identity != null) {
        let parsed: MLSCredentialIdentity
        try {
          parsed = parseMLSCredentialIdentity(leaf.identity)
        } catch {
          continue
        }
        const controller = parsed.controller ? parsed.controller.id : undefined
        const beacon =
          controller != null
            ? beaconOf({ registry: this.#registry, controllerDID: controller })
            : undefined
        const admission = leaf.lifetime != null ? toB64(leaf.encryptionKey) : undefined
        yield {
          leafIndex,
          id: parsed.id,
          longForm: parsed.longForm ?? parsed.id,
          ...(controller ? { controller } : {}),
          ...(beacon ? { controllerBeacon: beacon } : {}),
          ...(admission != null ? { admission } : {}),
        }
      }
    }
  }

  findMemberLeafIndex(id: string): number | undefined {
    const targetNorm = normalizeDID(id)
    for (const member of this.#iterateMembers()) {
      if (normalizeDID(member.id) === targetNorm) return member.leafIndex
    }
    return undefined
  }

  findMemberLongForm(id: string): string | undefined {
    const targetNorm = normalizeDID(id)
    for (const member of this.#iterateMembers()) {
      if (normalizeDID(member.id) === targetNorm) return member.longForm
    }
    return undefined
  }

  listMembers(): Array<GroupMember> {
    return [...this.#iterateMembers()]
  }

  async deriveRecoverySecret(): Promise<Uint8Array> {
    return await deriveRecoverySecret({
      context: this.#context,
      groupID: new TextEncoder().encode(this.groupID),
      anchor: encodeGroupAnchor(this.#anchor),
    })
  }

  async exportSecret({
    label,
    context,
    length = 32,
  }: GroupHandleExportSecretParams): Promise<Uint8Array> {
    return await exportSecret({
      state: this.#checkpoint.state,
      context: this.#context,
      label,
      exporterContext: context,
      length,
    })
  }

  async proposeSelfRemoval(
    options: YieldOptions & { persist: (handle: GroupHandle) => Promise<void> | void },
  ): Promise<{ frame: Uint8Array; epoch: bigint }> {
    if (options?.persist == null) throw new Error('Self-removal requires persistence')
    return mutexFor(this).run(async () => {
      const context = buildCommitPolicyContext(this, {
        baseRoster: this.#roster,
        candidateRoster: this.#roster,
        entryIDs: [],
        enactedDeviceEntries: [],
        enactedRemovals: [],
      })
      const gate = await prepareLifecycleGate({
        controllerHeadCache: createControllerHeadCache(),
        group: this,
        yield: options?.yield,
        entries: [],
        candidateRegistry: this.#registry,
        context,
      })
      const incoming = selfRemovalFacts(this.#checkpoint.state)
      await gate.check(incoming)
      assertCreatorManagedChange(incoming, context)
      const prior = this.#checkpoint
      const transition = await reserveHandshake({ ...prior, context: this.#context })
      this.#checkpoint = {
        ...this.#checkpoint,
        state: transition.next,
        reservation: transition.reservation,
      }
      try {
        await options.persist(this)
      } catch (error) {
        this.#checkpoint = prior
        transition.onPersistFailed()
        throw error
      }
      transition.onPersisted()
      this.#checkpoint.reservation = await consumeHandshake({
        ...this.#checkpoint,
        context: this.#context,
      })
      await options.persist(this)
      const result = await createSelfRemovalProposal(this.#checkpoint.state, this.#context)
      this.#checkpoint.state = result.state
      return { frame: result.frame, epoch: this.epoch }
    })
  }

  async encrypt({ plaintext, permit, ...opts }: GroupHandleEncryptParams): Promise<Uint8Array> {
    this.#assertEncryptionPermitted(permit)
    return mutexFor(this).run(async () => {
      const own = ownLeaf(this.#checkpoint.state)
      if (
        this.#anchor.controller != null &&
        (await isRemovedManager({
          registry: this.registry,
          controller: this.#anchor.controller,
          did: this.#credential.id,
          crypto: this.#crypto,
        }))
      )
        throw new LeafBindingError('member-removed')
      if (
        own != null &&
        (await isLapsed({
          group: this,
          leaf: own,
          options: { controllerHeadCache: createControllerHeadCache() },
        }))
      )
        throw new LeafLapsedError('lapsed')
      const result = await encryptApplication({
        context: this.#context,
        state: this.#checkpoint.state,
        plaintext,
        authenticatedData: opts?.aad ?? new Uint8Array(),
      })
      this.#checkpoint.state = result.state
      return result.message
    })
  }

  async advanceSenderGeneration({
    target,
    ...opts
  }: GroupHandleAdvanceSenderGenerationParams): Promise<void> {
    if (!Number.isInteger(target) || target < 0 || target >= 0xffffffff) {
      throw new RangeError(`advanceSenderGeneration: ${target} is not a sendable uint32 generation`)
    }
    const maxSteps = opts?.maxSteps
    if (maxSteps != null && (!Number.isInteger(maxSteps) || maxSteps < 0)) {
      throw new RangeError(`advanceSenderGeneration: maxSteps ${maxSteps} is not a step count`)
    }
    return mutexFor(this).run(async () => {
      const own = ownLeaf(this.#checkpoint.state)
      if (
        own != null &&
        (await isLapsed({
          group: this,
          leaf: own,
          options: { controllerHeadCache: createControllerHeadCache() },
        }))
      )
        throw new LeafLapsedError('lapsed')
      checkCanSendApplicationMessages(this.#checkpoint.state)
      const current = ownSenderGeneration(this.#checkpoint.state)
      if (target <= current) return
      if (maxSteps != null && target - current > maxSteps) {
        throw new RangeError(
          `advanceSenderGeneration: ${target - current} steps exceed maxSteps ${maxSteps}`,
        )
      }
      this.#checkpoint.state = await advanceSenderGeneration({
        state: this.#checkpoint.state,
        context: this.#context,
        to: target,
      })
    })
  }

  async reserveHandshakeGeneration(
    persist: (handle: GroupHandle) => Promise<void> | void,
  ): Promise<void> {
    return mutexFor(this).run(async () => {
      const prior = this.#checkpoint
      const transition = await reserveHandshake({ ...prior, context: this.#context })
      this.#checkpoint = {
        ...this.#checkpoint,
        state: transition.next,
        reservation: transition.reservation,
      }
      try {
        await persist(this)
      } catch (error) {
        this.#checkpoint = prior
        transition.onPersistFailed()
        throw error
      }
      transition.onPersisted()
    })
  }

  async consumeHandshakeReservation(
    persist: (handle: GroupHandle) => Promise<void> | void,
  ): Promise<void> {
    return mutexFor(this).run(async () => {
      this.#checkpoint.reservation = await consumeHandshake({
        ...this.#checkpoint,
        context: this.#context,
      })
      await persist(this)
    })
  }

  async decrypt({ message, ...opts }: GroupHandleDecryptParams): Promise<{
    payload: Uint8Array
    senderDID?: string
    aad: Uint8Array
  }> {
    return mutexFor(this).run(async () => {
      const result = await decrypt({
        state: this.#checkpoint.state,
        context: this.#context,
        group: this,
        params: {
          message,
          ...opts,
        },
      })
      this.#checkpoint.state = result.state
      zeroAll(result.consumed)
      return result.opened
    })
  }

  async decryptStaged({ message, opts, persist }: GroupHandleDecryptStagedParams): Promise<{
    payload: Uint8Array
    senderDID: string
    aad: Uint8Array
  }> {
    return mutexFor(this).run(async () => {
      const result = await decryptStaged({
        checkpoint: this.#checkpoint,
        context: this.#context,
        group: this,
        params: {
          message,
          opts,
          persist,
        },
      })
      this.#checkpoint.state = result.state
      zeroAll(result.consumed)
      return result.opened
    })
  }

  async #prepareCommitPipeline(
    decoded: unknown,
    opts?: YieldOptions &
      ControllerHeadResolutionOptions & {
        commitPolicy?: CommitPolicy
        resolveCarriedTokens?: () => Promise<Array<string>>
      },
  ): Promise<CommitPipeline> {
    const callerPolicy = opts?.commitPolicy ?? this.#commitPolicy
    const capture: CommitCapture = {}

    const commit = readPrivateCommit(decoded)
    let externalCommitDID: string | undefined
    let isCommitMessage = commit != null
    if (commit == null) {
      const external = readExternalCommit(decoded)
      if (external != null) {
        externalCommitDID = external.did
        isCommitMessage = true
      }
    }

    const tokens: TokenLookup = { held: this.#capabilityTokens, carried: new Map() }
    const resolver = opts?.resolveCarriedTokens ?? this.#resolveCarriedTokens
    if (isCommitMessage && resolver != null) {
      try {
        tokens.carried = tokenSetOf(await resolver())
      } catch (cause) {
        throw new LeafBindingError('capability-invalid', { cause })
      }
    }
    const external = readExternalCommit(decoded)
    const publicData = readPublicCommitData(decoded)
    if (external == null && publicData != null) {
      const envelope = decodeControlEnvelope(publicData)
      if (envelope.ok && envelope.envelope.tokens !== undefined)
        throw new LeafBindingError('capability-invalid')
    }
    if (external != null) {
      const env = decodeControlEnvelope(external.authenticatedData)
      if (!env.ok) throw new LeafBindingError('capability-invalid')
      tokens.carried = tokenSetOf([...tokens.carried.values(), ...(env.envelope.tokens ?? [])])
    }
    let precomputedReject = false
    let candidateRoster: RosterState = this.#roster
    let candidateRegistry: DeviceRegistry = this.#registry
    let candidateHub = this.#hub
    let candidateRemoved = this.#removed
    let surfaced: Array<VerifiedLedgerEntry> = []
    let acceptedEntries: Array<LedgerLogEntry> = []
    let envelopeIDs: Array<string> = []

    if (isCommitMessage) {
      if (commit == null) {
        precomputedReject = externalCommitDID === undefined
      } else {
        const env = decodeControlEnvelope(commit.authenticatedData)
        if (!env.ok) {
          precomputedReject = true
        } else {
          if (env.envelope.tokens !== undefined) throw new LeafBindingError('capability-invalid')
          const ids = env.envelope.entries ?? []
          envelopeIDs = ids
          const resolved = new Map<string, LedgerLogEntry>()
          const missing: Array<string> = []
          for (const id of ids) {
            const held = this.#entryBodies.get(id)
            if (held != null) {
              resolved.set(id, { ...held, entryID: id })
            } else {
              missing.push(id)
            }
          }
          if (missing.length > 0) {
            if (this.#resolveLedgerEntries == null) {
              throw new MissingLedgerEntriesError(missing)
            }
            const tokens = await this.#resolveLedgerEntries(missing)
            for (const token of tokens) {
              if (opts?.yield !== false) await maybeYield()
              const id = ledgerEntryDigest(token)
              if (resolved.has(id) || !missing.includes(id)) continue
              const verified = await verifyCachedLedgerEntry(token, {
                crypto: this.#crypto,
                yield: opts?.yield,
              })
              if (verified == null) continue
              resolved.set(id, ledgerLogEntry({ entryID: id, token, verified }))
            }
            const stillMissing = missing.filter((id) => !resolved.has(id))
            if (stillMissing.length > 0) {
              throw new MissingLedgerEntriesError(stillMissing)
            }
          }
          const ordered: Array<LedgerLogEntry> = ids.map((id) => {
            const input = resolved.get(id)
            if (input == null) throw new MissingLedgerEntriesError([id])
            return input
          })

          const foldResult = await foldEnvelope({
            controllerHeadCache: opts?.controllerHeadCache,
            tokens,
            crypto: this.#crypto,
            yield: opts?.yield,
            anchor: this.#anchor,
            baseRoster: this.#roster,
            baseRegistry: this.#registry,
            baseHub: this.#hub,
            baseRemoved: this.#removed,
            baseEntryIDs: new Set(this.#ledger.map(({ entryID }) => entryID)),
            entries: ordered,
            groupID: this.groupID,
            context:
              this.#anchor.controller == null
                ? undefined
                : {
                    controllerID: this.#anchor.controller,
                    memberController: (did) => this.bindingOfDID(did)?.controller,
                  },
          })
          if (!foldResult.ok) {
            precomputedReject = true
            capture.proofError = foldResult.error
          } else {
            candidateRoster = foldResult.roster
            candidateRegistry = foldResult.registry
            candidateHub = foldResult.hub
            candidateRemoved = foldResult.removed
            surfaced = foldResult.surfaced
            acceptedEntries = ordered

            const proofCtx = {
              bindingOfDID: (d: string) => this.bindingOfDID(d),
              controllerOf: (d: string) => controllerOf({ registry: this.#registry, deviceDID: d }),
            }
            for (const { verified } of acceptedEntries) {
              if (verified.entry.type !== DEVICE_ENTRY_TYPE) continue
              if (
                this.#anchor.controller != null &&
                (verified.entry.value as DeviceValue).op !== 'beacon'
              ) {
                continue
              }
              const ok = await verifyDeviceEntry({
                verified: verified as VerifiedLedgerEntry<DeviceValue>,
                ctx: proofCtx,
                options: {
                  controllerHeadCache: opts?.controllerHeadCache,
                  resolveControllerChain: this.#resolveControllerChain,
                  registry: candidateRegistry,
                  crypto: this.#crypto,
                  yield: opts?.yield,
                },
              })
              if (!ok) {
                precomputedReject = true
                break
              }
            }
          }
        }
      }
    }

    const enactedDeviceEntries = acceptedEntries
      .filter(({ verified }) => verified.entry.type === DEVICE_ENTRY_TYPE)
      .map(({ verified }) => ({
        subject: normalizeDID(verified.entry.subject),
        op: (verified.entry.value as DeviceValue).op,
      }))
    const context = buildCommitPolicyContext(this, {
      baseRoster: this.#roster,
      candidateRoster,
      entryIDs: envelopeIDs,
      enactedDeviceEntries,
      enactedRemovals: enactedRemovalsIn(acceptedEntries.map(({ verified }) => verified)),
      ...(externalCommitDID !== undefined && { externalCommitDID }),
    })

    let gate: LifecycleGate | undefined
    try {
      const externalLeaf = readExternalLeaf(decoded)
      gate = await prepareLifecycleGate({
        controllerHeadCache: opts?.controllerHeadCache,
        tokens,
        group: this,
        yield: opts?.yield,
        entries: acceptedEntries.map(({ verified }) => verified),
        entryIDs: acceptedEntries.map(({ entryID }) => entryID),
        candidateRegistry,
        context,
        externalLeaf,
      })
    } catch (error) {
      if (error instanceof ControllerHeadUnavailableError) throw error
      precomputedReject = true
      capture.reason = rejectionReason(error)
      if (error instanceof RevokeProofError || error instanceof LeaveEntryError)
        capture.proofError = error
      if (error instanceof LeafBindingError) capture.bindingError = error
    }
    let judged: IncomingFacts | undefined
    let gateRejection: { error: unknown } | undefined
    const prejudge = async (incoming: IncomingFacts): Promise<void> => {
      judged = incoming
      if (precomputedReject) return
      try {
        if (incoming.kind === 'commit') {
          for (const proposal of incoming.proposals) {
            if (proposal.kind !== 'add' || proposal.leaf.identity == null) continue
            const binding = parseMLSCredentialIdentity(proposal.leaf.identity).controller
            advanceTokenSet({
              held: new Map(),
              carried: tokenSetOf(proposal.tokens),
              cited: citedTokenDigests({
                leaves: [{ ...binding, leafKey: proposal.leaf.signaturePublicKey }],
                ledger: [],
              }),
            })
          }
          tokens.carried = tokenSetOf([
            ...tokens.carried.values(),
            ...incoming.proposals.flatMap((proposal) =>
              proposal.kind === 'add' ? proposal.tokens : [],
            ),
          ])
        }
        await gate?.check(incoming)
      } catch (error) {
        if (error instanceof ControllerHeadUnavailableError) throw error
        gateRejection = { error }
      }
    }
    const combined: ReceiveCallback = (incoming) => {
      if (precomputedReject) {
        capture.reason ??=
          capture.proofError == null ? 'invalid' : rejectionReason(capture.proofError)
        return 'reject'
      }
      if (judged?.kind !== incoming.kind) {
        capture.reason ??= 'invalid'
        return 'reject'
      }
      if (gateRejection != null) {
        const { error } = gateRejection
        capture.reason = rejectionReason(error)
        if (error instanceof RevokeProofError || error instanceof LeaveEntryError)
          capture.proofError = error
        if (error instanceof LeafBindingError) capture.bindingError = error
        return 'reject'
      }
      const projected = toIncomingChange(incoming)
      if (checkCreatorManagedChange({ incoming: projected, context }) === 'reject') {
        capture.ruleError = creatorManagedRefusal()
        return 'reject'
      }
      if (callerPolicy != null) return callerPolicy(projected, context)
      return this.#anchor.controller == null
        ? defaultCommitPolicy({ incoming: projected, context })
        : 'accept'
    }

    const applyOnAccept = async (notify = true): Promise<() => void> => {
      const ledger = [...this.#ledger]
      for (const { token, verified, entryID } of acceptedEntries) {
        ledger.push(ledgerLogEntry({ entryID, token, verified }))
      }
      const folded = await foldLedgerControl({
        ledger,
        anchor: this.#anchor,
        groupID: this.groupID,
        tokens,
        options: {
          controllerHeadCache: opts?.controllerHeadCache,
          crypto: this.#crypto,
          yield: opts?.yield,
        },
      })
      const registry = await registryWithTreeBindings({
        registry: folded.registry,
        tree: stateLeafTree(this.#checkpoint.state),
        anchor: this.#anchor,
        options: {
          controllerHeadCache: opts?.controllerHeadCache,
          resolveControllerChain: this.#resolveControllerChain,
          crypto: this.#crypto,
          yield: opts?.yield,
        },
      })
      const admission = await computeAdmission({
        controllerHeadCache: opts?.controllerHeadCache,
        resolveControllerChain: this.#resolveControllerChain,
        state: this.#checkpoint.state,
        tokenLookup: () => tokens,
        anchor: this.#anchor,
        registry,
        crypto: this.#crypto,
        yield: opts?.yield,
      })
      this.#capabilityTokens = advanceTokenSet({
        ...(stateRemoved(this.#checkpoint.state)
          ? { held: new Map([...tokens.held, ...tokens.carried]), carried: new Map() }
          : tokens),
        cited: citedTokenDigests({
          leaves: treeBindings(treeView(this.#checkpoint.state)),
          ledger,
        }),
      })
      this.#ledger = freezeSnapshot(ledger)
      for (const { token, verified, entryID } of acceptedEntries) {
        this.#entryBodies.set(entryID, { token, verified })
      }
      this.#roster = copyRoster(candidateRoster)
      this.#registry = copyRegistry(registry)
      this.#hub = immutableSnapshot(candidateHub)
      this.#removed = candidateRemoved
      this.#admission = admission
      const emit = () => {
        this.#notifyAccepted(
          surfaced,
          acceptedEntries
            .filter(({ verified }) => verified.entry.type === DEVICE_ENTRY_TYPE)
            .map(({ verified }) => verified),
        )
      }
      if (notify) emit()
      return emit
    }

    return {
      tokens,
      candidateRegistry,
      callback: wrapCommitPolicy(combined, capture),
      prejudge,
      capture,
      applyOnAccept,
      postApply: async (state, bindings) => {
        await gate?.postApply(state)
        const leaves = stateRemoved(state)
          ? [...treeView(state).leaves()].map((leaf) => {
              const parsed = parseMLSCredentialIdentity(leaf.identity)
              return (
                bindings.get(normalizeDID(parsed.id)) ?? {
                  ...parsed.controller,
                  leafKey: leaf.signaturePublicKey,
                }
              )
            })
          : treeBindings(treeView(state))
        advanceTokenSet({
          ...tokens,
          cited: citedTokenDigests({
            leaves,
            ledger: [...this.#ledger, ...acceptedEntries],
          }),
        })
      },
    }
  }

  #didOfLeaf(leafIndex: number): string | undefined {
    for (const member of this.#iterateMembers()) {
      if (member.leafIndex === leafIndex) return member.id
    }
    return undefined
  }

  bindingOfDID(did: string): LeafBinding | undefined {
    const target = normalizeDID(did)
    for (const { leaf } of stateLeaves(this.#checkpoint.state)) {
      if (leaf.identity == null) continue
      let parsed: MLSCredentialIdentity
      try {
        parsed = parseMLSCredentialIdentity(leaf.identity)
      } catch {
        continue
      }
      if (normalizeDID(parsed.id) !== target) continue
      return {
        leafKey: leaf.signaturePublicKey,
        ...(parsed.controller != null
          ? {
              controller: parsed.controller.id,
              head: parsed.controller.head,
              capabilityDigest: parsed.controller.capabilityDigest,
              ...(parsed.controller.member == null ? {} : { member: parsed.controller.member }),
              ...(parsed.controller.iat == null ? {} : { iat: parsed.controller.iat }),
              ...(parsed.controller.holderGrantDigest == null
                ? {}
                : { holderGrantDigest: parsed.controller.holderGrantDigest }),
            }
          : {}),
      }
    }
    return undefined
  }

  async readCommitHeader(
    commit: Uint8Array,
    opts: YieldOptions = {},
  ): Promise<{
    epoch: bigint
    committerDID?: string
    committerLeafIndex?: number
    external?: boolean
  } | null> {
    return mutexFor(this).run(async () => {
      return await authenticatedCommitHeader({
        tokens: this.tokenLookup(),
        ledger: this.#ledger,
        state: this.#checkpoint.state,
        context: this.#context,
        commit,
        didOfLeaf: (index) => this.#didOfLeaf(index),
        opts,
      })
    })
  }

  async processMessage({
    message,
    ...opts
  }: GroupHandleProcessMessageParams): Promise<Uint8Array | null> {
    const controllerHeadCache = opts.controllerHeadCache ?? createControllerHeadCache()
    const decoded = decodeFrame(message)
    if (decoded == null) throw new Error('processMessage: failed to decode MLSMessage')
    return mutexFor(this).run(async () => {
      if (isCommitFrame(decoded)) assertStateHasNoPendingLeafProposals(this.#checkpoint.state)
      const proposalEpoch = readProposalEpoch(decoded)
      if (proposalEpoch != null && proposalEpoch < this.epoch) return null
      const { tokens, callback, prejudge, capture, applyOnAccept, postApply, candidateRegistry } =
        await this.#prepareCommitPipeline(decoded, { ...opts, controllerHeadCache })
      const previousCheckpoint = this.#checkpoint
      const previousState = previousCheckpoint.state
      const previousAdmission = this.#admission
      const application = readApplicationFrame(decoded)
      if (application != null) {
        const facts = await applicationSenderFacts({
          state: this.#checkpoint.state,
          context: this.#context,
          application,
        })
        await assertSenderNotLapsed({
          controllerHeadCache,
          group: this,
          tokens: this.tokenLookup(application.epoch),
          yield: opts.yield,
          ...facts,
        })
      }
      let result: ProcessedFrame
      const verifiedBindings = new Map<string, LeafBinding>()
      const limits = bindingLimitsOf(this.#anchor)
      try {
        result = await processFrame({
          state: this.#checkpoint.state,
          context: credentialContext(this.#context, async (item) => {
            try {
              const retained =
                item.previous != null && isUnchangedCredential(item.previous, item.leaf)
              await item.leaf.verify({
                controllerHeadCache,
                resolveControllerChain: this.#resolveControllerChain,
                tokens: () => tokens,
                crypto: this.#crypto,
                yield: opts?.yield,
                deviceDenySet: () => denySetOf(candidateRegistry),
                judging: () => ({
                  registry: this.#anchor.controller == null ? undefined : candidateRegistry,
                  stage: 'full',
                  mode: retained ? 'retain' : 'admit',
                }),
                mayKeepDeniedIssuer: () => this.#anchor.controller != null && retained,
                leafLifetime: () => limits.leafLifetime,
                trustedGrantLifetime: () => limits.trustedGrantLifetime,
                directGrantsOnly: () => limits.directGrantsOnly,
              })
              if (item.leaf.identity != null) {
                const parsed = parseMLSCredentialIdentity(item.leaf.identity)
                verifiedBindings.set(normalizeDID(parsed.id), {
                  ...parsed.controller,
                  leafKey: item.leaf.signaturePublicKey,
                })
              }
              return true
            } catch (error) {
              if (error instanceof ControllerHeadUnavailableError) throw error
              capture.reason = rejectionReason(error)
              if (error instanceof LeafBindingError) {
                capture.bindingError = error
                throw error
              }
              return false
            }
          }),
          frame: decoded,
          callback,
          prejudge,
        })
      } catch (error) {
        if (error instanceof ControllerHeadUnavailableError) throw error
        if (application != null || error instanceof StandaloneProposalRefusedError) throw error
        const rejection = new CommitRejectedError({
          proposals: capture.rejected?.proposals ?? [],
          senderLeafIndex: capture.rejected?.senderLeafIndex,
          reason: capture.reason ?? 'invalid',
        })
        rejection.cause = capture.bindingError ?? error
        if (error instanceof Error) rejection.message += `: ${error.message}`
        throw rejection
      }
      if (result.kind === 'newState' && result.actionTaken === 'reject') {
        zeroFreshSecrets(previousState, result.newState)
        const rejection = new CommitRejectedError({
          proposals: capture.rejected?.proposals ?? [],
          senderLeafIndex: capture.rejected?.senderLeafIndex,
          reason: capture.reason ?? 'policy',
        })
        const cause = capture.proofError ?? capture.bindingError ?? capture.ruleError
        if (cause != null) rejection.cause = cause
        throw rejection
      }
      if (result.kind === 'newState') {
        try {
          await postApply(result.newState, verifiedBindings)
        } catch (error) {
          zeroFreshSecrets(previousState, result.newState)
          if (error instanceof ControllerHeadUnavailableError) throw error
          const rejection = new CommitRejectedError({
            proposals: capture.rejected?.proposals ?? [],
            senderLeafIndex: capture.rejected?.senderLeafIndex,
            reason: rejectionReason(error),
          })
          rejection.cause = error
          throw rejection
        }
      }
      this.#checkpoint = {
        recoveryReceipts: this.#checkpoint.recoveryReceipts,
        state: result.newState,
        reservation:
          stateEpoch(result.newState) === stateEpoch(previousState)
            ? this.#checkpoint.reservation
            : null,
      }
      if (result.kind === 'applicationMessage') {
        zeroAll(result.consumed)
        return result.message
      }
      const previousTokenHistory = this.#capabilityTokenHistory
      const previousTokens = this.#capabilityTokens
      const previousLedger = this.#ledger
      const previousEntryBodies = this.#entryBodies
      const previousRoster = this.#roster
      const previousRegistry = this.#registry
      const previousHub = this.#hub
      const previousRemoved = this.#removed
      const previousTransition = this.#lastTransition
      this.#lastTransition =
        leafTransition({
          groupID: this.groupID,
          before: previousState,
          after: result.newState,
        }) ?? previousTransition
      this.#ledger = previousLedger
      this.#entryBodies = new Map(previousEntryBodies)
      let notify: () => void
      try {
        notify = await applyOnAccept(false)
        this.#capabilityTokenHistory = tokenHistoryFor({
          group: this,
          state: result.newState,
          epoch: stateEpoch(previousState),
          tokens: previousTokens,
        })
        await opts.persist?.(this)
      } catch (error) {
        zeroFreshSecrets(previousState, this.#checkpoint.state)
        this.#checkpoint = previousCheckpoint
        this.#capabilityTokenHistory = previousTokenHistory
        this.#capabilityTokens = previousTokens
        this.#ledger = previousLedger
        this.#entryBodies = previousEntryBodies
        this.#roster = previousRoster
        this.#registry = previousRegistry
        this.#hub = previousHub
        this.#removed = previousRemoved
        this.#admission = previousAdmission
        this.#lastTransition = previousTransition
        throw error
      }
      zeroAll(result.consumed)
      notify()
      return null
    })
  }
}

export function buildCommitPolicyContext(
  handle: GroupHandle,
  args: {
    baseRoster: RosterState
    candidateRoster: RosterState
    entryIDs: Array<string>
    enactedDeviceEntries: Array<{ subject: string; op: DeviceOp }>
    enactedRemovals: Array<EnactedRemoval>
    externalCommitDID?: string
  },
): CommitPolicyContext {
  const leafToDID = new Map<number, string>()
  for (const member of handle.listMembers()) leafToDID.set(member.leafIndex, member.id)
  const headExt = readLedgerHeadExtension(handle)
  const currentHead =
    headExt != null && headExt.data instanceof Uint8Array ? decodeLedgerHead(headExt.data) : null
  const expectedHeadExtensionData =
    currentHead == null
      ? new Uint8Array()
      : encodeLedgerHead(extendHead({ head: currentHead.head, entryIDs: args.entryIDs }))
  return {
    epoch: handle.epoch,
    baseRoster: args.baseRoster,
    candidateRoster: args.candidateRoster,
    didOfLeaf: (leafIndex: number) => leafToDID.get(leafIndex),
    controllerOf: (did: string) => {
      const record = handle.registry.devices.get(normalizeDID(did))
      return record != null && record.status === 'active' ? record.controller : undefined
    },
    currentExtensions: handle.extensions(),
    expectedHeadExtensionData,
    commitEnactsEntries: args.entryIDs.length > 0,
    enactedDeviceEntries: args.enactedDeviceEntries,
    enactsOnlyDeviceEntries:
      args.entryIDs.length > 0 && args.enactedDeviceEntries.length === args.entryIDs.length,
    removedDIDs: handle.removedDIDs,
    enactedRemovals: args.enactedRemovals,
    ...(handle.anchor.creatorManaged === true && { creatorDID: handle.anchor.creatorDID }),
    ...(args.externalCommitDID !== undefined && { externalCommitDID: args.externalCommitDID }),
  }
}

export function assertCreatorManagedChange(
  facts: IncomingFacts,
  context: CommitPolicyContext,
): void {
  if (context.creatorDID == null) return
  const incoming = toIncomingChange(facts)
  if (checkCreatorManagedChange({ incoming, context }) === 'accept') return
  const committer = incoming.kind === 'commit' ? incoming.committer : incoming.proposal.sender
  const rejection = new CommitRejectedError({
    proposals: incoming.kind === 'commit' ? incoming.proposals : [incoming.proposal],
    senderLeafIndex: committer?.kind === 'member' ? committer.leafIndex : undefined,
  })
  rejection.cause = creatorManagedRefusal()
  throw rejection
}

export type DeriveGroupParams = {
  group: GroupHandle
  state: EngineState
  capabilityTokens?: Array<string>
  options?: YieldOptions & ControllerHeadResolutionOptions
}

export async function deriveGroup({
  group,
  state,
  capabilityTokens,
  options,
}: DeriveGroupParams): Promise<GroupHandle> {
  if (stateEpoch(state) <= group.epoch) throw new Error('Derived group epoch must advance')
  const derived = await createGroupHandle({
    controllerHeadCache: options?.controllerHeadCache,
    state: structuredClone(state),
    recoveryReceipts: group.recoveryReceipts,
    capabilityTokenHistory: tokenHistoryFor({
      group,
      state,
      epoch: group.epoch,
      tokens: group.capabilityTokens,
    }),
    capabilityTokens:
      capabilityTokens == null ? group.capabilityTokens : tokenSetOf(capabilityTokens),
    resolveControllerChain: group.resolveControllerChain,
    resolveCarriedTokens: group.resolveCarriedTokens,
    credential: group.credential,
    context: deriveEngineContext({
      source: engineContextFor(group),
      anchor: group.anchor,
      options: {
        resolveControllerChain: group.resolveControllerChain,
        crypto: group.crypto,
      },
    }),
    crypto: group.crypto,
    yield: options?.yield,
    ledger: group.ledger,
    commitPolicy: group.commitPolicy,
    resolveLedgerEntries: group.resolveLedgerEntries,
    onLedgerEntries: group.onLedgerEntries,
    events: emitterOf(group),
    speculative: true,
    lastTransition: leafTransition({
      groupID: group.groupID,
      before: engineStateFor(group),
      after: state,
    }),
  })
  inheritEncryptionPermit({ source: group, target: derived })
  return derived
}

type InheritEncryptionPermitParams = { source: GroupHandle; target: GroupHandle }

function inheritEncryptionPermit({ source, target }: InheritEncryptionPermitParams): void {
  const permit = handleInternals(source).encryptionPermit()
  if (permit != null) target.restrictEncryption(permit)
}

export async function createGroupHandle(params: GroupHandleParams): Promise<GroupHandle> {
  return createGroupHandleWithControl({ params, recordedControlOnly: false })
}

export async function createRecordedControlGroupHandle(
  params: GroupHandleParams,
): Promise<GroupHandle> {
  return createGroupHandleWithControl({ params, recordedControlOnly: true })
}

async function createGroupHandleWithControl({
  params,
  recordedControlOnly,
}: {
  params: GroupHandleParams
  recordedControlOnly: boolean
}): Promise<GroupHandle> {
  assertStateHasNoPendingLeafProposals(params.state)
  params = {
    ...params,
    ledger: params.ledger?.map(snapshotLedgerEntry),
  }
  const anchor = readGroupAnchor({ extensions: () => fromEngineExtensions(params.state) })
  if (anchor == null) {
    throw new Error('group has no anchor extension; cannot seed a control roster')
  }
  readHubControllerKey({ anchor, extensions: () => fromEngineExtensions(params.state) })
  const crypto = params.crypto ?? deviceDenyHolderFor(params.context)?.crypto
  const resolveControllerChain =
    params.resolveControllerChain ?? deviceDenyHolderFor(params.context)?.resolveControllerChain
  const controllerHeadCache = params.controllerHeadCache ?? createControllerHeadCache()
  const options = { crypto, yield: params.yield, resolveControllerChain, controllerHeadCache }
  const folded = await foldLedgerControl({
    ledger: [...(params.ledger ?? [])],
    anchor,
    groupID: params.credential.groupID,
    tokens: { held: params.capabilityTokens ?? new Map(), carried: new Map() },
    options,
  })
  const registry = recordedControlOnly
    ? folded.registry
    : await registryWithTreeBindings({
        registry: folded.registry,
        tree: stateLeafTree(params.state),
        anchor,
        options,
      })
  const admission = recordedControlOnly
    ? undefined
    : await computeAdmission({
        ...options,
        state: params.state,
        tokenLookup: () => ({ held: params.capabilityTokens ?? new Map(), carried: new Map() }),
        anchor,
        registry,
        crypto,
        yield: params.yield,
      })
  const seeded: FoldedGroupHandleParams = {
    ...params,
    crypto,
    [FOLDED_CONTROL]: {
      anchor,
      roster: folded.roster,
      registry,
      hub: folded.hub,
      removed: folded.removed,
      admission,
    },
  }
  return new GroupHandle(constructionToken(seeded))
}

export function engineStateFor(group: GroupHandle): EngineState {
  return handleInternals(group).checkpoint().state
}
export function engineContextFor(group: GroupHandle): EngineContext {
  return handleInternals(group).context()
}

export type TokenHistoryForParams = {
  group: GroupHandle
  state: EngineState
  epoch: bigint
  tokens: TokenSet
}

function tokenHistoryFor({
  group,
  state,
  epoch,
  tokens,
}: TokenHistoryForParams): ReadonlyMap<bigint, TokenSet> {
  const history = new Map(group.capabilityTokenHistory)
  history.set(epoch, tokens)
  const retained = new Set(retainedEpochs(state))
  return new Map([...history].filter(([epoch]) => retained.has(epoch)))
}
