import type { CryptoProvider } from '@kokuin/crypto'
import {
  assertTimeClaimsValid,
  type CryptoOptions,
  decodeSignedToken,
  normalizeDID,
} from '@kokuin/token'
import { createMutex, type Mutex, maybeYield } from '@sozai/async'
import { equalBytes } from '@sozai/bytes'
import { toB64 } from '@sozai/codec'
import { EventEmitter, type EventsSource } from '@sozai/event'
import {
  contentTypes,
  createApplicationMessage,
  createProposal,
  decode,
  defaultCredentialTypes,
  defaultKeyRetentionConfig,
  defaultProposalTypes,
  encode,
  type IncomingMessageAction,
  type IncomingMessageCallback,
  isDefaultCredential,
  isDefaultProposal,
  type LeafNode,
  leafNodeSources,
  type MlsContext,
  type MlsFramedMessage,
  mlsExporter,
  mlsMessageDecoder,
  mlsMessageEncoder,
  processMessage as mlsProcessMessage,
  nodeTypes,
  type ProcessMessageResult,
  type ProposalWithSender,
  type SecretTree,
  senderTypes,
  UsageError,
  wireformats,
} from 'ts-mls'

import { type GroupAnchor, readGroupAnchor } from './anchor.js'
import { batchAuthService, verifyLeafCredential } from './authentication.js'
import { type ClientState, encodeClientState } from './codec.js'
import {
  didFromCredential,
  type GroupMember,
  type MemberCredential,
  parseMLSCredentialIdentity,
} from './credential.js'
import { type LeafBinding, verifyDeviceEntry } from './device-proof.js'
import { toPendingProposals } from './engine/proposals.js'
import {
  canAdvanceSender,
  ownLeafIndex,
  ownSenderGeneration,
  receiveGenerations,
  receiveUnusedGenerations,
} from './engine/state-facts.js'
import { decodeControlEnvelope } from './envelope.js'
import { foldEnvelope, GROUP_TYPE_PREFIX } from './envelope-fold.js'
import {
  DecryptSenderMismatchError,
  HandshakeReservationError,
  HandshakeWindowConfigError,
  HandshakeWindowError,
  LeafBindingError,
  LeafLapsedError,
  RevokeProofError,
  StandaloneProposalRefusedError,
} from './errors.js'
import type { FoldInput } from './fold.js'
import {
  copyClientConfig,
  createMlsContext,
  deviceDenyHolderFor,
  kumiaiClientConfig,
  withJudging,
} from './group-context.js'
import { readMessageEpoch } from './group-info.js'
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
import { ledgerEntryDigest, type VerifiedLedgerEntry, verifyLedgerEntry } from './ledger.js'
import {
  assertSenderNotLapsed,
  type CommitRejectionReason,
  type IncomingMessage,
  isLapsed,
  isUnchangedCredential,
  type LifecycleGate,
  leafAt,
  prepareLifecycleGate,
  rejectionReason,
} from './lifecycle.js'
import type { ProofRef } from './member-root.js'
import { assertNoPendingLeafProposals } from './pending-proposals.js'
import {
  type CommitPolicyContext,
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
  foldControl,
  isDeviceValue,
  mayReadmitResetDevice,
  recordedLogOf,
  revocationOf,
} from './registry.js'
import type { RosterState } from './roster.js'
import { advanceSendingRatchet } from './secret-tree.js'
import { type PrivateCommitFrame, readSenderLeafIndex } from './sender-data.js'
import type { PendingProposal, YieldOptions } from './types.js'

const MUTEXES = new WeakMap<GroupHandle, Mutex>()

const CLONE_SOURCE = Symbol('cloneSource')
type CloneGroupHandleParams = GroupHandleParams & { [CLONE_SOURCE]: GroupHandle }
const FOLDED_CONTROL = Symbol('foldedControl')
type FoldedControl = {
  anchor: GroupAnchor
  roster: RosterState
  registry: DeviceRegistry
  admission: SendAdmission
}
type FoldedGroupHandleParams = GroupHandleParams & { [FOLDED_CONTROL]: FoldedControl }

async function computeAdmission(
  view: Pick<GroupHandle, 'state' | 'anchor' | 'registry'> & CryptoOptions & YieldOptions,
): Promise<SendAdmission> {
  const leaf = leafAt(view.state.ratchetTree, view.state.privatePath.leafIndex)
  const epoch = Number(view.state.groupContext.epoch)
  return Object.freeze(
    leaf != null && (await isLapsed(view, leaf, view.registry, view))
      ? { epoch, admissible: false, reason: 'lapsed' }
      : { epoch, admissible: true },
  )
}

const HISTORICAL_REGISTRIES = new WeakMap<GroupHandle, Map<string, DeviceRegistry>>()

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
    cache = new Map()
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
    await foldLedgerControl(group.ledger.slice(0, length), group.anchor, group.groupID, {
      crypto: group.crypto,
      yield: options?.yield,
    })
  ).registry
  cache.set(key, registry)
  if (cache.size > 8) {
    const oldest = cache.keys().next().value
    if (oldest != null) cache.delete(oldest)
  }
  return registry
}

const HANDSHAKE_WINDOW_DIVISOR = 2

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
  | { epoch: number; admissible: true }
  | { epoch: number; admissible: false; reason: 'lapsed' }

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

function zeroFreshSecrets(
  prior: SecretTree,
  next: SecretTree,
  consumed: Array<Uint8Array> = [],
): void {
  const held = new Set<Uint8Array>()
  for (const secret of Object.values(prior.intermediateNodes)) held.add(secret)
  for (const leaf of Object.values(prior.leafNodes)) {
    held.add(leaf.application.secret)
    held.add(leaf.handshake.secret)
    for (const secret of Object.values(leaf.application.unusedGenerations))
      held.add(secret.key).add(secret.nonce)
    for (const secret of Object.values(leaf.handshake.unusedGenerations))
      held.add(secret.key).add(secret.nonce)
  }
  const fresh = [...Object.values(next.intermediateNodes), ...consumed]
  for (const leaf of Object.values(next.leafNodes)) {
    fresh.push(leaf.application.secret, leaf.handshake.secret)
  }
  for (const secret of fresh) if (!held.has(secret)) secret.fill(0)
}

function checkCanSendApplicationMessages(state: ClientState): void {
  if (Object.keys(state.unappliedProposals).length !== 0) {
    throw new UsageError('Cannot send application message with unapplied proposals')
  }
  if (state.groupActiveState.kind === 'suspendedPendingReinit') {
    throw new UsageError('Cannot send messages while Group is suspended pending reinit')
  }
  if (state.groupActiveState.kind === 'removedFromGroup') {
    throw new UsageError('Cannot send messages after being removed from group')
  }
}

