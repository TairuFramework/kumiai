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
  type SecretTree,
  senderTypes,
  UsageError,
  wireformats,
} from 'ts-mls'

import { type GroupAnchor, readGroupAnchor } from './anchor.js'
import { type ClientState, decodeClientState, encodeClientState } from './codec.js'
import {
  type GroupMember,
  type MemberCredential,
  parseMLSCredentialIdentity,
} from './credential.js'
import { type LeafBinding, verifyDeviceEntry } from './device-proof.js'
import { batchAuthService, verifyLeafCredential } from './engine/authentication.js'
import { didFromCredential } from './engine/credential.js'
import { fromEngineExtensions } from './engine/extensions.js'
import { incomingFacts, toIncomingChange } from './engine/incoming.js'
import { assertNoPendingLeafProposals } from './engine/pending-proposals.js'
import { toPendingProposals } from './engine/proposals.js'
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
  isLapsed,
  isUnchangedCredential,
  type LifecycleGate,
  leafAt,
  prepareLifecycleGate,
  rejectionReason,
} from './lifecycle.js'
import type { ProofRef } from './member-root.js'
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
import type {
  CommitPolicy,
  GroupExtension,
  IncomingProposal,
  PendingProposal,
  YieldOptions,
} from './types.js'

type IncomingMessage = Parameters<IncomingMessageCallback>[0]

/** One serializer per live handle, so its state-mutating operations run one at a
 *  time in issue order. Keyed weakly: the entry is collected with the handle, and
 *  the handle carries no reference back to it. */
const MUTEXES = new WeakMap<GroupHandle, Mutex>()

// Module-private construction path: only clone can supply an already-folded snapshot.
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

/** Leave half the configured receiver window unused. */
const HANDSHAKE_WINDOW_DIVISOR = 2

export function mutexFor(handle: GroupHandle): Mutex {
  let mutex = MUTEXES.get(handle)
  if (mutex === undefined) {
    mutex = createMutex()
    MUTEXES.set(handle, mutex)
  }
  return mutex
}

/** Events a GroupHandle emits. Advisory notifications derived from the folded ledger; never
 *  a protocol input. Delivered via `fire` (a throwing listener never breaks a fold). */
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

/** One event emitter per live handle, shared across every handle derived from it (deriveGroup),
 *  so a subscription on an early handle keeps receiving events fired on its post-commit successors.
 *  Keyed weakly, mirroring MUTEXES. */
const EMITTERS = new WeakMap<GroupHandle, EventEmitter<GroupHandleEvents>>()

/** The full emitter for a handle — module-internal, for deriveGroup to share it onward. */
export function emitterOf(group: GroupHandle): EventEmitter<GroupHandleEvents> {
  const emitter = EMITTERS.get(group)
  if (emitter == null)
    throw new Error('unreachable: every GroupHandle sets its emitter in the constructor')
  return emitter
}

/** Overwrite retired secret buffers ts-mls hands back as `consumed`, so key
 *  material does not linger in the heap after the state that used it is replaced. */
function zeroAll(buffers: Array<Uint8Array>): void {
  for (const buffer of buffers) buffer.fill(0)
}

/** Zero the secrets `next` holds that `prior` does not: what a discarded derivation produced. */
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

/** ts-mls's guard ahead of every application send, which its index does not export.
 *  Same checks, same errors, so a ratchet-only advance refuses exactly as encrypt does. */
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
  proposals: Array<IncomingProposal>
  senderLeafIndex?: number
  reason?: CommitRejectionReason
}

/** Thrown by GroupHandle.processMessage when the commit policy rejects an incoming
 *  commit. The handle is left at its pre-commit epoch. */
export class CommitRejectedError extends Error {
  #proposals: Array<IncomingProposal>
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

  get proposals(): Array<IncomingProposal> {
    return this.#proposals
  }

  get senderLeafIndex(): number | undefined {
    return this.#senderLeafIndex
  }
}

type RejectedCommit = { proposals: Array<IncomingProposal>; senderLeafIndex?: number }

/** What the commit pipeline learned about a rejection, for the error it throws. */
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

/**
 * Wrap a consumer commit policy to capture a rejected commit's proposals for
 * CommitRejectedError. ts-mls does not surface them on its result, so record them
 * when the commit callback runs. Authentication failures may precede it.
 */
function wrapCommitPolicy(
  callback: IncomingMessageCallback | undefined,
  capture: { rejected?: RejectedCommit },
  state: ClientState,
): IncomingMessageCallback | undefined {
  if (callback == null) return undefined
  return (incoming) => {
    const action = callback(incoming)
    if (incoming.kind === 'commit') {
      const senderLeafIndex =
        incoming.senderLeafIndex == null ? undefined : Number(incoming.senderLeafIndex)
      const projected = toIncomingChange(incomingFacts(state, incoming))
      capture.rejected = {
        proposals: projected.kind === 'commit' ? projected.proposals : [],
        senderLeafIndex,
      }
    }
    return action
  }
}

/**
 * Read a PrivateMessage commit's cleartext `authenticatedData`, available before
 * any epoch secret. Returns undefined for anything that is not a PrivateMessage of
 * contentType commit (those keep the pre-envelope path). Narrows the `unknown`
 * frame structurally, not by cast.
 */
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

/**
 * Narrow a decoded frame to the PrivateMessage fields sender-data decrypt reads, for one
 * content type. Returns undefined for anything that is not a PrivateMessage of that type.
 *
 * The sender-data derivation (RFC 9420 §6.3.2) is content-type-agnostic — the type is one
 * byte of the AAD — so the same read serves a commit's committer and an application
 * message's author.
 */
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