export type CommitRejectedErrorParams = {
  proposals: Array<ProposalWithSender>
  senderLeafIndex?: number
  reason?: CommitRejectionReason
}

export class CommitRejectedError extends Error {
  #proposals: Array<ProposalWithSender>
  #senderLeafIndex?: number
  #reason: CommitRejectionReason

  constructor({ proposals, senderLeafIndex, reason = 'policy' }: CommitRejectedErrorParams) {
    super('Commit rejected by group commit policy')
    this.name = 'CommitRejectedError'
    this.#reason = reason
    this.#proposals = proposals
    this.#senderLeafIndex = senderLeafIndex
  }

  get reason(): CommitRejectionReason {
    return this.#reason
  }

  get proposals(): Array<ProposalWithSender> {
    return this.#proposals
  }

  get senderLeafIndex(): number | undefined {
    return this.#senderLeafIndex
  }
}

type RejectedCommit = { proposals: Array<ProposalWithSender>; senderLeafIndex?: number }

type CommitCapture = {
  rejected?: RejectedCommit
  proofError?: RevokeProofError
  bindingError?: LeafBindingError
  reason?: CommitRejectionReason
}

type CommitPipeline = {
  candidateRegistry: DeviceRegistry
  callback: IncomingMessageCallback | undefined
  prejudge: (incoming: IncomingMessage) => Promise<void>
  capture: CommitCapture
  applyOnAccept: (notify?: boolean) => Promise<() => void>
  postApply: (state: ClientState) => Promise<void>
}

function wrapCommitPolicy(
  callback: IncomingMessageCallback | undefined,
  capture: { rejected?: RejectedCommit },
): IncomingMessageCallback | undefined {
  if (callback == null) return undefined
  return (incoming) => {
    const action = callback(incoming)
    if (incoming.kind === 'commit') {
      const senderLeafIndex =
        incoming.senderLeafIndex == null ? undefined : Number(incoming.senderLeafIndex)
      capture.rejected = { proposals: incoming.proposals, senderLeafIndex }
    }
    return action
  }
}

function readPrivateCommit(decoded: unknown): { authenticatedData: Uint8Array } | undefined {
  if (decoded == null || typeof decoded !== 'object') return undefined
  const frame = decoded as { wireformat?: unknown; privateMessage?: unknown }
  if (frame.wireformat !== wireformats.mls_private_message) return undefined
  const pm = frame.privateMessage as
    | { contentType?: unknown; authenticatedData?: unknown }
    | undefined
  if (pm == null || pm.contentType !== contentTypes.commit) return undefined
  const data = pm.authenticatedData
  return { authenticatedData: data instanceof Uint8Array ? data : new Uint8Array() }
}

function readPrivateFrame(decoded: unknown, contentType: number): PrivateCommitFrame | undefined {
  if (decoded == null || typeof decoded !== 'object') return undefined
  const frame = decoded as { wireformat?: unknown; privateMessage?: unknown }
  if (frame.wireformat !== wireformats.mls_private_message) return undefined
  const pm = frame.privateMessage as
    | {
        groupId?: unknown
        epoch?: unknown
        contentType?: unknown
        encryptedSenderData?: unknown
        ciphertext?: unknown
        authenticatedData?: unknown
      }
    | undefined
  if (pm == null || pm.contentType !== contentType) return undefined
  if (
    !(pm.groupId instanceof Uint8Array) ||
    typeof pm.epoch !== 'bigint' ||
    !(pm.encryptedSenderData instanceof Uint8Array) ||
    !(pm.ciphertext instanceof Uint8Array) ||
    !(pm.authenticatedData instanceof Uint8Array)
  ) {
    return undefined
  }
  return {
    groupId: pm.groupId,
    epoch: pm.epoch,
    contentType: pm.contentType,
    encryptedSenderData: pm.encryptedSenderData,
    ciphertext: pm.ciphertext,
    authenticatedData: pm.authenticatedData,
  }
}