/**
 * Read the DID an external-join commit CLAIMS control of. An external join is a
 * PublicMessage from a joining non-member (senderType new_member_commit) carrying a
 * commit; the committer holds no pre-commit leaf, so its DID rides the commit's own
 * UpdatePath leaf credential. Returns undefined for anything else (keeps the
 * pre-envelope path). Returns `{ did: undefined }` when the UpdatePath is absent or
 * the leaf credential does not resolve to a basic-credential DID — cannot be a valid
 * resync, so the caller rejects it. Narrows structurally.
 *
 * CLAIMS, not proves: this reads the credential and checks no signature, and the
 * credential is a plain field any publisher can write. The DID it yields is the
 * frame's word until {@link GroupHandle.readCommitHeader} has authenticated it, and
 * a caller that reports it unauthenticated hands a forger the choice of committer.
 */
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

/**
 * A control-ledger entry as a handle holds it: the signed token (canonical
 * persistent/wire form, the only thing forwardable to another party) paired with
 * its verified form. The verified form is a one-way derivation, so keeping only it
 * would leave a handle unable to forward its ledger.
 */
export type HeldLedgerEntry = {
  token: string
  verified: VerifiedLedgerEntry
}

/** A held entry paired with its content id — one position in the ledger log. */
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

// A token one provider accepted says nothing about another.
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

// Record provenance before exposing claims; re-enactments keep the original snapshot.
function ledgerLogEntry(
  entryID: string,
  token: string,
  verified: VerifiedLedgerEntry,
): LedgerLogEntry {
  const held = { entryID, token, verified }
  VERIFIED_LEDGER_ENTRIES.set(verified, { token, verified: structuredClone(verified) })
  return held
}

/** Project lifecycle tree re-admissions from the full ledger fold, never a previous projection.
 * A lapsed re-admitted leaf and a leaf inserted after expiry are indistinguishable here;
 * a genuine expired post-reset package can activate a leaf for a Welcome joiner or an
 * external rejoiner adopting a fork existing members reject. Ordinary commit admission
 * still enforces expiry.
 */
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
      // An unparseable leaf cannot supply reset re-admission evidence.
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

/**
 * Project a held ledger into BOTH the roster and the device registry in one ordered pass
 * (see {@link foldControl}), so a role entry's authority resolves against the registry-so-far.
 * The mixed-type log is fed in whole; foldControl drops every unrelated entry by type.
 */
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
    /** The control-ledger log this handle starts from, in enactment order. A handle
     *  derived from another (commitInvite/removeMember) inherits the parent's, so the
     *  roster it folds does not revert to the anchor alone. */
    ledger?: ReadonlyArray<LedgerLogEntry>
    /** Default commit policy applied by processMessage. */
    commitPolicy?: CommitPolicy
    /** Fetch control-ledger entry bodies the local ledger lacks (commit pre-pass). */
    resolveLedgerEntries?: (ids: Array<string>) => Promise<Array<string>>
    /** Surface an accepted commit's notarized non-`kumiai.role` entries to the consumer. */
    onLedgerEntries?: (entries: Array<VerifiedLedgerEntry>) => void
    /** Shared event emitter; a derived handle inherits its parent's so subscriptions persist. */
    events?: EventEmitter<GroupHandleEvents>
    /** Defer authored control notifications until adoption. */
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
  commitPolicy?: CommitPolicy
  persist?: (handle: GroupHandle) => Promise<void> | void
}

/** Mutable wrapper around MLS group state + Enkaku credential. */
export class GroupHandle {
  #state: ClientState
  #credential: MemberCredential
  #context: MlsContext
  #crypto: CryptoProvider | undefined
  #commitPolicy?: CommitPolicy
  #resolveLedgerEntries?: (ids: Array<string>) => Promise<Array<string>>
  #onLedgerEntries?: (entries: Array<VerifiedLedgerEntry>) => void
  #anchor: GroupAnchor
  /** The ordered log of enactments — the ledger as the head chains it. A content id
   *  may appear more than once: re-enacting a claim at a later position undoes what
   *  came between, which is how a demotion back to a previously-held role works. */
  #ledger: Array<LedgerLogEntry>
  /** Entry bodies by content id, for resolving the ids an envelope names. A body is
   *  the same wherever it appears in the log, so this store is keyed. */
  #entryBodies: Map<string, HeldLedgerEntry>
  #roster: RosterState
  #registry: DeviceRegistry
  #admission: SendAdmission
  #pendingControlEvents?: Array<VerifiedLedgerEntry>

  /**
   * Seed control state from the genesis anchor in the group's GroupContext. This is the single
   * choke no anchorless handle slips through: an absent anchor fails closed rather than
   * installing a permissive roster.
   */
  static async create(params: GroupHandleParams): Promise<GroupHandle> {
    assertNoPendingLeafProposals(params.state.unappliedProposals)
    const anchor = readGroupAnchor({ extensions: () => fromEngineExtensions(params.state) })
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
    // A caller-built context without a client config gets kumiai's, as the context a commit
    // rebuilds would: in place, since the context is the key of its deny holder.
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
      // Preserve the trusted snapshot, never promote caller-mutated exposed claims.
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
    // Authentication reads only this handle's registry and lifetime limits.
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

  /** Copy the current checkpoint without replaying ledger tokens or sharing mutable state.
   * Pending adoption notifications belong to the source; the copy starts non-speculative. */
  clone(options?: {
    resolveLedgerEntries?: (ids: Array<string>) => Promise<Array<string>>
    onLedgerEntries?: (entries: Array<VerifiedLedgerEntry>) => void
  }): GroupHandle {
    const context: MlsContext =
      deviceDenyHolderFor(this.#context) == null
        ? {
            ...this.#context,
            // External authentication is caller-owned behaviour, like the cipher suite and callbacks.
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
    const state = decodeClientState(encodeClientState(this.#state))
    if (state == null) throw new Error('Could not decode ClientState')
    const params: CloneGroupHandleParams = {
      [CLONE_SOURCE]: this,
      crypto: this.#crypto,
      state,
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

  members(): TreeView {
    return treeView(this.state)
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

  /** Group context extensions with copied data. */
  extensions(): Array<GroupExtension> {
    return fromEngineExtensions(this.#state)
  }

  /** Unapplied proposals as kumiai types, in a fresh array. */
  pendingProposals(): Array<PendingProposal> {
    return toPendingProposals(this.#state.unappliedProposals)
  }

  /** This member's leaf index in the ratchet tree. */
  get ownLeafIndex(): number {
    return ownLeafIndex(this.#state)
  }

  /** Next application generation for this member, zero before its ratchet exists. */
  senderGeneration(): number {
    return ownSenderGeneration(this.#state)
  }

  /** Application generations by tree node index, including this member, as a fresh map. */
  receiveGenerations(): Map<number, number> {
    return receiveGenerations(this.#state)
  }

  /** Unused application generations by tree node index, as fresh maps and sets. */
  receiveUnusedGenerations(): Map<number, Set<number>> {
    return receiveUnusedGenerations(this.#state)
  }

  /** A lapsed leaf still reports true; advanceSenderGeneration throws LeafLapsedError for it. */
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

  /** The kokuin provider this handle verifies with; carried onto clones and derived handles. */
  get crypto(): CryptoProvider | undefined {
    return this.#crypto
  }

  /** The commit policy enforced by processMessage, if any. Carried onto
   *  handles derived from this one (commitInvite/removeMember). */
  get commitPolicy(): CommitPolicy | undefined {
    return this.#commitPolicy
  }

  /** The ledger-entry resolver, carried onto handles derived from this one. */
  get resolveLedgerEntries(): ((ids: Array<string>) => Promise<Array<string>>) | undefined {
    return this.#resolveLedgerEntries
  }

  /** The accepted-commit entry sink, carried onto handles derived from this one. */
  get onLedgerEntries(): ((entries: Array<VerifiedLedgerEntry>) => void) | undefined {
    return this.#onLedgerEntries
  }

  /** The genesis anchor seeded into this handle at construction. */
  get anchor(): GroupAnchor {
    return this.#anchor
  }

  /** The control-ledger log this handle holds, in enactment order, repeats and
   *  all. Carried onto handles derived from this one (commitInvite/removeMember). */
  get ledger(): ReadonlyArray<LedgerLogEntry> {
    return this.#ledger
  }

  /** The ordered signed tokens this handle holds, repeats included — the ledger's
   *  canonical persistent/wire form, and the list the authenticated head folds over.
   *  Feeds createInvite, restoreGroup, and host persistence. In-process clones inherit
   *  verification through the returned array; serialised tokens must verify afresh. */
  get ledgerTokens(): Array<string> {
    const tokens = this.#ledger.map(({ token }) => token)
    VERIFIED_LEDGER_TOKENS.set(tokens, {
      crypto: this.#crypto,
      held: this.#ledger.map(({ verified }) => VERIFIED_LEDGER_ENTRIES.get(verified)),
    })
    return tokens
  }

  /** The control roster folded from the anchor and every applied ledger entry. */
  get roster(): RosterState {
    return this.#roster
  }

  /** The device registry folded from the anchor and every applied ledger entry. */
  get registry(): DeviceRegistry {
    return this.#registry
  }

  async settleAdvisory(): Promise<'ok' | 'prompt' | 'blocked'> {
    const controller = this.#anchor.controller
    const log =
      controller == null ? undefined : recordedLogOf({ registry: this.#registry, controller })
    return log == null ? 'ok' : await settleAdvisory({ log, crypto: this.#crypto })
  }

  /**
   * The device deny set the auth service consumes: the DIDs revoked in the CURRENTLY folded
   * registry (pre-commit). Matched, never enumerated by consumers. A revoke takes deny-effect from
   * the next epoch, so a commit never denies the leaves it is itself validating.
   */
  currentDenySet(): ReadonlySet<string> {
    return denySetOf(this.#registry)
  }

  /** Listen-only view of this group's events. Consumers subscribe; they cannot emit. */
  get events(): EventsSource<GroupHandleEvents> {
    return emitterOf(this)
  }

  /**
   * The device bindings currently at `status: 'revoked'` — an enumerable notification/tracking
   * surface for consumers deciding where else to revoke. Distinct from currentDenySet(), the
   * opaque matched-never-enumerated validation deny set; this is never a gating input.
   */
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

  /**
   * @internal Fire notification events for the device entries just enacted in one operation.
   * Called after acceptance or adoption — NEVER from
   * the constructor or a fresh-join applyLedgerEntries, so a joiner is not replayed the whole
   * history as live events (it reads revokedDevices()/beaconOf for current state instead). Uses
   * `fire`: a throwing listener is swallowed and cannot break the fold. Reads the post-fold registry.
   */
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

  /** Deliver independent host notifications after acceptance and any requested persist. */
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

  /**
   * Verify signed ledger tokens, append the valid ones in the order given, and
   * refold the roster. Tokens that fail verification or whose groupID mismatches are
   * dropped (defensive — the strict admin-issuer enforcement is the commit pre-pass).
   * Exact token bytes can reuse verification on the same array or a handle's export.
   * did:key and embedded peer:4 keys are immutable; time claims still check on reuse.
   *
   * A token the log already holds is appended again, not skipped: the log records
   * what each commit enacted, not a set of claims, and a repeat is the only way to
   * express a demotion back to a previously-held role. Nothing replays a commit into
   * it (MLS applies each once, restoreGroup replays a token list once, processWelcome
   * folds an invite once). Serialized on the handle's mutex.
   */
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

  /**
   * Whether the ledger this handle holds is the whole ledger its GroupContext
   * attests to: the head folded from the ids it holds, in order, against the
   * authenticated `ledger_head`.
   *
   * Purely local — reads this handle's ledger and GroupContext, consults no peer.
   * False means incomplete (e.g. an external-commit rejoin arrives with an *empty*
   * ledger against a live, non-genesis head), and {@link bootstrapLedger} must run
   * before the handle can be trusted to fold a roster or judge a commit.
   *
   * A group with no entries reads true, non-vacuously: the empty fold is the genesis
   * head (a real 32-byte digest bound to this group), which matches only a head that
   * has never moved — exactly a genuinely empty ledger.
   */
  async isLedgerComplete(): Promise<boolean> {
    return mutexFor(this).run(async () => {
      const authenticated = readLedgerHead(this)
      if (authenticated == null) {
        // No head extension attests to no ledger, so nothing can be shown complete.
        // Report incomplete and let bootstrap fail loudly.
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

  /**
   * The whole ordered ledger this handle holds, as signed tokens — what a responder
   * serves to a bootstrapping peer. Order is load-bearing: the head is a chain
   * digest, so a permuted list folds to a different head and is rejected.
   */
  async getLedger(): Promise<Array<string>> {
    return mutexFor(this).run(async () => this.ledgerTokens)
  }

  /**
   * Install a gathered ledger, verified against the authenticated head before a
   * single entry is folded.
   *
   * The gathered list is the group's WHOLE ledger from genesis, not a delta: a list
   * that reproduces the head this GroupContext carries *is* the entire ledger, in
   * order, and replaces whatever this handle held.
   *
   * Check before fold, structurally: the head is recomputed over the incoming
   * `tokens` while the handle's ledger, entry bodies, and roster are untouched, and
   * the fold's results are installed in one assignment at the end. A rejected ledger
   * writes nothing — no half-applied window, no rollback.
   *
   * Signatures alone do not cover this: a lying responder can hand back genuinely
   * signed, correctly scoped tokens with one demotion omitted or two transposed —
   * every signature verifies, yet the folded roster contains an admin the group
   * demoted. Omission and reordering are exactly what the head chain protects and
   * signatures do not. The bound: **a lying responder can withhold, never rewrite.**
   *
   * Throws {@link LedgerIncompleteError} on a head mismatch; the caller drops that
   * responder and tries the next. `persist` runs under this handle's mutex and must not
   * call back into it. It must write atomically: rejection means nothing was stored.
   * Host callbacks run after successful persist; a callback throw does not undo bootstrap.
   */
  async bootstrapLedger({ tokens, ...opts }: GroupHandleBootstrapLedgerParams): Promise<void> {
    return mutexFor(this).run(async () => {
      const authenticated = readLedgerHead(this)
      if (authenticated == null) {
        throw new Error('bootstrapLedger: the group has no ledger head extension')
      }

      // The gate. Nothing below touches the handle until the last three statements,
      // and nothing above reads the tokens except for their content ids.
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
          // Unreachable past the gate — the chain digests the token bytes, so an
          // unverifiable or cross-group token cannot sit at a position the head
          // covers. Fails closed anyway.
          throw new Error(
            'bootstrapLedger: the gathered ledger holds an unverifiable or cross-group entry',
          )
        }
        log.push(ledgerLogEntry(entryIDs[index] as string, token, verified))
      }

      // What this bootstrap ADDS, in log order, minus the reserved `kumiai.*` types the fold
      // consumes itself — the same rule the commit path surfaces by.
      const surfaced = log
        .filter(
          ({ entryID, verified }) =>
            !this.#entryBodies.has(entryID) && !verified.entry.type.startsWith(GROUP_TYPE_PREFIX),
        )
        .map(({ verified }) => verified)

      // Same dedupe as `surfaced`, narrowed to device entries — feeds emitControlEvents below so a
      // heal fires deviceRevoked for entries this bootstrap actually adds, not ones already held.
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

      // SURFACED HERE TOO, not only on the commit path. A heal is how a peer that missed commits
      // catches up — it rejoins, gathers the whole ledger, and lands here — so a bootstrap that
      // said nothing left a host consuming `onLedgerEntries` as an event stream permanently
      // unaware of everything enacted while it was away. The state was right and the host was
      // never told, which is the worst of both.
      //
      // Deduped against what this handle already held, so a peer bootstrapping over a partial
      // ledger is not re-notified of entries it has already seen.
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
          // `?? parsed.id` is the did:key case, where long form IS the id. It is unreachable
          // for peer:4 for any leaf that entered through an add or a join: makeMLSCredential
          // refuses to build a peer:4 identity without a long form, and validateCredential
          // rejects any peer:4 leaf lacking one before it can enter a ratchet tree. restore
          // trusts the host's own persisted state, so neither gate runs on that path.
          const controller = parsed.controller ? parsed.controller.id : undefined
          const beacon =
            controller != null
              ? beaconOf({ registry: this.#registry, controllerDID: controller })
              : undefined
          // A KeyPackage leaf node is unique to its KeyPackage by its fresh HPKE key, and stays
          // in the tree only until the member's own path or Update replaces it.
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

  /**
   * The resolvable form of a member's DID — the string to hand a DID resolver or a JWE
   * recipient — or `undefined` when the group has no such member. `undefined` carries that one
   * meaning: every member has a long form.
   *
   * Accepts either form of `id`, normalizing both sides exactly as {@link findMemberLeafIndex}
   * does, so a caller holding a long form read off another leaf need not truncate it first.
   */
  findMemberLongForm(id: string): string | undefined {
    const targetNorm = normalizeDID(id)
    for (const member of this.#iterateMembers()) {
      if (normalizeDID(member.id) === targetNorm) return member.longForm
    }
    return undefined
  }

  /**
   * The group's current members from the ratchet tree, in ascending leaf-index
   * order. Leaves whose credential identity fails to parse are skipped (like
   * findMemberLeafIndex). Reflects current #state — call before and after
   * processMessage to diff a commit's membership change.
   *
   * The diff sees MEMBERSHIP, and only membership: an Add, a Remove, or both in
   * one commit (compare as a set — a count misses that last case). It does NOT
   * see an external-commit REJOIN by a member the group still holds. That member
   * keeps its id, so the id set is unchanged; the new leaf takes the leftmost blank, which is the
   * just-vacated slot only when no earlier blank exists — otherwise the rejoiner's `leafIndex`
   * moves. Only the id-set projection of this result is guaranteed unchanged across a rejoin;
   * `leafIndex` is not, so a before/after diff on `leafIndex` cannot be relied on either.
   * A caller that must detect a rejoin reads the COMMIT instead — an external
   * commit is structurally one: a public message from a non-member carrying a
   * commit, recognizable from its own bytes before it is applied, and carrying
   * its committer's id in its own UpdatePath leaf. That is the read
   * {@link readCommitHeader} already makes internally to resolve such a
   * committer, and it does not surface the fact today.
   */
  listMembers(): Array<GroupMember> {
    return [...this.#iterateMembers()]
  }

  /**
   * The MLS exporter (RFC 9420 §8.5): a secret derived from THIS EPOCH's exporter secret,
   * a label and a context. Every member at the epoch derives the same bytes; a member at
   * any other epoch derives different ones, and cannot reach this epoch's from what it holds.
   *
   * That per-epoch property is the point, and it is the only thing that cuts a removed member
   * off from anything keyed on it. A removed member keeps every exporter secret it ever held
   * and every value it ever derived, and epoch numbers are a counter it can enumerate — so a
   * consumer deriving a rotating name (an app-lane topic, say) must feed it from HERE and never
   * from a lifelong group secret, which would rotate onto a name the removed member walks
   * straight back onto.
   *
   * Non-mutating and consumes no ratchet key: the exporter secret is epoch-level. A handle a
   * commit has superseded exports its own pre-commit epoch's secret, which is a feature — a
   * reader opening a retained frame needs the secret of the epoch that frame was sealed at.
   *
   * DELIBERATELY NOT MUTEX-WRAPPED, unlike its neighbours, and two things depend on that. A
   * consumer resolving a commit's ledger entries is called from INSIDE `processMessage`, which
   * holds the mutex — so taking it here would deadlock every commit-apply. And `#state` is
   * replaced only after resolution returns, so a read from in there sees the PRE-commit epoch's
   * exporter secret, which is the epoch the blob being opened was sealed under. Both are silent
   * consequences of this method's plainness; wrapping it "for consistency" breaks both.
   */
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

  /**
   * Author and retain an authenticated self-removal proposal under the handle mutex.
   * Once a member processes a pending self-removal, application encrypt throws until
   * a commit lands. Callers should commit pending self-removals promptly.
   */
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
      await gate.check(
        incomingFacts(this.#state, { kind: 'proposal', proposal: { proposal, senderLeafIndex } }),
      )
      const result = await createProposal({ context: this.#context, state: this.#state, proposal })
      this.#state = result.newState
      zeroAll(result.consumed)
      return { frame: encode(mlsMessageEncoder, result.message), epoch: this.epoch }
    })
  }

  /**
   * Encrypt an application message for the group at this handle's current epoch,
   * returning framed wire bytes. A handle a commit has already superseded (see
   * {@link commitInvite}, {@link removeMember}, {@link commitLedgerEntries}) must not
   * be reused to send — it silently emits at the now-stale epoch. Adopt the commit's
   * `newGroup` and encrypt on that.
   *
   * `opts.aad` becomes the frame's MLS `authenticated_data` — bound into the AEAD but
   * carried in the clear, so a caller reading it back (or comparing via `decrypt`'s
   * `expectedAAD`) needs no key. Defaults to empty.
   */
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

  /**
   * Move this member's own application ratchet forward so the next {@link encrypt} uses
   * generation `target` — the generation read from
   * `state.secretTree.leafNodes[2 * leafIndex].application.generation` (0 before the leaf
   * secret is derived). The resulting state is the one `target - current` empty encrypts
   * would leave, with no frame produced: the retired chain secrets are zeroed, and the
   * epoch and every other member's ratchet are untouched. A target at or below the current
   * generation is a no-op; the ratchet never moves back.
   *
   * For a host that restores a persisted state and must not reuse a generation it may have
   * sent from before a crash. Each skipped generation costs one KDF step, not an encrypt.
   * Receivers must still cross the gap: ts-mls refuses a jump beyond its forward-ratchet
   * window (`maximumForwardRatchetSteps`: 512 for a kumiai context, see
   * `KUMIAI_KEY_RETENTION_CONFIG`; 200 in ts-mls's default, which a peer on an older
   * release still applies).
   *
   * No cap by default: a host catching up a stored high-water mark may legitimately step
   * far past any receiver's position (a receiver's window counts from the last generation
   * it processed, not from this state). With `opts.maxSteps`, an advance whose
   * `target - current` exceeds it throws a `RangeError` before any step.
   *
   * Refuses exactly as {@link encrypt} would: a lapsed leaf, unapplied proposals, a
   * removed or suspended member. `target` must be below 0xffffffff, the last generation.
   * On any throw the handle state is unchanged and the secrets derived so far are zeroed.
   */
  async advanceSenderGeneration({
    target,
    ...opts
  }: GroupHandleAdvanceSenderGenerationParams): Promise<void> {
    // 0xffffffff is the last uint32 generation: no frame could follow it.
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
        // The leaf secret is still folded into an ancestor. Deriving it walks the tree
        // (and seeds the handshake ratchet), so let ts-mls do it the one way it does:
        // one empty encrypt, whose frame is discarded unsent. It consumes generation 0.
        // Its retired secrets are still referenced by `prior`, so they are zeroed only
        // once the advanced state is adopted.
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

  /**
   * Reserve a handshake generation before building a commit from this handle.
   * Reuse only a persisted, unconsumed reservation at the current epoch and generation.
   * The epoch, application ratchet, ledger and pending proposals remain unchanged.
   * `persist` runs under the handle mutex and must not re-enter this handle.
   * A failed persist restores the source and wipes newly derived secrets.
   * Consume the reservation durably before journalling any returned commit for publication.
   */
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
      // Every accepted MLS handshake commit moves the epoch. Epoch start is therefore a
      // conservative baseline, even when a receiver refused or missed earlier frames.
      // Cap reservations at the upstream default forward window (200).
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
        // ts-mls does not export leaf derivation. Discard an unsent proposal and retain
        // only its advanced tree, without adding the proposal to the source state.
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

  /** Persist consumption before any commit journal can permit publication. */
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
      // Keep consumed evidence in memory on failure. No journal write can follow rejection.
      await persist(this)
    })
  }

  /**
   * Open an application message sealed for the group and recover WHO SENT IT — the
   * counterpart to {@link encrypt}, and the read half of the group's application lane.
   *
   * Throws for bytes this handle cannot open. A future-epoch frame cannot open yet;
   * ts-mls can open some past-epoch frames while their retained key material lasts.
   * That window is bounded by epoch transitions. Use {@link readMessageEpoch} to
   * distinguish an epoch mismatch from malformed bytes before trying.
   *
   * WHY THE SENDER IS AUTHENTICATED and not merely claimed: the leaf index comes from the
   * message's sender-data, encrypted under this epoch's sender-data secret, and the
   * message body then opens only under the ratchet key derived at THAT leaf. A frame
   * naming a leaf it was not sealed at does not open, so a sender that survives to be
   * returned is one the AEAD has vouched for. The leaf is resolved to a DID against this
   * handle's own ratchet tree, never from anything the frame carries.
   *
   * `senderDID` is absent only when the authenticated leaf holds no parsable credential —
   * absent means "I cannot name the author", never "there is no author".
   *
   * Cross-check the independently opened sender-data against ts-mls's authenticated sender.
   *
   * `opts.expectedAAD`, when given, is compared against the frame's CLEARTEXT
   * `authenticatedData` BEFORE `mlsProcessMessage` runs — a mismatch throws having consumed
   * no ratchet generation, so a wrong-topic frame costs nothing to reject. The frame's AAD
   * is always returned, whether or not `expectedAAD` was given.
   */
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
      // Pre-open: reject a wrong-topic frame from its CLEARTEXT authenticatedData before
      // mlsProcessMessage consumes a ratchet generation. Same lane as the sender-leaf read below.
      if (opts?.expectedAAD != null && !equalBytes(pm.authenticatedData, opts.expectedAAD)) {
        throw new Error('decrypt: frame authenticated data does not match expected AAD')
      }
      // Read the sender BEFORE opening: the sender-data secret is epoch-level and this
      // consumes no ratchet key, so a frame that then fails to open has cost nothing.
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

  /**
   * Open an application frame, but make its post-open state durable before adopting it.
   * The callback runs under this handle's mutex and must store `stagedState` as the
   * group's handle state. It must not call this handle or the peer. If opening or
   * persistence fails, the live state and its ratchet secrets remain untouched.
   */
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

  /** Resolve ledger inputs before MLS, then run mandatory gates before caller role policy. */
  async #prepareCommitPipeline(
    decoded: unknown,
    opts?: YieldOptions & { commitPolicy?: CommitPolicy },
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
      // else: a standalone by-reference Proposal (or an application message / a
      // frame ts-mls will not call back on). Fall through with the roster unchanged
      // so `combined` judges a kind:'proposal' incoming under the same
      // defaultCommitPolicy rows applied to a commit's proposals; a non-admin's
      // authority-bearing proposal is rejected on receipt and never stored.
      // Application messages never reach the callback, so this is inert for them.
    }

    let precomputedReject = false
    let candidateRoster: RosterState = this.#roster
    let candidateRegistry: DeviceRegistry = this.#registry
    let surfaced: Array<VerifiedLedgerEntry> = []
    let acceptedEntries: Array<LedgerLogEntry> = []
    let envelopeIDs: Array<string> = []

    if (isCommitMessage) {
      if (commit == null) {
        // An external-join commit carries no control envelope: resolves nothing,
        // folds nothing, never moves the head; candidate roster is unchanged. Its
        // only precomputed reject is an unresolvable committer DID (no UpdatePath /
        // bad credential), which cannot be a valid resync.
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
              // Content-addressing binds the untrusted body to the requested id.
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
    // ts-mls calls its callback synchronously, so the gate judges ahead of the pass that applies.
    const prejudge = async (incoming: IncomingMessage): Promise<void> => {
      judged = incoming
      if (precomputedReject) return
      try {
        await gate?.check(incomingFacts(this.#state, incoming))
      } catch (error) {
        gateRejection = { error }
      }
    }
    const combined: IncomingMessageCallback = (incoming) => {
      // A decode/fold failure is a hard reject even under a caller policy: the
      // ledger the commit depends on is unresolvable or malformed.
      if (precomputedReject) {
        capture.reason ??=
          capture.proofError == null ? 'invalid' : rejectionReason(capture.proofError)
        return 'reject'
      }
      // Fail closed: nothing reaches acceptance without the gate having judged this kind of message.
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
      const projected = toIncomingChange(incomingFacts(this.#state, incoming))
      if (callerPolicy != null) return callerPolicy(projected, context)
      return this.#anchor.controller == null
        ? defaultCommitPolicy({ incoming: projected, context })
        : 'accept'
    }

    const applyOnAccept = async (notify = true): Promise<() => void> => {
      // Appended, never deduped: the log records what this commit enacted, at the
      // position the head chained it.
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
      // Published together: readers between the folds still see the previous epoch's control state.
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
      callback: wrapCommitPolicy(combined, capture, this.#state),
      prejudge,
      capture,
      applyOnAccept,
      postApply: async (state) => {
        await gate?.postApply(state)
      },
    }
  }

  /**
   * Does this external commit carry a signature that verifies as its own UpdatePath leaf's?
   *
   * An external commit is self-signed: the key that signed it is the `signaturePublicKey` of the
   * same UpdatePath leaf whose credential names the committer. So a verified signature binds the
   * two — whoever authored these bytes held the key of the leaf claiming that DID — and an
   * unverified one means the credential is a field somebody wrote, nothing more.
   *
   * WHAT IT REQUIRES, and why the answer is only ever available at this handle's own epoch.
   * MLS binds the full GroupContext into the signed FramedContentTBS for a new_member_commit
   * sender, so verifying needs the group context the signer signed against: group id, epoch, tree
   * hash, confirmed transcript hash, extensions. This handle holds exactly one — its current
   * epoch's. It holds none for an epoch AHEAD of it, which no peer can, and that is not a gap
   * this check can close: a peer that has fallen behind holds nothing to check the group's future
   * with. So a commit framed anywhere but here answers false, and the caller reports no committer
   * rather than an unauthenticated one.
   *
   * WHAT IT DOES NOT ESTABLISH. Possession of a key is not permission to use it: a verified
   * signature says "the holder of that leaf key authored these bytes", never "this member may
   * rejoin". And it is a property of the bytes, not of their delivery — a GENUINE external commit
   * captured and re-published verifies exactly as it did the first time.
   *
   * Implemented by asking the MLS library to process the message with a callback that refuses it,
   * which runs the real verification and stops before anything is applied. Deliberately not a
   * reimplementation: a check that verified less than the apply path does would pass frames the
   * apply path rejects, and the two must not drift. Non-mutating — the refusal returns this same
   * state, and the result is discarded either way. Any throw is a "no": the library raises on a
   * bad signature, on an epoch that is not this one, and on a malformed frame, and none of those
   * is an authenticated committer.
   */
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
      // Zeroed rather than assumed empty: the refusal path hands back nothing to retire today,
      // and this must not become a way to leak retired key material if that ever changes.
      zeroAll(result.consumed)
      return result.kind === 'newState' && result.actionTaken === 'reject'
    } catch {
      return false
    }
  }

  /** The DID at a ratchet-tree leaf index, or undefined if that leaf is empty/unparsable. */
  #didOfLeaf(leafIndex: number): string | undefined {
    for (const member of this.#iterateMembers()) {
      if (member.leafIndex === leafIndex) return member.id
    }
    return undefined
  }

  /**
   * The device-proof binding at the leaf naming `did`: its bound controller (if any), the embedded
   * controller-log prefix (if bound), and the leaf signature key. Reads the CURRENT ratchet tree —
   * the pre-commit tree in the acceptance pipeline. Undefined when no leaf names the DID.
   */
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

  /**
   * Read what a Commit says about itself against this handle, WITHOUT advancing state.
   *
   * **`null` means "these bytes are not a Commit" and nothing else.** It does not mean "a
   * Commit I could not read": callers file `null` as poison and step over it, so answering it
   * for a Commit this handle merely cannot authenticate would make a reader treat every commit
   * framed away from its own epoch as garbage — including the ones that say it fell behind.
   *
   * The two facts the header carries are NOT equally available, and the return type says so:
   * - `epoch` is in the message's CLEARTEXT ({@link readMessageEpoch}). Keyless, so it is
   *   readable for a Commit framed at any epoch — and unauthenticated, so it is the
   *   publisher's word and may only be used to decide what to try.
   * - `committerDID` needs the epoch's sender-data secret. A member commit (PrivateMessage)
   *   has its committer encrypted under it: decrypt to the sender leaf index and resolve that
   *   against this handle's ratchet tree — the same leaf->DID the commit policy sees as
   *   `didOfLeaf(senderLeafIndex)`. Both the secret and the tree are THIS epoch's, so the
   *   committer resolves only for a Commit framed where this handle stands, and is ABSENT
   *   otherwise. Absent is "I cannot vouch for the author", never "there is no author": a
   *   caller must not substitute an unauthenticated one.
   *
   * An external commit needs no epoch secret and no tree lookup — it is a public message and its
   * committer's DID rides its own UpdatePath leaf (see {@link readExternalCommit}), which is also
   * what makes it recognizable as external. It is NOT exempt from authentication. The credential
   * carrying that DID is a plain field, so it is returned only once the commit's own self-signed
   * signature verifies, and it is ABSENT otherwise — the same rule the member path follows, for
   * the same reason. Verifiable only at this handle's own epoch, since MLS binds the GroupContext
   * into what an external commit signs; a commit framed elsewhere reports no committer.
   *
   * `external: true` is reported either way: it is read from the wireformat and sender type, both
   * cleartext, so it is as available as the epoch and says nothing about who authored the frame.
   *
   * Runs on the handle mutex so the epoch secret, tree, and epoch are one snapshot against a
   * concurrent processMessage. Non-mutating: sender-data decrypt is epoch-level and consumes
   * no per-message key. Async only because the KDF and AEAD are.
   */
  async readCommitHeader(
    commit: Uint8Array,
    opts: YieldOptions = {},
  ): Promise<{ epoch: bigint; committerDID?: string; external?: boolean } | null> {
    return mutexFor(this).run(async () => {
      let decoded: unknown
      try {
        decoded = decode(mlsMessageDecoder, commit)
      } catch {
        // ts-mls `decode` throws CodecError on malformed/truncated frames; the contract is
        // "null for bytes that are not a Commit", and the lane treats null as poison (advance
        // the cursor, never retry). An unguarded throw would instead wedge the commit lane on
        // this frame forever. Mirrors readMessageEpoch, which guards this same decode.
        return null
      }
      if (decoded == null) return null
      const epoch = readMessageEpoch(commit)
      if (epoch == null) return null

      // External-join commit: the committer holds no pre-commit leaf, so its DID rides the
      // commit's own UpdatePath leaf. No tree lookup, no sender-data decrypt.
      //
      // `external: true` is reported, not just consumed to find the committer: a resync rejoin
      // is invisible to every before/after diff a caller could run — it changes no member DID
      // (the roster already held it); its leaf lands on the leftmost blank and may shift, but
      // the DID set is unchanged. A caller that must know the group's membership shifted has no
      // other way to see it, so the fact is surfaced here rather than discarded. Absent means a
      // member commit.
      const external = readExternalCommit(decoded)
      if (external != null) {
        // It IS a commit, so it gets a header even when the leaf credential will not parse to a
        // DID and even when the signature will not verify — the epoch is readable and the
        // caller's epoch rows are entitled to it. Only the committer goes missing.
        //
        // The signature is checkable only where this handle holds the GroupContext the commit's
        // signature is bound to, which is the epoch this handle stands at. A commit framed
        // anywhere else comes back with no committer — indistinguishable, from here, from a
        // forgery, and treated as one.
        const authentic =
          external.did != null && (await this.#externalCommitAuthenticates(decoded, opts))
        return {
          epoch,
          external: true,
          ...(authentic && { committerDID: external.did }),
        }
      }

      const pm = readPrivateFrame(decoded, contentTypes.commit)
      // The ONLY "not a Commit" verdict on this path, and the only thing `null` is for: the
      // frame is not a PrivateMessage of contentType commit. Both of those fields are cleartext,
      // so this verdict needs no key and is the same at every epoch.
      if (pm == null) return null
      // From here the bytes ARE a commit, and every exit carries its epoch. The committer is
      // what may be missing: sender-data is sealed under the epoch secret this handle holds
      // right now, so a commit framed at any other epoch decrypts to nothing, and a leaf this
      // tree does not hold resolves to nobody. Neither is a reason to call the frame garbage.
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

  /**
   * Process a received MLS message (Commit, Proposal, or application). Accepts
   * wire-form bytes (preferred, e.g. from commitInvite/removeMember) or a pre-decoded
   * ts-mls framed message (legacy). The runtime `instanceof` selects the decode path.
   * A proposal from a past epoch is ignored (returns null, nothing persisted).
   * `persist` covers accepted commits and proposals, not application messages or their
   * receive ratchet. It runs under this handle's mutex and must not call back into it.
   * It must write atomically: rejection means nothing was stored. Host callbacks run
   * after successful persist; a callback throw does not undo an advance.
   */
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
      // Past proposals cannot be enacted at this epoch and need no ratchet or ledger work.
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
        // Both passes read one state, so the gate judges what the real pass applies.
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
                    // Path leaves authenticate before the commit callback supplies proposals.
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
        // A rejected private frame advances the upstream ratchet; discard that returned state.
        // Application messages ratchet without reaching the callback.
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
        // The accept callback appends to these collections. Give the tentative
        // state its own copies so rollback restores the exact old objects.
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

/** Build policy inputs shared by author and receiver gates. Entry ids drive the expected head. */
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
    headExt != null && headExt.data instanceof Uint8Array ? decodeLedgerHead(headExt.data) : null
  const expectedHeadExtensionData =
    currentHead == null
      ? new Uint8Array()
      : encodeLedgerHead(extendHead({ head: currentHead.head, entryIDs: args.entryIDs }))
  return {
    baseRoster: args.baseRoster,
    candidateRoster: args.candidateRoster,
    didOfLeaf: (leafIndex: number) => leafToDID.get(leafIndex),
    // Status-aware, in parity with authority(): only an ACTIVE binding confers its controller's
    // authority. A revoked device resolves to undefined here, so isAdmin's `controllerOf ?? id`
    // falls back to the device's own DID — a revoked admin device re-entering as a floating leaf
    // (which the deny set skips) cannot author membership commits as its former admin profile. The
    // shared registry controllerOf stays raw (deviceRevoked emission + revoke/label gate need it).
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
    ...(args.externalCommitDID !== undefined && { externalCommitDID: args.externalCommitDID }),
  }
}

/** Build the handle a commit hands back: the post-commit state, everything else inherited. */
export async function deriveGroup(
  group: GroupHandle,
  state: ClientState,
  options?: YieldOptions,
): Promise<GroupHandle> {
  return await GroupHandle.create({
    state,
    credential: group.credential,
    // The post-commit handle keeps the source's receive retention, not ts-mls's defaults.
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