function readExternalCommit(decoded: unknown): { did: string | undefined } | undefined {
  if (decoded == null || typeof decoded !== 'object') return undefined
  const frame = decoded as { wireformat?: unknown; publicMessage?: unknown }
  if (frame.wireformat !== wireformats.mls_public_message) return undefined
  const pm = frame.publicMessage as { senderType?: unknown; content?: unknown } | undefined
  if (pm == null || pm.senderType !== senderTypes.new_member_commit) return undefined
  const content = pm.content as { contentType?: unknown; commit?: unknown } | undefined
  if (content == null || content.contentType !== contentTypes.commit) return undefined
  const commit = content.commit as { path?: unknown } | undefined
  const path = commit?.path as { leafNode?: unknown } | undefined
  if (path == null) return { did: undefined }
  const leafNode = path.leafNode as { credential?: unknown } | undefined
  const credential = leafNode?.credential as { identity?: unknown } | undefined
  if (credential == null || !(credential.identity instanceof Uint8Array)) {
    return { did: undefined }
  }
  try {
    return { did: parseMLSCredentialIdentity(credential.identity).id }
  } catch {
    return { did: undefined }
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
type LedgerTokenCache = Map<string, VerifiedLedgerEntry>
const DEFAULT_LEDGER_TOKEN_CACHE: LedgerTokenCache = new Map()
const PROVIDER_LEDGER_TOKEN_CACHES = new WeakMap<CryptoProvider, LedgerTokenCache>()

function ledgerTokenCache(options?: CryptoOptions): LedgerTokenCache {
  const crypto = options?.crypto
  if (crypto == null) return DEFAULT_LEDGER_TOKEN_CACHE
  let cache = PROVIDER_LEDGER_TOKEN_CACHES.get(crypto)
  if (cache == null) {
    cache = new Map()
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
  cache.delete(token)
  cache.set(token, verified)
  try {
    assertTimeClaimsValid({ payload: decodeSignedToken(token).payload })
    return structuredClone(verified)
  } catch {
    return null
  }
}

function cacheLedgerEntry(
  token: string,
  verified: VerifiedLedgerEntry,
  options?: CryptoOptions,
): void {
  const cache = ledgerTokenCache(options)
  cache.delete(token)
  cache.set(token, structuredClone(verified))
  if (cache.size > VERIFIED_LEDGER_TOKEN_CACHE_SIZE) {
    const oldest = cache.keys().next().value
    if (oldest != null) cache.delete(oldest)
  }
}

async function verifyCachedLedgerEntry(
  token: string,
  options?: CryptoOptions & YieldOptions,
): Promise<VerifiedLedgerEntry | null> {
  const cached = cachedLedgerEntry(token, options)
  if (cached !== undefined) return cached
  const verified = await verifyLedgerEntry({ token, ...options })
  if (verified != null) cacheLedgerEntry(token, verified, options)
  return verified
}

function ledgerLogEntry(
  entryID: string,
  token: string,
  verified: VerifiedLedgerEntry,
): LedgerLogEntry {
  const held = { entryID, token, verified }
  VERIFIED_LEDGER_ENTRIES.set(verified, { token, verified: structuredClone(verified) })
  return held
}

async function registryWithTreeBindings(
  registry: DeviceRegistry,
  tree: ClientState['ratchetTree'],
  anchor: GroupAnchor,
  options?: CryptoOptions & YieldOptions,
): Promise<DeviceRegistry> {
  if (anchor.controller == null) return registry
  const devices = new Map(registry.devices)
  for (const node of tree) {
    if (
      node?.nodeType !== nodeTypes.leaf ||
      !isDefaultCredential(node.leaf.credential) ||
      node.leaf.credential.credentialType !== defaultCredentialTypes.basic
    )
      continue
    let parsed: ReturnType<typeof parseMLSCredentialIdentity>
    try {
      parsed = parseMLSCredentialIdentity(node.leaf.credential.identity)
    } catch {
      continue
    }
    if (!(await mayReadmitResetDevice(registry, parsed, options))) continue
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

async function foldLedgerControl(
  ledger: ReadonlyArray<LedgerLogEntry>,
  anchor: GroupAnchor,
  groupID: string,
  options?: CryptoOptions & YieldOptions,
): Promise<{ roster: RosterState; registry: DeviceRegistry }> {
  const entries = ledger.map(({ verified, entryID }) => ({ verified, entryID }) as FoldInput)
  return await foldControl({ entries, anchor, groupID, ...options })
}

export type GroupHandleParams = CryptoOptions &
  YieldOptions & {
    state: ClientState
    credential: MemberCredential
    context: MlsContext
    ledger?: ReadonlyArray<LedgerLogEntry>
    commitPolicy?: IncomingMessageCallback
    resolveLedgerEntries?: (ids: Array<string>) => Promise<Array<string>>
    onLedgerEntries?: (entries: Array<VerifiedLedgerEntry>) => void
    events?: EventEmitter<GroupHandleEvents>
    speculative?: boolean
  }

export type GroupHandleBootstrapLedgerParams = YieldOptions & {
  tokens: Array<string>
  persist?: (handle: GroupHandle) => Promise<void> | void
}

export type GroupHandleExportSecretParams = {
  label: string
  context: Uint8Array
  length?: number
}

export type GroupHandleEncryptParams = {
  plaintext: Uint8Array
  aad?: Uint8Array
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
  message: Uint8Array | MlsFramedMessage
  commitPolicy?: IncomingMessageCallback
  persist?: (handle: GroupHandle) => Promise<void> | void
}

export class GroupHandle {
  #state: ClientState
  #credential: MemberCredential
  #context: MlsContext
  #crypto: CryptoProvider | undefined
  #commitPolicy?: IncomingMessageCallback
  #resolveLedgerEntries?: (ids: Array<string>) => Promise<Array<string>>
  #onLedgerEntries?: (entries: Array<VerifiedLedgerEntry>) => void
  #anchor: GroupAnchor
  #ledger: Array<LedgerLogEntry>
  #entryBodies: Map<string, HeldLedgerEntry>
  #roster: RosterState
  #registry: DeviceRegistry
  #admission: SendAdmission
  #pendingControlEvents?: Array<VerifiedLedgerEntry>

  static async create(params: GroupHandleParams): Promise<GroupHandle> {
    assertNoPendingLeafProposals(params.state.unappliedProposals)
    const anchor = readGroupAnchor(params)
    if (anchor == null) {
      throw new Error('group has no anchor extension; cannot seed a control roster')
    }
    const crypto = params.crypto ?? deviceDenyHolderFor(params.context)?.crypto
    const folded = await foldLedgerControl(
      [...(params.ledger ?? [])],
      anchor,
      params.credential.groupID,
      { crypto, yield: params.yield },
    )
    const registry = await registryWithTreeBindings(
      folded.registry,
      params.state.ratchetTree,
      anchor,
      { crypto, yield: params.yield },
    )
    const admission = await computeAdmission({
      state: params.state,
      anchor,
      registry,
      crypto,
      yield: params.yield,
    })
    const seeded: FoldedGroupHandleParams = {
      ...params,
      crypto,
      [FOLDED_CONTROL]: { anchor, roster: folded.roster, registry, admission },
    }
    return new GroupHandle(seeded)
  }

  constructor(params: CloneGroupHandleParams | FoldedGroupHandleParams) {
    this.#state = params.state
    this.#credential = params.credential
    this.#context = params.context
    this.#context.clientConfig ??= kumiaiClientConfig()
    this.#crypto = params.crypto
    this.#commitPolicy = params.commitPolicy
    this.#resolveLedgerEntries = params.resolveLedgerEntries
    this.#onLedgerEntries = params.onLedgerEntries
    const source = (params as Partial<CloneGroupHandleParams>)[CLONE_SOURCE]
    if (source != null) {
      const snapshot = structuredClone({
        anchor: source.#anchor,
        ledger: source.#ledger,
        entryBodies: source.#entryBodies,
        roster: source.#roster,
        registry: source.#registry,
        admission: source.#admission,
      })
      this.#anchor = snapshot.anchor
      this.#ledger = snapshot.ledger
      this.#entryBodies = snapshot.entryBodies
      this.#roster = snapshot.roster
      this.#registry = snapshot.registry
      this.#admission = Object.freeze(snapshot.admission)
      for (const [index, held] of source.#ledger.entries()) {
        const copied = this.#ledger[index]
        const verified = VERIFIED_LEDGER_ENTRIES.get(held.verified)
        if (copied != null && verified != null) {
          VERIFIED_LEDGER_ENTRIES.set(copied.verified, structuredClone(verified))
        }
      }
    } else {
      const control = (params as FoldedGroupHandleParams)[FOLDED_CONTROL]
      this.#anchor = control.anchor
      this.#ledger = [...(params.ledger ?? [])]
      this.#entryBodies = new Map(
        this.#ledger.map(({ entryID, token, verified }) => [entryID, { token, verified }]),
      )
      this.#roster = control.roster
      this.#registry = control.registry
      this.#admission = control.admission
    }
    const anchor = this.#anchor
    const denyHolder = deviceDenyHolderFor(this.#context)
    if (denyHolder != null) {
      denyHolder.crypto = this.#crypto
      denyHolder.provider = () => this.currentDenySet()
      denyHolder.judging = () => ({
        registry: anchor.controller == null ? undefined : this.registry,
        stage: 'full',
        mode: 'admit',
      })
      denyHolder.leafLifetime =
        anchor.controller == null ? undefined : (anchor.leafLifetime ?? 86_400)
      denyHolder.trustedGrantLifetime =
        anchor.controller == null ? undefined : (anchor.trustedGrantLifetime ?? 2_592_000)
    }
    EMITTERS.set(this, params.events ?? new EventEmitter<GroupHandleEvents>())
    this.#pendingControlEvents = params.speculative ? [] : undefined
  }

  clone(options?: {
    resolveLedgerEntries?: (ids: Array<string>) => Promise<Array<string>>
    onLedgerEntries?: (entries: Array<VerifiedLedgerEntry>) => void
  }): GroupHandle {
    const context: MlsContext =
      deviceDenyHolderFor(this.#context) == null
        ? {
            ...this.#context,
            authService: {
              batchSize: this.#context.authService.batchSize,
              validateCredentialBatch: this.#context.authService.validateCredentialBatch.bind(
                this.#context.authService,
              ),
            },
          }
        : createMlsContext(this.#context.cipherSuite, this.#anchor, undefined, {
            crypto: this.#crypto,
          })
    const config = this.#context.clientConfig
    if (config != null) context.clientConfig = copyClientConfig(config)
    context.externalPsks = structuredClone(this.#context.externalPsks)
    const params: CloneGroupHandleParams = {
      [CLONE_SOURCE]: this,
      crypto: this.#crypto,
      state: structuredClone(this.#state),
      credential: structuredClone(this.#credential),
      context,
      commitPolicy: this.#commitPolicy,
      resolveLedgerEntries: options?.resolveLedgerEntries ?? this.#resolveLedgerEntries,
      onLedgerEntries: options?.onLedgerEntries ?? this.#onLedgerEntries,
    }
    return new GroupHandle(params)
  }

  sendAdmission(): SendAdmission {
    return this.#admission
  }

  confirmAdopted(): void {
    const pending = this.#pendingControlEvents
    this.#pendingControlEvents = undefined
    if (pending != null) this.emitControlEvents(pending)
  }

  get groupID(): string {
    return this.#credential.groupID
  }

  get epoch(): bigint {
    return this.#state.groupContext.epoch
  }

  get treeHash(): Uint8Array {
    return this.#state.groupContext.treeHash
  }

  pendingProposals(): Array<PendingProposal> {
    return toPendingProposals(this.#state.unappliedProposals)
  }

  get ownLeafIndex(): number {
    return ownLeafIndex(this.#state)
  }

  senderGeneration(): number {
    return ownSenderGeneration(this.#state)
  }

  receiveGenerations(): Map<number, number> {
    return receiveGenerations(this.#state)
  }

  receiveUnusedGenerations(): Map<number, Set<number>> {
    return receiveUnusedGenerations(this.#state)
  }

  get canAdvanceSender(): boolean {
    return canAdvanceSender(this.#state)
  }

  get credential(): MemberCredential {
    return this.#credential
  }

  get state(): ClientState {
    return this.#state
  }

  get context(): MlsContext {
    return this.#context
  }

  get crypto(): CryptoProvider | undefined {
    return this.#crypto
  }

  get commitPolicy(): IncomingMessageCallback | undefined {
    return this.#commitPolicy
  }

  get resolveLedgerEntries(): ((ids: Array<string>) => Promise<Array<string>>) | undefined {
    return this.#resolveLedgerEntries
  }

  get onLedgerEntries(): ((entries: Array<VerifiedLedgerEntry>) => void) | undefined {
    return this.#onLedgerEntries
  }

  get anchor(): GroupAnchor {
    return this.#anchor
  }

  get ledger(): ReadonlyArray<LedgerLogEntry> {
    return this.#ledger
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
      errors.push(error)
    }
    try {
      this.emitControlEvents(enactedDevice)
    } catch (error) {
      errors.push(error)
    }
    if (errors.length === 1) throw errors[0]
    if (errors.length > 1) throw new AggregateError(errors, 'host notifications failed')
  }

  async applyLedgerEntries(
    tokens: Array<string>,
    options?: YieldOptions,
  ): Promise<Array<VerifiedLedgerEntry>> {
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
          verified = structuredClone(held.verified)
        } else {
          verified = await verifyCachedLedgerEntry(token, {
            crypto: this.#crypto,
            yield: options?.yield,
          })
        }
        if (verified == null || verified.entry.groupID !== this.groupID) continue
        const entryID = ledgerEntryDigest(token)
        const entry = ledgerLogEntry(entryID, token, verified)
        candidates.push(entry)
        nextMemo[index] = VERIFIED_LEDGER_ENTRIES.get(verified)
        appended.push(verified)
      }
      const ledger = [...this.#ledger, ...candidates]
      const folded = await foldLedgerControl(ledger, this.#anchor, this.groupID, {
        crypto: this.#crypto,
        yield: options?.yield,
      })
      const registry = await registryWithTreeBindings(
        folded.registry,
        this.#state.ratchetTree,
        this.#anchor,
        { crypto: this.#crypto, yield: options?.yield },
      )
      const admission = await computeAdmission({
        state: this.#state,
        anchor: this.#anchor,
        registry,
        crypto: this.#crypto,
        yield: options?.yield,
      })
      this.#ledger = ledger
      for (const { entryID, token, verified } of candidates) {
        this.#entryBodies.set(entryID, { token, verified })
      }
      VERIFIED_LEDGER_TOKENS.set(tokens, { crypto: this.#crypto, held: nextMemo })
      this.#roster = folded.roster
      this.#registry = registry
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
        log.push(ledgerLogEntry(entryIDs[index] as string, token, verified))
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
        state: this.#state,
        ledger: this.#ledger,
        entryBodies: this.#entryBodies,
        roster: this.#roster,
        registry: this.#registry,
        admission: this.#admission,
      }
      const folded = await foldLedgerControl(log, this.#anchor, this.groupID, {
        crypto: this.#crypto,
        yield: opts?.yield,
      })
      const registry = await registryWithTreeBindings(
        folded.registry,
        this.#state.ratchetTree,
        this.#anchor,
        { crypto: this.#crypto, yield: opts?.yield },
      )
      const admission = await computeAdmission({
        state: this.#state,
        anchor: this.#anchor,
        registry,
        crypto: this.#crypto,
        yield: opts?.yield,
      })
      this.#ledger = log
      this.#entryBodies = new Map(
        log.map(({ entryID, token, verified }) => [entryID, { token, verified }]),
      )
      this.#roster = folded.roster
      this.#registry = registry
      this.#admission = admission
      try {
        await opts?.persist?.(this)
      } catch (error) {
        this.#state = previous.state
        this.#ledger = previous.ledger
        this.#entryBodies = previous.entryBodies
        this.#roster = previous.roster
        this.#registry = previous.registry
        this.#admission = previous.admission
        throw error
      }

      this.#notifyAccepted(surfaced, enactedDevice)
    })
  }

  get memberCount(): number {
    return this.#state.ratchetTree.filter(
      (node) => node != null && node.nodeType === nodeTypes.leaf,
    ).length
  }

  *#iterateMembers(): Generator<GroupMember> {
    const tree = this.#state.ratchetTree
    for (let i = 0; i < tree.length; i++) {
      const node = tree[i]
      if (node != null && node.nodeType === nodeTypes.leaf) {
        const credential = node.leaf.credential
        if ('identity' in credential) {
          let parsed: ReturnType<typeof parseMLSCredentialIdentity>
          try {
            parsed = parseMLSCredentialIdentity(credential.identity)
          } catch {
            continue
          }
          const controller = parsed.controller ? parsed.controller.id : undefined
          const beacon =
            controller != null
              ? beaconOf({ registry: this.#registry, controllerDID: controller })
              : undefined
          const admission =
            node.leaf.leafNodeSource === leafNodeSources.key_package
              ? toB64(node.leaf.hpkePublicKey)
              : undefined
          yield {
            leafIndex: i / 2,
            id: parsed.id,
            longForm: parsed.longForm ?? parsed.id,
            ...(controller ? { controller } : {}),
            ...(beacon ? { controllerBeacon: beacon } : {}),
            ...(admission != null ? { admission } : {}),
          }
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

  async exportSecret({
    label,
    context,
    length = 32,
  }: GroupHandleExportSecretParams): Promise<Uint8Array> {
    return await mlsExporter(
      this.#state.keySchedule.exporterSecret,
      label,
      context,
      length,
      this.#context.cipherSuite,
    )
  }

  async proposeSelfRemoval(options?: YieldOptions): Promise<{ frame: Uint8Array; epoch: bigint }> {
    return mutexFor(this).run(async () => {
      const senderLeafIndex = this.#state.privatePath.leafIndex
      const proposal = {
        proposalType: defaultProposalTypes.remove,
        remove: { removed: senderLeafIndex },
      }
      const gate = await prepareLifecycleGate({
        group: this,
        yield: options?.yield,
        entries: [],
        candidateRegistry: this.#registry,
        context: buildCommitPolicyContext(this, {
          baseRoster: this.#roster,
          candidateRoster: this.#roster,
          entryIDs: [],
          enactedDeviceEntries: [],
        }),
      })
      await gate.check({ kind: 'proposal', proposal: { proposal, senderLeafIndex } })
      const result = await createProposal({ context: this.#context, state: this.#state, proposal })
      this.#state = result.newState
      zeroAll(result.consumed)
      return { frame: encode(mlsMessageEncoder, result.message), epoch: this.epoch }
    })
  }

  async encrypt({ plaintext, ...opts }: GroupHandleEncryptParams): Promise<Uint8Array> {
    return mutexFor(this).run(async () => {
      const own = leafAt(this.#state.ratchetTree, this.#state.privatePath.leafIndex)
      if (own != null && (await isLapsed(this, own))) throw new LeafLapsedError('lapsed')
      const { newState, message, consumed } = await createApplicationMessage({
        context: this.#context,
        state: this.#state,
        message: plaintext,
        authenticatedData: opts?.aad ?? new Uint8Array(),
      })
      this.#state = newState
      zeroAll(consumed)
      return encode(mlsMessageEncoder, message)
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
      const own = leafAt(this.#state.ratchetTree, this.#state.privatePath.leafIndex)
      if (own != null && (await isLapsed(this, own))) throw new LeafLapsedError('lapsed')
      checkCanSendApplicationMessages(this.#state)
      const node = Number(this.#state.privatePath.leafIndex) * 2
      const current = this.#state.secretTree.leafNodes[node]?.application.generation ?? 0
      if (target <= current) return
      if (maxSteps != null && target - current > maxSteps) {
        throw new RangeError(
          `advanceSenderGeneration: ${target - current} steps exceed maxSteps ${maxSteps}`,
        )
      }
      const prior = this.#state
      let base = prior
      let retired: Array<Uint8Array> = []
      if (prior.secretTree.leafNodes[node] == null) {
        const { newState, consumed } = await createApplicationMessage({
          context: this.#context,
          state: prior,
          message: new Uint8Array(),
          authenticatedData: new Uint8Array(),
        })
        base = newState
        retired = consumed
      }
      const secretTree = base.secretTree
      const leaf = secretTree.leafNodes[node]
      if (leaf == null) throw new Error('unreachable: an encrypt derives the sender leaf')
      let advanced: Awaited<ReturnType<typeof advanceSendingRatchet>>
      try {
        advanced = await advanceSendingRatchet(this.#context, leaf.application, target)
      } catch (error) {
        if (base !== prior) zeroFreshSecrets(prior.secretTree, secretTree)
        throw error
      }
      this.#state = {
        ...base,
        secretTree: {
          ...secretTree,
          leafNodes: {
            ...secretTree.leafNodes,
            [node]: { ...leaf, application: advanced.ratchet },
          },
        },
      }
      zeroAll(retired)
      zeroAll(advanced.consumed)
    })
  }

  async reserveHandshakeGeneration(
    persist: (handle: GroupHandle) => Promise<void> | void,
  ): Promise<void> {
    return mutexFor(this).run(async () => {
      const prior = this.#state
      if (prior.groupActiveState.kind === 'suspendedPendingReinit') {
        throw new UsageError('Cannot send messages while Group is suspended pending reinit')
      }
      if (prior.groupActiveState.kind === 'removedFromGroup') {
        throw new UsageError('Cannot send messages after being removed from group')
      }
      const node = Number(prior.privatePath.leafIndex) * 2
      const leaf = prior.secretTree.leafNodes[node]
      const current = leaf?.handshake.generation ?? 0
      const reservation = prior.handshakeReservation
      if (
        reservation?.epoch === this.epoch &&
        reservation.generation === current &&
        !reservation.consumed
      ) {
        await persist(this)
        return
      }
      const window =
        this.#context.clientConfig?.keyRetentionConfig?.maximumForwardRatchetSteps ??
        defaultKeyRetentionConfig.maximumForwardRatchetSteps
      const limit = Math.floor(
        Math.min(window, defaultKeyRetentionConfig.maximumForwardRatchetSteps) /
          HANDSHAKE_WINDOW_DIVISOR,
      )
      if (limit < 1) throw new HandshakeWindowConfigError()
      if (current + 1 > limit) throw new HandshakeWindowError()
      if (current >= 0xfffffffe) throw new RangeError('handshake sender generation exhausted')
      let tree: SecretTree
      let consumed: Array<Uint8Array>
      if (leaf == null) {
        const result = await createProposal({
          context: this.#context,
          state: prior,
          proposal: {
            proposalType: defaultProposalTypes.remove,
            remove: { removed: prior.privatePath.leafIndex },
          },
        })
        tree = result.newState.secretTree
        consumed = result.consumed
      } else {
        const advanced = await advanceSendingRatchet(this.#context, leaf.handshake, current + 1)
        tree = {
          ...prior.secretTree,
          leafNodes: {
            ...prior.secretTree.leafNodes,
            [node]: { ...leaf, handshake: advanced.ratchet },
          },
        }
        consumed = advanced.consumed
      }
      this.#state = {
        ...prior,
        secretTree: tree,
        handshakeReservation: { epoch: this.epoch, generation: current + 1, consumed: false },
      }
      try {
        await persist(this)
      } catch (error) {
        this.#state = prior
        zeroFreshSecrets(prior.secretTree, tree, consumed)
        throw error
      }
      zeroAll(consumed)
    })
  }

  async consumeHandshakeReservation(
    persist: (handle: GroupHandle) => Promise<void> | void,
  ): Promise<void> {
    return mutexFor(this).run(async () => {
      const prior = this.#state
      const reservation = prior.handshakeReservation
      const current =
        prior.secretTree.leafNodes[Number(prior.privatePath.leafIndex) * 2]?.handshake.generation
      if (
        reservation == null ||
        reservation.epoch !== this.epoch ||
        reservation.generation !== current
      ) {
        throw new HandshakeReservationError()
      }
      this.#state = { ...prior, handshakeReservation: { ...reservation, consumed: true } }
      await persist(this)
    })
  }

  async decrypt({ message, ...opts }: GroupHandleDecryptParams): Promise<{
    payload: Uint8Array
    senderDID?: string
    aad: Uint8Array
  }> {
    const decoded = decode(mlsMessageDecoder, message)
    if (decoded == null) throw new Error('decrypt: failed to decode MLSMessage')
    return mutexFor(this).run(async () => {
      const pm = readPrivateFrame(decoded, contentTypes.application)
      if (pm == null) throw new Error('decrypt: not a PrivateMessage application frame')
      if (opts?.expectedAAD != null && !equalBytes(pm.authenticatedData, opts.expectedAAD)) {
        throw new Error('decrypt: frame authenticated data does not match expected AAD')
      }
      const historical = this.#state.historicalReceiverData.get(pm.epoch)
      const epochTree = historical?.ratchetTree ?? this.#state.ratchetTree
      const leafIndex = await readSenderLeafIndex(
        this.#context,
        historical?.senderDataSecret ?? this.#state.keySchedule.senderDataSecret,
        pm,
      )
      await assertSenderNotLapsed({
        group: this,
        tree: epochTree,
        leafIndex,
        extensions: (historical?.groupContext ?? this.#state.groupContext).extensions,
      })
      const result = await mlsProcessMessage({
        context: this.#context,
        state: this.#state,
        message: decoded as MlsFramedMessage,
      })
      if (result.kind !== 'applicationMessage') {
        throw new Error('decrypt: frame was not an application message')
      }
      if (result.senderLeafIndex !== leafIndex) throw new DecryptSenderMismatchError()
      this.#state = result.newState
      zeroAll(result.consumed)
      const senderLeaf = leafIndex == null ? undefined : leafAt(epochTree, leafIndex)
      const senderDID = senderLeaf == null ? undefined : didFromCredential(senderLeaf.credential)
      return { payload: result.message, aad: result.aad, ...(senderDID != null && { senderDID }) }
    })
  }

  async decryptStaged({ message, opts, persist }: GroupHandleDecryptStagedParams): Promise<{
    payload: Uint8Array
    senderDID: string
    aad: Uint8Array
  }> {
    const decoded = decode(mlsMessageDecoder, message)
    if (decoded == null) throw new Error('decryptStaged: failed to decode MLSMessage')
    return mutexFor(this).run(async () => {
      const pm = readPrivateFrame(decoded, contentTypes.application)
      if (pm == null) throw new Error('decryptStaged: not a PrivateMessage application frame')
      if (opts.expectedAAD != null && !equalBytes(pm.authenticatedData, opts.expectedAAD)) {
        throw new Error('decryptStaged: frame authenticated data does not match expected AAD')
      }
      const historical = this.#state.historicalReceiverData.get(pm.epoch)
      const epochTree = historical?.ratchetTree ?? this.#state.ratchetTree
      const leafIndex = await readSenderLeafIndex(
        this.#context,
        historical?.senderDataSecret ?? this.#state.keySchedule.senderDataSecret,
        pm,
      )
      await assertSenderNotLapsed({
        group: this,
        tree: epochTree,
        leafIndex,
        extensions: (historical?.groupContext ?? this.#state.groupContext).extensions,
      })
      const result = await mlsProcessMessage({
        context: this.#context,
        state: this.#state,
        message: decoded as MlsFramedMessage,
      })
      if (result.kind !== 'applicationMessage') {
        throw new Error('decryptStaged: frame was not an application message')
      }
      if (result.senderLeafIndex !== leafIndex) throw new DecryptSenderMismatchError()
      const senderLeaf = leafIndex == null ? undefined : leafAt(epochTree, leafIndex)
      const senderDID = senderLeaf == null ? undefined : didFromCredential(senderLeaf.credential)
      if (senderDID == null) throw new Error('decryptStaged: unnamed sender')
      const opened = { payload: result.message, senderDID, aad: result.aad }
      await persist(encodeClientState(result.newState), opened)
      this.#state = result.newState
      zeroAll(result.consumed)
      return opened
    })
  }

  async #prepareCommitPipeline(
    decoded: unknown,
    opts?: YieldOptions & { commitPolicy?: IncomingMessageCallback },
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

    let precomputedReject = false
    let candidateRoster: RosterState = this.#roster
    let candidateRegistry: DeviceRegistry = this.#registry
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
              resolved.set(id, ledgerLogEntry(id, token, verified))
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
            crypto: this.#crypto,
            yield: opts?.yield,
            baseRoster: this.#roster,
            baseRegistry: this.#registry,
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
              const ok = await verifyDeviceEntry(
                verified as VerifiedLedgerEntry<DeviceValue>,
                proofCtx,
                { crypto: this.#crypto, yield: opts?.yield },
              )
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
      ...(externalCommitDID !== undefined && { externalCommitDID }),
    })

    let gate: LifecycleGate | undefined
    try {
      const frame = decoded as MlsFramedMessage
      const externalLeaf: LeafNode | undefined =
        frame.wireformat === wireformats.mls_public_message &&
        frame.publicMessage.content.contentType === contentTypes.commit &&
        frame.publicMessage.senderType === senderTypes.new_member_commit
          ? frame.publicMessage.content.commit.path?.leafNode
          : undefined
      gate = await prepareLifecycleGate({
        group: this,
        yield: opts?.yield,
        entries: acceptedEntries.map(({ verified }) => verified),
        candidateRegistry,
        context,
        externalLeaf,
      })
    } catch (error) {
      precomputedReject = true
      capture.reason = rejectionReason(error)
      if (error instanceof RevokeProofError) capture.proofError = error
      if (error instanceof LeafBindingError) capture.bindingError = error
    }
    let judged: IncomingMessage | undefined
    let gateRejection: { error: unknown } | undefined
    const prejudge = async (incoming: IncomingMessage): Promise<void> => {
      judged = incoming
      if (precomputedReject) return
      try {
        await gate?.check(incoming)
      } catch (error) {
        gateRejection = { error }
      }
    }
    const combined: IncomingMessageCallback = (incoming) => {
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
        if (error instanceof RevokeProofError) capture.proofError = error
        if (error instanceof LeafBindingError) capture.bindingError = error
        return 'reject'
      }
      if (callerPolicy != null) return callerPolicy(incoming)
      return this.#anchor.controller == null ? defaultCommitPolicy({ incoming, context }) : 'accept'
    }

    const applyOnAccept = async (notify = true): Promise<() => void> => {
      const ledger = [...this.#ledger]
      for (const { token, verified, entryID } of acceptedEntries) {
        ledger.push({ entryID, token, verified })
      }
      const folded = await foldLedgerControl(ledger, this.#anchor, this.groupID, {
        crypto: this.#crypto,
        yield: opts?.yield,
      })
      const registry = await registryWithTreeBindings(
        folded.registry,
        this.#state.ratchetTree,
        this.#anchor,
        { crypto: this.#crypto, yield: opts?.yield },
      )
      const admission = await computeAdmission({
        state: this.#state,
        anchor: this.#anchor,
        registry,
        crypto: this.#crypto,
        yield: opts?.yield,
      })
      this.#ledger = ledger
      for (const { token, verified, entryID } of acceptedEntries) {
        this.#entryBodies.set(entryID, { token, verified })
      }
      this.#roster = candidateRoster
      this.#registry = registry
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
      candidateRegistry,
      callback: wrapCommitPolicy(combined, capture),
      prejudge,
      capture,
      applyOnAccept,
      postApply: async (state) => {
        await gate?.postApply(state)
      },
    }
  }

  async #externalCommitAuthenticates(decoded: unknown, opts: YieldOptions): Promise<boolean> {
    try {
      const run = (context: MlsContext) =>
        mlsProcessMessage({
          context,
          state: this.#state,
          message: decoded as MlsFramedMessage,
          callback: (): IncomingMessageAction => 'reject',
        })
      const holder = deviceDenyHolderFor(this.#context)
      const result =
        holder == null
          ? await run(this.#context)
          : await withJudging(
              this.#context,
              {
                ...(holder.judging?.() ?? { stage: 'full', mode: 'admit' }),
                yield: opts.yield,
              },
              run,
            )
      zeroAll(result.consumed)
      return result.kind === 'newState' && result.actionTaken === 'reject'
    } catch {
      return false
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
    const tree = this.#state.ratchetTree
    for (const node of tree) {
      if (node == null || node.nodeType !== nodeTypes.leaf) continue
      const credential = node.leaf.credential
      if (!('identity' in credential)) continue
      let parsed: ReturnType<typeof parseMLSCredentialIdentity>
      try {
        parsed = parseMLSCredentialIdentity(credential.identity)
      } catch {
        continue
      }
      if (normalizeDID(parsed.id) !== target) continue
      return {
        leafKey: node.leaf.signaturePublicKey,
        ...(parsed.controller != null
          ? {
              controller: parsed.controller.id,
              prefix: parsed.controller.prefix,
              capability: parsed.controller.capability,
              ...(parsed.controller.member == null ? {} : { member: parsed.controller.member }),
              ...(parsed.controller.iat == null ? {} : { iat: parsed.controller.iat }),
              ...(parsed.controller.holderGrant == null
                ? {}
                : { holderGrant: parsed.controller.holderGrant }),
            }
          : {}),
      }
    }
    return undefined
  }

  async readCommitHeader(
    commit: Uint8Array,
    opts: YieldOptions = {},
  ): Promise<{ epoch: bigint; committerDID?: string; external?: boolean } | null> {
    return mutexFor(this).run(async () => {
      let decoded: unknown
      try {
        decoded = decode(mlsMessageDecoder, commit)
      } catch {
        return null
      }
      if (decoded == null) return null
      const epoch = readMessageEpoch(commit)
      if (epoch == null) return null

      const external = readExternalCommit(decoded)
      if (external != null) {
        const authentic =
          external.did != null && (await this.#externalCommitAuthenticates(decoded, opts))
        return {
          epoch,
          external: true,
          ...(authentic && { committerDID: external.did }),
        }
      }

      const pm = readPrivateFrame(decoded, contentTypes.commit)
      if (pm == null) return null
      const leafIndex = await readSenderLeafIndex(
        this.#context,
        this.#state.keySchedule.senderDataSecret,
        pm,
      )
      if (leafIndex == null) return { epoch }
      const committerDID = this.#didOfLeaf(leafIndex)
      return committerDID == null ? { epoch } : { epoch, committerDID }
    })
  }

  async processMessage({
    message,
    ...opts
  }: GroupHandleProcessMessageParams): Promise<Uint8Array | null> {
    let decoded: unknown = message
    if (message instanceof Uint8Array) {
      const parsed = decode(mlsMessageDecoder, message)
      if (parsed == null) {
        throw new Error('processMessage: failed to decode MLSMessage')
      }
      decoded = parsed
    }
    return mutexFor(this).run(async () => {
      const privateProposal = readPrivateFrame(decoded, contentTypes.proposal)
      const frame = decoded as MlsFramedMessage
      if (
        readPrivateFrame(decoded, contentTypes.commit) != null ||
        (frame.wireformat === wireformats.mls_public_message &&
          frame.publicMessage.content.contentType === contentTypes.commit)
      ) {
        assertNoPendingLeafProposals(this.#state.unappliedProposals)
      }
      const proposalEpoch =
        privateProposal?.epoch ??
        (frame.wireformat === wireformats.mls_public_message &&
        frame.publicMessage.content.contentType === contentTypes.proposal
          ? frame.publicMessage.content.epoch
          : undefined)
      if (proposalEpoch != null && proposalEpoch < this.epoch) return null
      const { callback, prejudge, capture, applyOnAccept, postApply, candidateRegistry } =
        await this.#prepareCommitPipeline(decoded, opts)
      const previousState = this.#state
      const previousAdmission = this.#admission
      const application = readPrivateFrame(decoded, contentTypes.application)
      if (application != null) {
        const historical = this.#state.historicalReceiverData.get(application.epoch)
        const index = await readSenderLeafIndex(
          this.#context,
          historical?.senderDataSecret ?? this.#state.keySchedule.senderDataSecret,
          application,
        )
        await assertSenderNotLapsed({
          group: this,
          yield: opts.yield,
          tree: historical?.ratchetTree ?? this.#state.ratchetTree,
          leafIndex: index,
          extensions: (historical?.groupContext ?? this.#state.groupContext).extensions,
        })
      }
      let result: ProcessMessageResult
      try {
        const state = this.#state
        const run = async (
          action: IncomingMessageCallback | undefined,
        ): Promise<ProcessMessageResult> =>
          await mlsProcessMessage({
            context: {
              ...this.#context,
              authService: batchAuthService(async (item) => {
                const { credential, signaturePublicKey: key } = item
                try {
                  const retained =
                    item.oldCredential != null && isUnchangedCredential(item.oldCredential, item)
                  await verifyLeafCredential(credential, key, {
                    crypto: this.#crypto,
                    yield: opts?.yield,
                    deviceDenySet: () => denySetOf(candidateRegistry),
                    judging: () => ({
                      registry: this.#anchor.controller == null ? undefined : candidateRegistry,
                      stage: 'full',
                      mode: retained ? 'retain' : 'admit',
                    }),
                    mayKeepDeniedIssuer: () => this.#anchor.controller != null && retained,
                    leafLifetime: () =>
                      this.#anchor.controller == null
                        ? undefined
                        : (this.#anchor.leafLifetime ?? 86_400),
                    trustedGrantLifetime: () =>
                      this.#anchor.controller == null
                        ? undefined
                        : (this.#anchor.trustedGrantLifetime ?? 2_592_000),
                  })
                  return true
                } catch (error) {
                  capture.reason = rejectionReason(error)
                  if (error instanceof LeafBindingError) {
                    capture.bindingError = error
                    throw error
                  }
                  return false
                }
              }),
            },
            state,
            message: decoded as MlsFramedMessage,
            callback: (incoming) => {
              if (incoming.kind === 'proposal') {
                const { proposal } = incoming.proposal
                if (
                  isDefaultProposal(proposal) &&
                  (proposal.proposalType === defaultProposalTypes.add ||
                    proposal.proposalType === defaultProposalTypes.update)
                ) {
                  throw new StandaloneProposalRefusedError()
                }
              }
              return action?.(incoming) ?? 'accept'
            },
          })
        if (application == null && callback != null) {
          let incoming: IncomingMessage | undefined
          await run((seen) => {
            incoming = seen
            return 'reject'
          })
          if (incoming != null) await prejudge(incoming)
        }
        result = await run(callback)
      } catch (error) {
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
        const rejection = new CommitRejectedError({
          proposals: capture.rejected?.proposals ?? [],
          senderLeafIndex: capture.rejected?.senderLeafIndex,
          reason: capture.reason ?? 'policy',
        })
        const cause = capture.proofError ?? capture.bindingError
        if (cause != null) rejection.cause = cause
        throw rejection
      }
      if (result.kind === 'newState') {
        try {
          await postApply(result.newState)
        } catch (error) {
          const rejection = new CommitRejectedError({
            proposals: capture.rejected?.proposals ?? [],
            senderLeafIndex: capture.rejected?.senderLeafIndex,
            reason: rejectionReason(error),
          })
          rejection.cause = error
          throw rejection
        }
      }
      this.#state = result.newState
      if (result.kind === 'applicationMessage') {
        zeroAll(result.consumed)
        return result.message
      }
      if (opts?.persist != null) {
        const previousLedger = this.#ledger
        const previousEntryBodies = this.#entryBodies
        const previousRoster = this.#roster
        const previousRegistry = this.#registry
        this.#ledger = [...previousLedger]
        this.#entryBodies = new Map(previousEntryBodies)
        const notify = await applyOnAccept(false)
        try {
          await opts.persist(this)
        } catch (error) {
          this.#state = previousState
          this.#ledger = previousLedger
          this.#entryBodies = previousEntryBodies
          this.#roster = previousRoster
          this.#registry = previousRegistry
          this.#admission = previousAdmission
          throw error
        }
        zeroAll(result.consumed)
        notify()
      } else {
        zeroAll(result.consumed)
        await applyOnAccept()
      }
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
    externalCommitDID?: string
  },
): CommitPolicyContext {
  const leafToDID = new Map<number, string>()
  for (const member of handle.listMembers()) leafToDID.set(member.leafIndex, member.id)
  const headExt = readLedgerHeadExtension(handle)
  const currentHead =
    headExt != null && headExt.extensionData instanceof Uint8Array
      ? decodeLedgerHead(headExt.extensionData)
      : null
  const expectedHeadExtensionData =
    currentHead == null
      ? new Uint8Array()
      : encodeLedgerHead(extendHead({ head: currentHead.head, entryIDs: args.entryIDs }))
  return {
    baseRoster: args.baseRoster,
    candidateRoster: args.candidateRoster,
    didOfLeaf: (leafIndex: number) => leafToDID.get(leafIndex),
    controllerOf: (did: string) => {
      const record = handle.registry.devices.get(normalizeDID(did))
      return record != null && record.status === 'active' ? record.controller : undefined
    },
    currentExtensions: handle.state.groupContext.extensions,
    expectedHeadExtensionData,
    commitEnactsEntries: args.entryIDs.length > 0,
    enactedDeviceEntries: args.enactedDeviceEntries,
    enactsOnlyDeviceEntries:
      args.entryIDs.length > 0 && args.enactedDeviceEntries.length === args.entryIDs.length,
    ...(args.externalCommitDID !== undefined && { externalCommitDID: args.externalCommitDID }),
  }
}

export async function deriveGroup(
  group: GroupHandle,
  state: ClientState,
  options?: YieldOptions,
): Promise<GroupHandle> {
  return await GroupHandle.create({
    state,
    credential: group.credential,
    context: createMlsContext(group.context.cipherSuite, group.anchor, group.context.clientConfig, {
      crypto: group.crypto,
    }),
    crypto: group.crypto,
    yield: options?.yield,
    ledger: group.ledger,
    commitPolicy: group.commitPolicy,
    resolveLedgerEntries: group.resolveLedgerEntries,
    onLedgerEntries: group.onLedgerEntries,
    events: emitterOf(group),
    speculative: true,
  })
}
