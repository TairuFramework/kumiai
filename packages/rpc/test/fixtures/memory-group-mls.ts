import { isDeepStrictEqual } from 'node:util'
import { encodeMultibase, normalizeDID } from '@kokuin/token'
import {
  assertHubPublicKey,
  decodeSignedHubStatement,
  deriveChainID,
  deriveNodeID,
  digestSignedHubStatement,
  encodeSignedHubStatement,
  HubChainErrors,
  type HubKeyPair,
  hubKeyPairFromSeed,
  signHubStatement,
  verifyHubStatement,
} from '@kumiai/hub-chain'
import { XWING_KEM } from '@kumiai/mls'
import { hmac } from '@noble/hashes/hmac.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { concatBytes } from '@noble/hashes/utils.js'
import { constantTimeEqual, equalBytes } from '@sozai/bytes'
import { fromB64U, fromUTF, toB64U, toUTF } from '@sozai/codec'
import { CodedError } from '@sozai/error'
import { createRuntime } from '@sozai/runtime'

import type {
  CommitHeader,
  CommitTransition,
  GroupMLS,
  HubAnchorKeys,
  OpenedRecoveryVerdict,
  PendingRecovery,
  PendingRecoveryDelegation,
  RecoveryVerdict,
  RosterEntry,
} from '../../src/crypto.js'
import { fakeEpochSecret } from './fake-epoch-secret.js'

export type MemoryGroupMLS = GroupMLS & {
  snapshot: () => MemoryGroupMLSSnapshot
  restart: (overrides?: MemoryGroupMLSRestartOverrides) => MemoryGroupMLS
  epoch: () => number
  commits: () => number
  seen: () => number
  lastSender: () => string | undefined
  lastTransition: () => CommitTransition | undefined
  ledgerIDs: () => Array<string>
  fold: () => Map<string, string>
  leaves: () => Array<string>
  buildCommit: (
    tokens?: Array<string>,
    options?: { adds?: Array<string>; removes?: Array<string> },
  ) => Uint8Array
  adopt: (commit: Uint8Array) => void
  evict: (did: string) => void
  failNextRecoveryAdopt: () => void
  refuseNextRecoveryAdopt: () => void
}

export type MemoryRecoveryBinding = {
  id: string
  prefix: Array<unknown>
  capability?: string
  holderGrant?: string
  member?: { add: string; g: number }
  iat?: number
}
export type MemoryControllerEvent = {
  id: string
  op: 'add' | 'deny' | 'remove'
  target: string
  member?: { did: string; key: string }
  grants?: Array<{ capability: string; did: string; key: string }>
}
export type MemoryControllerLog = {
  chain: Array<string>
  events: Array<MemoryControllerEvent>
  grants?: Array<{ capability: string; did: string; key: string }>
}

function memberOf(binding: MemoryRecoveryBinding) {
  if (binding.member != null) return binding.member
  if (binding.capability?.startsWith('{')) {
    try {
      return (JSON.parse(binding.capability) as { mbr?: { add: string; g: number } }).mbr
    } catch {
      return null
    }
  }
}

function effectiveMember(log: MemoryControllerLog | undefined, member: { add: string; g: number }) {
  return (
    log != null &&
    member.g === 0 &&
    log.events.some((event) => event.op === 'add' && event.target === member.add) &&
    !log.events.some((event) => event.op === 'remove' && event.target === member.add)
  )
}

function isRemovedManager(log: MemoryControllerLog | undefined, did: string): boolean {
  const removed = new Set(
    log?.events.filter((event) => event.op === 'remove').map((event) => event.target),
  )
  const adds =
    log?.events.filter(
      (event) =>
        event.op === 'add' &&
        event.member != null &&
        normalizeDID(event.member.did) === normalizeDID(did),
    ) ?? []
  return (
    adds.some((event) => removed.has(event.target)) &&
    adds.every((event) => removed.has(event.target))
  )
}

function projectControllerLog(log: MemoryControllerLog | undefined, tokens: Array<string>) {
  const candidate = log == null ? undefined : structuredClone(log)
  for (const token of tokens) {
    if (!token.startsWith('management:')) continue
    const value = JSON.parse(token.slice('management:'.length)) as {
      op: string
      proof: MemoryControllerLog
      effects: Array<MemoryControllerEvent>
    }
    if (
      candidate == null ||
      !Array.isArray(value.proof?.chain) ||
      value.proof.chain.length !== 0 ||
      !Array.isArray(value.proof.events)
    )
      throw new Error('Unavailable controller log')
    const effects: Array<MemoryControllerEvent> = []
    for (const event of value.proof.events) {
      if (
        typeof event.id !== 'string' ||
        typeof event.target !== 'string' ||
        !['add', 'deny', 'remove'].includes(event.op) ||
        candidate.events.some((known) => known.id === event.id)
      )
        throw new Error('Invalid controller event')
      if (event.op !== 'add') effects.push(event)
      candidate.events.push(event)
    }
    if (
      !['log', 'revoke'].includes(value.op) ||
      (value.op === 'log' && effects.length > 0) ||
      JSON.stringify(effects) !== JSON.stringify(value.effects)
    )
      throw new Error('Controller effects mismatch')
  }
  return candidate
}

export type MemoryGroupMLSSnapshot = {
  groupID: string
  recoverySecret: Uint8Array
  appSecret: Uint8Array
  recoveryReceipts: Array<string>
  localDID?: string
  signatureKey?: string
  epoch: number
  handshakeGeneration: number
  lineage: string
  ledger: Array<string>
  ledgerHead: string
  bodies: Array<[string, string]>
  slots: Array<[number, string]>
  admissions: Array<[number, string]>
  binding?: MemoryRecoveryBinding
  controllerLog?: MemoryControllerLog
  hubAnchor?: HubAnchorKeys | null
  hubControllerHistory: Array<Uint8Array>
  unusable: Array<string>
  commits: number
  seen: number
}

export type MemoryGroupMLSRestartOverrides = {
  onAdvance?: (epoch: number) => void
  lineage?: string
}

export type MemoryGroupMLSOptions = {
  refusesLowerEpochs?: true
  appSecret?: Uint8Array
  hubEpochSeed?: (params: { epoch: number; lineage: string }) => Uint8Array
  recoveryDelegateKey?: () => HubKeyPair
  hubAnchor?: HubAnchorKeys | null
  restore?: MemoryGroupMLSSnapshot
  lineage?: string
  controllerLog?: MemoryControllerLog
  binding?: MemoryRecoveryBinding
  recoveryBinding?: () => Promise<MemoryRecoveryBinding | null>
  groupID?: string
  recoverySecret?: Uint8Array
  epoch?: number
  handshakeGeneration?: number
  persistHandshakeGeneration?: (generation: number) => void
  localDID?: string
  creatorDID?: string
  signatureKey?: string
  bodies?: Array<string>
  members?: Array<string>
  acceptsCommitter?: (committerDID: string) => boolean
  serveLedger?: (ledger: Array<string>) => Array<string>
  onAdvance?: (epoch: number) => void
}

export class MissingLedgerEntriesError extends CodedError {
  ids: Array<string>
  constructor(ids: Array<string>) {
    super(
      HubChainErrors.params('LEDGER_ENTRIES_MISSING', {
        message: `missing ledger entries: ${ids.join(', ')}`,
      }),
    )
    this.name = 'MissingLedgerEntriesError'
    this.ids = ids
  }
}

export class LedgerIncompleteError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'LedgerIncompleteError'
  }
}

export function memoryEntryID(token: string): string {
  return toB64U(sha256(fromUTF(token)))
}

export function memoryLedgerHead(entryIDs: Array<string>): string {
  let head = fromUTF('kumiai/memory-ledger-head/v1')
  for (const id of entryIDs) head = sha256(new Uint8Array([...head, ...fromUTF(id)]))
  return toB64U(head)
}

type MemoryCommit = {
  nonce?: string
  handshakeGeneration?: number
  epoch: number
  committerDID: string
  entryIDs: Array<string>
  head?: string
  external?: boolean
  signerDID?: string
  hubHandover?: string
  invalidContent?: true
  adds?: Array<string>
  bindings?: Record<string, MemoryRecoveryBinding>
  signatureKeys?: Record<string, string>
  removes?: Array<string>
}

export type EncodeMemoryCommitParams = {
  epoch: number
  committerDID: string
  entryIDs?: Array<string>
  options?: {
    hubHandover?: string
    nonce?: string
    handshakeGeneration?: number
    head?: string
    external?: boolean
    adds?: Array<string>
    bindings?: Record<string, MemoryRecoveryBinding>
    signatureKeys?: Record<string, string>
    removes?: Array<string>
    signerDID?: string
  }
}

export function encodeMemoryCommit({
  epoch,
  committerDID,
  entryIDs = [],
  options = {},
}: EncodeMemoryCommitParams): Uint8Array {
  const head = options.head ?? (entryIDs.length > 0 ? memoryLedgerHead(entryIDs) : undefined)
  const commit: MemoryCommit = {
    epoch,
    ...(options.nonce == null ? {} : { nonce: options.nonce }),
    handshakeGeneration: options.handshakeGeneration,
    hubHandover: options.hubHandover,
    committerDID,
    entryIDs,
    ...(head != null ? { head } : {}),
    ...(options.external === true ? { external: true } : {}),
    signerDID: options.signerDID ?? committerDID,
    ...(options.adds != null && options.adds.length > 0 ? { adds: options.adds } : {}),
    ...(options.bindings == null ? {} : { bindings: options.bindings }),
    ...(options.signatureKeys == null ? {} : { signatureKeys: options.signatureKeys }),
    ...(options.removes != null && options.removes.length > 0 ? { removes: options.removes } : {}),
  }
  return fromUTF(JSON.stringify(commit))
}

export function decodeMemoryCommit(commit: Uint8Array): MemoryCommit | null {
  if (commit.length === 0) return null
  try {
    const value = JSON.parse(toUTF(commit)) as MemoryCommit
    const isDIDArray = (v: unknown): boolean =>
      Array.isArray(v) && v.every((did) => typeof did === 'string')
    if (
      typeof value?.epoch !== 'number' ||
      (value.nonce != null && typeof value.nonce !== 'string') ||
      typeof value?.committerDID !== 'string' ||
      (value.head != null && typeof value.head !== 'string') ||
      (value.external != null && typeof value.external !== 'boolean') ||
      (value.signerDID != null && typeof value.signerDID !== 'string') ||
      (value.invalidContent != null && value.invalidContent !== true) ||
      !Array.isArray(value.entryIDs) ||
      (value.adds != null && !isDIDArray(value.adds)) ||
      (value.removes != null && !isDIDArray(value.removes))
    ) {
      return null
    }
    return value
  } catch {
    return null
  }
}

type MemoryGroupInfo = {
  delegation?: string
  parentKey?: string
  lineage: string
  to: string
  requestID: string
  epoch: number
  head: string
  members: Array<string>
  hubControllerHistory: Array<string>
  controllerLog?: MemoryControllerLog
  attested?: { signer: string; ledger: Array<string> }
}

type MemoryRecoveryRequest = {
  asksEveryone?: true
  delegateKey?: string
  groupID: string
  requestID: string
  requesterDID: string
  ephemeralKey: string
}

const SEAL_DOMAIN = {
  groupInfo: 'kumiai/memory-recovery/group-info/v1',
  ledger: 'kumiai/memory-recovery/ledger/v1',
  verdict: 'kumiai/memory-recovery/verdict/v1',
} as const

function isRecoveryVerdict(value: unknown): value is RecoveryVerdict {
  if (value == null || typeof value !== 'object') return false
  const v = value as Record<string, unknown>
  if (
    ![v.groupID, v.requestID, v.position, v.commitDigest].every(
      (field) => typeof field === 'string' && field.length > 0,
    )
  )
    return false
  return (
    v.verdict === 'superseded' ||
    (v.verdict === 'confirmed' &&
      Number.isSafeInteger(v.epoch) &&
      (v.epoch as number) >= 0 &&
      typeof v.tag === 'string') ||
    (v.verdict === 'refused' &&
      ['binding', 'lapse', 'floor', 'policy', 'invalid'].includes(v.reason as string))
  )
}

export type SealMemoryRecoveryVerdictParams = {
  request: Uint8Array
  signer: string
  verdict: unknown
}

export async function sealMemoryRecoveryVerdict({
  request,
  signer,
  verdict,
}: SealMemoryRecoveryVerdictParams): Promise<Uint8Array> {
  const to = JSON.parse(toUTF(request)) as MemoryRecoveryRequest
  return sealToKey({
    publicKey: fromB64U(to.ephemeralKey),
    context: sealContext({
      domain: SEAL_DOMAIN.verdict,
      requesterDID: to.requesterDID,
      requestID: to.requestID,
    }),
    payload: fromUTF(JSON.stringify({ signer, verdict })),
  })
}

const MIN_SEALED_LENGTH = XWING_KEM.encLength + 16

const runtime = createRuntime()

function randomBytes(length: number): Uint8Array {
  return runtime.getRandomValues(new Uint8Array(length))
}

function keystream(seed: Uint8Array, length: number): Uint8Array {
  const out = new Uint8Array(length)
  for (let offset = 0, counter = 0; offset < length; offset += 32, counter++) {
    const block = sha256(concatBytes(seed, fromUTF(`/${counter}`)))
    out.set(block.subarray(0, Math.min(32, length - offset)), offset)
  }
  return out
}

function xorWith(bytes: Uint8Array, pad: Uint8Array): Uint8Array {
  const out = new Uint8Array(bytes.length)
  for (let i = 0; i < bytes.length; i++) out[i] = (bytes[i] as number) ^ (pad[i] as number)
  return out
}

type SealContextParams = {
  domain: string
  requesterDID: string
  requestID: string
}

function sealContext({ domain, requesterDID, requestID }: SealContextParams): Uint8Array {
  return fromUTF(`${domain}|${requesterDID}|${requestID}`)
}

type SealToKeyParams = {
  publicKey: Uint8Array
  context: Uint8Array
  payload: Uint8Array
}

async function sealToKey({ publicKey, context, payload }: SealToKeyParams): Promise<Uint8Array> {
  const { enc, sharedSecret: shared } = await XWING_KEM.encap({
    recipientPublicKey: publicKey,
    randomBytes,
  })
  const ct = xorWith(payload, keystream(concatBytes(shared, enc, context), payload.length))
  const tag = sha256(concatBytes(shared, context, ct)).subarray(0, 16)
  return concatBytes(enc, tag, ct)
}

type OpenWithKeyParams = {
  privateKey: Uint8Array
  context: Uint8Array
  sealed: Uint8Array
}

async function openWithKey({
  privateKey,
  context,
  sealed,
}: OpenWithKeyParams): Promise<Uint8Array | null> {
  if (sealed.length < MIN_SEALED_LENGTH) return null
  const enc = sealed.slice(0, XWING_KEM.encLength)
  const tag = sealed.slice(XWING_KEM.encLength, XWING_KEM.encLength + 16)
  const ct = sealed.slice(XWING_KEM.encLength + 16)
  let shared: Uint8Array
  try {
    shared = await XWING_KEM.decap({ enc, recipientPrivateKey: privateKey })
  } catch {
    return null
  }
  const expected = sha256(concatBytes(shared, context, ct)).subarray(0, 16)
  if (!constantTimeEqual(tag, expected)) return null
  return xorWith(ct, keystream(concatBytes(shared, enc, context), ct.length))
}

export function memoryNextLineage(held: string, commit: Uint8Array): string {
  return toB64U(sha256(concatBytes(fromUTF(held), sha256(commit))))
}

export function createMemoryGroupMLS(creationOptions: MemoryGroupMLSOptions = {}): MemoryGroupMLS {
  const restored =
    creationOptions.restore == null ? undefined : structuredClone(creationOptions.restore)
  const options =
    restored == null
      ? creationOptions
      : {
          ...creationOptions,
          ...restored,
          bodies: undefined,
          lineage: creationOptions.lineage ?? restored.lineage,
        }
  if (options.hubAnchor != null) {
    assertHubPublicKey(options.hubAnchor.genesisKey)
    if (options.hubAnchor.initialControllerKey !== null) {
      assertHubPublicKey(options.hubAnchor.initialControllerKey)
    }
  }
  const hubAnchor =
    options.hubAnchor == null
      ? null
      : {
          genesisKey: new Uint8Array(options.hubAnchor.genesisKey),
          initialControllerKey:
            options.hubAnchor.initialControllerKey === null
              ? null
              : new Uint8Array(options.hubAnchor.initialControllerKey),
        }
  let recoveryReceipts = [...(restored?.recoveryReceipts ?? [])]
  const appSecret = options.appSecret ?? restored?.appSecret
  const recoverySecret = options.recoverySecret ?? new Uint8Array(32).fill(0x33)
  let controllerLog =
    options.controllerLog == null ? undefined : structuredClone(options.controllerLog)
  const localDID = options.localDID
  const acceptsCommitter = options.acceptsCommitter ?? (() => true)
  const serveLedger = options.serveLedger ?? ((ledger: Array<string>) => ledger)
  let epoch = options.epoch ?? 0
  let handshakeGeneration = options.handshakeGeneration ?? 0
  let commits = restored?.commits ?? 0
  let seen = restored?.seen ?? 0
  let lastSender: string | undefined
  let lastTransition: CommitTransition | undefined
  let ledger: Array<string> = restored?.ledger ?? []
  let ledgerHead = restored?.ledgerHead ?? memoryLedgerHead([])
  const bodies = new Map<string, string>(restored?.bodies)
  for (const token of options.bodies ?? []) bodies.set(memoryEntryID(token), token)
  const slots = new Map<number, string>(restored?.slots)
  ;(restored != null ? [] : (options.members ?? (localDID != null ? [localDID] : []))).forEach(
    (did, i) => {
      slots.set(i, did)
    },
  )

  const lowestFreeSlot = (): number => {
    let i = 0
    while (slots.has(i)) i++
    return i
  }
  const admissions = new Map<number, string>(restored?.admissions)
  const slotAdd = (did: string, admission?: string): void => {
    if ([...slots.values()].includes(did)) return
    const slot = lowestFreeSlot()
    slots.set(slot, did)
    if (admission != null) admissions.set(slot, admission)
  }
  const slotRemoveDID = (did: string): void => {
    for (const [i, d] of slots) {
      if (d === did) {
        slots.delete(i)
        admissions.delete(i)
      }
    }
  }
  const clearAdmission = (did: string): void => {
    for (const [i, d] of slots) if (d === did) admissions.delete(i)
  }
  const slotHas = (did: string): boolean => [...slots.values()].includes(did)
  const occupiedDIDs = (): Array<string> =>
    [...slots.keys()].sort((a, b) => a - b).map((i) => slots.get(i) as string)
  const rosterEntries = (): Array<RosterEntry> =>
    [...slots.keys()]
      .sort((a, b) => a - b)
      .map((i) => {
        const did = slots.get(i) as string
        const admission = admissions.get(i)
        return { did, leafIndex: i, longForm: did, ...(admission != null ? { admission } : {}) }
      })
  const groupID = options.groupID ?? 'memory-group'
  let lineage = options.lineage ?? toB64U(sha256(fromUTF(JSON.stringify([groupID, epoch]))))
  const hubEpochSeed = (at: number, branch: string) =>
    options.hubEpochSeed?.({ epoch: at, lineage: branch }) ??
    fakeEpochSecret({ epoch: at, label: 'kumiai/hub-epoch-key/v1', length: 32 })
  type ConfirmationKeyAtParams = {
    at: number
    position: string
    digest: string
    lineage: string
  }

  const confirmationKeyAt = ({
    at,
    position,
    digest,
    lineage,
  }: ConfirmationKeyAtParams): Uint8Array => {
    return sha256(
      concatBytes(
        recoverySecret,
        fromUTF(JSON.stringify([groupID, at, position, digest, lineage])),
      ),
    )
  }

  const tagFor = (key: Uint8Array, requestID: string): string =>
    encodeMultibase(hmac(sha256, key, fromUTF(requestID)))
  const ephemeralKeys = new Map<
    string,
    {
      key: Uint8Array
      delegate: HubKeyPair | null
      requiresDelegate: boolean
      expiresAt: number
      timer: ReturnType<typeof setTimeout>
    }
  >()
  const sweepRecoveryKeys = (): void => {
    for (const [requestID, held] of ephemeralKeys) {
      if (held.expiresAt <= Date.now()) {
        clearTimeout(held.timer)
        held.key.fill(0)
        held.delegate?.secretKey.fill(0)
        ephemeralKeys.delete(requestID)
      }
    }
  }
  let failRecoveryAdopt = false
  let refuseRecoveryAdopt = false
  let binding = options.binding
  let preparedBinding = binding
  let prepared = false
  let asked = false
  const unusable = new Set<string>(restored?.unusable)
  const bindingID = (value: MemoryRecoveryBinding): string =>
    JSON.stringify([
      value.id,
      value.prefix,
      value.capability,
      value.holderGrant,
      value.member,
      value.iat,
    ])
  type BindingRefusalParams = {
    value: MemoryRecoveryBinding | undefined
    did: string | undefined
    key: string | undefined
    log: MemoryControllerLog | undefined
  }

  const bindingRefusal = ({
    value,
    did,
    key,
    log,
  }: BindingRefusalParams): 'invalid' | 'binding' | undefined => {
    if (did == null || isRemovedManager(log, did)) return 'binding'
    if (
      log?.events.some(
        (event) => event.op === 'deny' && normalizeDID(event.target) === normalizeDID(did),
      )
    )
      return 'invalid'
    if (
      value == null ||
      normalizeDID(value.id) !== normalizeDID(options.binding?.id ?? '') ||
      JSON.stringify(value.prefix) !== JSON.stringify(log?.chain) ||
      (log?.events.length ?? 0) > 32
    )
      return 'binding'
    const member = memberOf(value)
    if (member === undefined) {
      return log?.grants?.some(
        (grant) =>
          grant.capability === value.capability &&
          normalizeDID(grant.did) === normalizeDID(did) &&
          grant.key === key,
      )
        ? undefined
        : 'binding'
    }
    if (member == null || !effectiveMember(log, member) || key == null) return 'binding'
    const admission = log?.events.find((event) => event.op === 'add' && event.target === member.add)
    if (admission?.member == null) return 'binding'
    if (value.member != null) {
      return normalizeDID(admission.member.did) === normalizeDID(did) &&
        admission.member.key === key
        ? undefined
        : 'binding'
    }
    return admission.grants?.some(
      (grant) =>
        grant.capability === value.capability &&
        normalizeDID(grant.did) === normalizeDID(did) &&
        grant.key === key,
    )
      ? undefined
      : 'binding'
  }
  const usable = (
    value: MemoryRecoveryBinding | undefined,
    log: MemoryControllerLog | undefined,
  ): boolean => {
    if (value == null || unusable.has(bindingID(value))) return false
    return bindingRefusal({ value, did: localDID, key: options.signatureKey, log }) == null
  }
  const askBinding = async (): Promise<MemoryRecoveryBinding | undefined> => {
    if (asked) return
    asked = true
    const offered = await options.recoveryBinding?.()
    return offered != null && usable(offered, controllerLog) ? offered : undefined
  }
  const prepare = async (): Promise<'ready' | 'renewal-required'> => {
    prepared = true
    asked = false
    preparedBinding = binding
    if (binding == null || usable(preparedBinding, controllerLog)) return 'ready'
    preparedBinding = await askBinding()
    return usable(preparedBinding, controllerLog) ? 'ready' : 'renewal-required'
  }

  const advance = (to: number, commit: Uint8Array): void => {
    lineage = memoryNextLineage(lineage, commit)
    epoch = to
    handshakeGeneration = 0
    options.onAdvance?.(epoch)
  }

  type AuthorizeParams = {
    request: Uint8Array
    label: string
    requireMember?: boolean
  }

  const authorize = ({
    request,
    label,
    requireMember = true,
  }: AuthorizeParams): MemoryRecoveryRequest => {
    let parsed: MemoryRecoveryRequest
    try {
      parsed = JSON.parse(toUTF(request)) as MemoryRecoveryRequest
    } catch (cause) {
      throw new Error(`${label}: the request does not parse`, { cause })
    }
    if (
      parsed?.groupID !== groupID ||
      (parsed?.asksEveryone !== undefined && parsed.asksEveryone !== true) ||
      typeof parsed?.requesterDID !== 'string' ||
      typeof parsed?.requestID !== 'string' ||
      typeof parsed?.ephemeralKey !== 'string'
    ) {
      throw new Error(`${label}: the request is malformed`)
    }
    if (isRemovedManager(controllerLog, parsed.requesterDID))
      throw new Error(`${label}: the requester has a recorded management removal`)
    if (requireMember && !slotHas(parsed.requesterDID)) {
      throw new Error(`${label}: ${parsed.requesterDID} has no leaf in the current tree`)
    }
    return parsed
  }

  type SealReplyParams = {
    domain: string
    to: MemoryRecoveryRequest
    payload: Uint8Array
  }

  const sealReply = ({ domain, to, payload }: SealReplyParams): Promise<Uint8Array> =>
    sealToKey({
      publicKey: fromB64U(to.ephemeralKey),
      context: sealContext({ domain, requesterDID: to.requesterDID, requestID: to.requestID }),
      payload,
    })

  type OpenReplyParams = {
    domain: string
    sealed: Uint8Array
    requestID: string
  }

  const openReply = async ({
    domain,
    sealed,
    requestID,
  }: OpenReplyParams): Promise<Uint8Array | null> => {
    sweepRecoveryKeys()
    const privateKey = ephemeralKeys.get(requestID)?.key
    if (privateKey == null) return null
    return openWithKey({
      privateKey,
      context: sealContext({ domain, requesterDID: localDID ?? '', requestID }),
      sealed,
    })
  }

  const open = async (sealed: Uint8Array, requestID: string): Promise<MemoryGroupInfo | null> => {
    const opened = await openReply({ domain: SEAL_DOMAIN.groupInfo, sealed, requestID })
    if (opened == null) return null
    let info: MemoryGroupInfo
    try {
      info = JSON.parse(toUTF(opened)) as MemoryGroupInfo
    } catch {
      return null
    }
    if (
      typeof info?.to !== 'string' ||
      typeof info?.epoch !== 'number' ||
      typeof info.lineage !== 'string'
    )
      return null
    if (info.requestID !== requestID) return null
    return info
  }

  let hubControllerHistory = structuredClone(
    options.restore?.hubControllerHistory ??
      (hubAnchor?.initialControllerKey == null ? [] : [hubAnchor.initialControllerKey]),
  )

  const enact = (parsed: MemoryCommit, commit: Uint8Array): void => {
    if (parsed.hubHandover != null) {
      const key = hubControllerHistory.at(-1)
      if (key == null || hubAnchor == null) throw new Error('Missing hub controller anchor')
      const statement = verifyHubStatement({
        signed: decodeSignedHubStatement(fromB64U(parsed.hubHandover)),
        publicKey: key,
        kind: 'controllerHandover',
      })
      if (
        !equalBytes(statement.chainID, deriveChainID(hubAnchor.genesisKey)) ||
        hubControllerHistory.length > 64 ||
        statement.index !== hubControllerHistory.length ||
        statement.epoch !== epoch
      ) {
        throw new Error('Invalid hub controller handover')
      }
      hubControllerHistory.push(statement.controllerKey)
    }
    controllerLog = projectControllerLog(
      controllerLog,
      parsed.entryIDs.map((id) => bodies.get(id) ?? ''),
    )
    ledger.push(...parsed.entryIDs)
    if (parsed.head != null) ledgerHead = parsed.head
    if (parsed.removes != null) {
      for (const did of parsed.removes) slotRemoveDID(did)
    }
    if (!parsed.external) clearAdmission(parsed.committerDID)
    if (parsed.adds != null) {
      for (const did of parsed.adds) slotAdd(did, `${did}#${parsed.epoch}`)
    }
    if (parsed.external) {
      slotRemoveDID(parsed.committerDID)
      slotAdd(parsed.committerDID)
    }
    advance(epoch + 1, commit)
  }

  const ledgerTokens = (): Array<string> =>
    ledger.flatMap((id) => {
      const token = bodies.get(id)
      return token == null ? [] : [token]
    })

  const fold = (tokens: Array<string>): Map<string, string> => {
    const folded = new Map<string, string>()
    for (const token of tokens) {
      const split = token.indexOf('=')
      if (split > 0) folded.set(token.slice(0, split), token.slice(split + 1))
    }
    return folded
  }

  const isLedgerComplete = (): boolean => memoryLedgerHead(ledger) === ledgerHead

  const trustedResponders = (): Array<string> | null => {
    const creatorDID = options.creatorDID
    if (creatorDID == null) return null
    const folded = fold(ledgerTokens())
    const admins = occupiedDIDs().filter(
      (did) => did === creatorDID || folded.get(`role:${did}`) === 'admin',
    )
    const managed = admins.some((did) => did !== creatorDID)
    return managed || !isLedgerComplete() ? admins : occupiedDIDs()
  }

  const removals = (tokens: Array<string>): Array<string> =>
    [...fold(tokens).keys()].filter((key) => key.startsWith('removed:'))

  const refusesReply = ({ attested, epoch: offeredEpoch }: MemoryGroupInfo): boolean => {
    if (options.refusesLowerEpochs === true && offeredEpoch + 1 < epoch) return true
    const trusted = trustedResponders()
    if (trusted == null) return false
    if (attested == null || !trusted.includes(attested.signer)) return true
    const offered = removals(attested.ledger)
    return removals(ledgerTokens()).some((known) => !offered.includes(known))
  }

  const snapshot = (): MemoryGroupMLSSnapshot => {
    return structuredClone({
      groupID,
      recoverySecret,
      appSecret: appSecret ?? new Uint8Array(32).fill(0xab),
      recoveryReceipts,
      localDID,
      signatureKey: options.signatureKey,
      epoch,
      handshakeGeneration,
      lineage,
      ledger,
      ledgerHead,
      bodies: [...bodies],
      slots: [...slots],
      admissions: [...admissions],
      binding,
      controllerLog,
      hubAnchor,
      hubControllerHistory,
      unusable: [...unusable],
      commits,
      seen,
    })
  }

  return {
    recoveryInstallState: async ({ commitDigest, epoch: at, label }) => {
      if (!recoveryReceipts.includes(commitDigest))
        return { kind: 'absent', isCertain: recoveryReceipts.length < 16 }
      if (recoveryReceipts[0] !== commitDigest || epoch !== at) return { kind: 'overtaken' }
      return {
        kind: 'current',
        exported: { secret: fakeEpochSecret({ epoch, label, base: appSecret }), epoch },
      }
    },
    snapshot,
    restart: (overrides = {}) => {
      return createMemoryGroupMLS({
        ...creationOptions,
        ...overrides,
        lineage: overrides.lineage,
        restore: snapshot(),
      })
    },
    epoch: () => epoch,
    commits: () => commits,
    seen: () => seen,
    lastSender: () => lastSender,
    lastTransition: () => lastTransition,
    ledgerIDs: () => [...ledger],
    leaves: () => occupiedDIDs(),
    async rosterEntries() {
      return rosterEntries()
    },
    fold: () => fold(ledgerTokens()),
    trustedResponders: async () => trustedResponders(),
    failNextRecoveryAdopt() {
      failRecoveryAdopt = true
    },
    refuseNextRecoveryAdopt() {
      refuseRecoveryAdopt = true
    },
    buildCommit(
      tokens: Array<string> = [],
      options: { adds?: Array<string>; removes?: Array<string> } = {},
    ) {
      const entryIDs = tokens.map((token) => {
        const id = memoryEntryID(token)
        bodies.set(id, token)
        return id
      })
      return encodeMemoryCommit({
        epoch,
        committerDID: localDID ?? '',
        entryIDs,
        options: {
          handshakeGeneration,
          head: memoryLedgerHead([...ledger, ...entryIDs]),
          ...(options.adds != null ? { adds: options.adds } : {}),
          ...(options.removes != null ? { removes: options.removes } : {}),
        },
      })
    },
    adopt(commit: Uint8Array) {
      const parsed = decodeMemoryCommit(commit)
      if (parsed == null || parsed.epoch !== epoch) {
        throw new Error("adopt: not a commit framed at this member's current epoch")
      }
      enact(parsed, commit)
    },
    evict(did: string) {
      slotRemoveDID(did)
    },
    async readEpoch(): Promise<number> {
      return epoch
    },
    async prepareCommitBuild() {
      handshakeGeneration++
      options.persistHandshakeGeneration?.(handshakeGeneration)
    },
    async commitBuildFramed() {},
    prepareRecovery: prepare,
    async verifyRecoveryRequest(request) {
      try {
        const verified = authorize({
          request,
          label: 'verifyRecoveryRequest',
          requireMember: false,
        })
        return {
          groupID,
          requestID: verified.requestID,
          requesterDID: verified.requesterDID,
          ...(verified.asksEveryone === true ? { asksEveryone: true as const } : {}),
        }
      } catch {
        return null
      }
    },
    sendAdmission: () => ({ epoch, admissible: true }),
    async readCommitHeader(commit: Uint8Array): Promise<CommitHeader | null> {
      const parsed = decodeMemoryCommit(commit)
      if (parsed == null) return null
      const isExternal = parsed.external === true
      if (parsed.epoch !== epoch) {
        return { epoch: parsed.epoch, ...(isExternal ? { external: true } : {}) }
      }
      if ((parsed.signerDID ?? parsed.committerDID) !== parsed.committerDID) {
        return { epoch: parsed.epoch, ...(isExternal ? { external: true } : {}) }
      }
      return {
        epoch: parsed.epoch,
        committerDID: parsed.committerDID,
        ...(isExternal ? { external: true } : {}),
      }
    },
    async processCommit({ commit, context, transition }) {
      lastSender = context.senderDID
      lastTransition = transition
      seen += 1
      const parsed = decodeMemoryCommit(commit)
      if (parsed == null) {
        return { advanced: false, epochBefore: epoch, epochAfter: epoch }
      }
      if (parsed.epoch !== epoch) {
        return { advanced: false, epochBefore: epoch, epochAfter: epoch }
      }
      try {
        if (hubAnchor == null) {
          if (transition != null) throw new Error('Unexpected transition')
        } else {
          if (transition == null) throw new Error('Missing transition')
          const chainID = deriveChainID(hubAnchor.genesisKey)
          const parentKey = hubKeyPairFromSeed(hubEpochSeed(epoch, lineage))
          const childKey = hubKeyPairFromSeed(
            hubEpochSeed(epoch + 1, memoryNextLineage(lineage, commit)),
          )
          try {
            const parent = deriveNodeID({ chainID, publicKey: parentKey.publicKey })
            const delegation =
              transition.delegation == null
                ? null
                : verifyHubStatement({
                    signed: decodeSignedHubStatement(transition.delegation),
                    publicKey: parentKey.publicKey,
                    kind: 'delegation',
                  })
            const rotation = verifyHubStatement({
              signed: decodeSignedHubStatement(transition.rotation),
              publicKey: delegation?.delegateKey ?? parentKey.publicKey,
              kind: 'rotation',
            })
            const handover =
              parsed.hubHandover == null
                ? null
                : digestSignedHubStatement(decodeSignedHubStatement(fromB64U(parsed.hubHandover)))
            if (
              context.senderDID == null ||
              normalizeDID(rotation.committerDID) !== normalizeDID(context.senderDID) ||
              normalizeDID(rotation.committerDID) !== normalizeDID(parsed.committerDID) ||
              rotation.commitTopic !== transition.topicID ||
              !equalBytes(rotation.chainID, chainID) ||
              !equalBytes(rotation.parent, parent) ||
              rotation.epoch !== epoch + 1 ||
              !equalBytes(rotation.childKey, childKey.publicKey) ||
              (delegation != null &&
                (!equalBytes(delegation.chainID, chainID) ||
                  !equalBytes(delegation.parent, parent) ||
                  normalizeDID(delegation.requesterDID) !== normalizeDID(rotation.committerDID))) ||
              (handover == null
                ? transition.handover != null || rotation.handover != null
                : transition.handover == null ||
                  rotation.handover == null ||
                  !equalBytes(handover, rotation.handover) ||
                  !equalBytes(
                    handover,
                    digestSignedHubStatement(decodeSignedHubStatement(transition.handover)),
                  ))
            )
              throw new Error('Invalid transition')
          } finally {
            parentKey.secretKey.fill(0)
            childKey.secretKey.fill(0)
          }
        }
      } catch {
        return { advanced: false, epochBefore: epoch, epochAfter: epoch, refusal: 'transition' }
      }
      const admissions = [...(parsed.adds ?? []), ...(parsed.external ? [parsed.committerDID] : [])]
      if (controllerLog != null || binding != null || parsed.bindings != null) {
        for (const did of admissions) {
          const refusal = bindingRefusal({
            value: parsed.bindings?.[did],
            did,
            key: parsed.signatureKeys?.[did],
            log: controllerLog,
          })
          if (refusal != null)
            return {
              advanced: false,
              epochBefore: epoch,
              epochAfter: epoch,
              refusal,
            }
        }
      }
      if (
        parsed.invalidContent === true ||
        (parsed.signerDID ?? parsed.committerDID) !== parsed.committerDID
      ) {
        return {
          advanced: false,
          epochBefore: epoch,
          epochAfter: epoch,
          refusal: 'invalid' as const,
        }
      }
      if (localDID != null && parsed.removes?.includes(localDID)) {
        slotRemoveDID(localDID)
        return { advanced: false, epochBefore: epoch, epochAfter: epoch }
      }
      if (localDID != null && parsed.committerDID === localDID) {
        return {
          advanced: false,
          epochBefore: epoch,
          epochAfter: epoch,
          refusal: 'invalid' as const,
        }
      }
      if (!acceptsCommitter(parsed.committerDID)) {
        return {
          advanced: false,
          epochBefore: epoch,
          epochAfter: epoch,
          refusal: 'policy' as const,
        }
      }
      const missing = parsed.entryIDs.filter((id) => !bodies.has(id))
      if (missing.length > 0) {
        const tokens = (await context.resolveLedgerEntries?.(missing)) ?? []
        for (const token of tokens) {
          const id = memoryEntryID(token)
          if (missing.includes(id)) bodies.set(id, token)
        }
        const stillMissing = parsed.entryIDs.filter((id) => !bodies.has(id))
        if (stillMissing.length > 0) {
          throw new MissingLedgerEntriesError(stillMissing)
        }
      }
      const epochBefore = epoch
      try {
        enact(parsed, commit)
      } catch {
        return { advanced: false, epochBefore, epochAfter: epoch, refusal: 'invalid' }
      }
      commits += 1
      return { advanced: true, epochBefore, epochAfter: epoch }
    },
    async isLedgerComplete() {
      return isLedgerComplete()
    },
    async getLedger() {
      return ledgerTokens()
    },
    async bootstrapLedger(tokens: Array<string>) {
      const entryIDs = tokens.map(memoryEntryID)
      if (memoryLedgerHead(entryIDs) !== ledgerHead) {
        throw new LedgerIncompleteError(
          'bootstrapLedger: the gathered ledger does not fold to the head this group attests to',
        )
      }
      for (const token of tokens) bodies.set(memoryEntryID(token), token)
      ledger = entryIDs
    },
    discardRecoveryRequest(requestID) {
      const held = ephemeralKeys.get(requestID)
      if (held != null) clearTimeout(held.timer)
      held?.key.fill(0)
      held?.delegate?.secretKey.fill(0)
      ephemeralKeys.delete(requestID)
    },
    async createRecoveryRequest({ requestID, purpose, deadlineMs, asksEveryone }) {
      const requesterDID = localDID ?? ''
      const privateKey = randomBytes(XWING_KEM.privateKeyLength)
      sweepRecoveryKeys()
      const previous = ephemeralKeys.get(requestID)
      if (previous != null) clearTimeout(previous.timer)
      ephemeralKeys.get(requestID)?.key.fill(0)
      ephemeralKeys.get(requestID)?.delegate?.secretKey.fill(0)
      const delegate =
        purpose === 'rejoin' && hubAnchor != null
          ? (options.recoveryDelegateKey?.() ?? hubKeyPairFromSeed(randomBytes(32)))
          : null
      const retentionMS = Math.max(120_000, deadlineMs ?? 0)
      const timer = setTimeout(() => {
        const held = ephemeralKeys.get(requestID)
        if (held?.key !== privateKey) return
        held.key.fill(0)
        held.delegate?.secretKey.fill(0)
        ephemeralKeys.delete(requestID)
      }, retentionMS)
      const nodeTimer = timer as unknown as { unref?: () => void }
      nodeTimer.unref?.()
      ephemeralKeys.set(requestID, {
        key: privateKey,
        delegate,
        requiresDelegate: delegate != null,
        timer,
        expiresAt: Date.now() + retentionMS,
      })
      return fromUTF(
        JSON.stringify({
          groupID,
          requestID,
          requesterDID,
          ...(asksEveryone === true ? { asksEveryone: true as const } : {}),
          ...(delegate == null ? {} : { delegateKey: toB64U(delegate.publicKey) }),
          ephemeralKey: toB64U(await XWING_KEM.publicKeyFromPrivate(privateKey)),
        } satisfies MemoryRecoveryRequest),
      )
    },
    async confirmationKey({ position, commitDigest }) {
      return {
        epoch,
        key: confirmationKeyAt({ at: epoch, position, digest: commitDigest, lineage }),
      }
    },
    async sealRecoveryVerdict({ request, verdict }) {
      const to = authorize({ request, label: 'sealRecoveryVerdict', requireMember: false })
      if (
        !isRecoveryVerdict(verdict) ||
        verdict.groupID !== groupID ||
        verdict.requestID !== to.requestID
      )
        throw new Error('Verdict does not bind request')
      return sealReply({
        domain: SEAL_DOMAIN.verdict,
        to,
        payload: fromUTF(JSON.stringify({ signer: localDID, verdict })),
      })
    },
    async openRecoveryVerdict({ sealed, requestID }) {
      const opened = await openReply({ domain: SEAL_DOMAIN.verdict, sealed, requestID })
      if (opened == null) return null
      try {
        const value = JSON.parse(toUTF(opened)) as OpenedRecoveryVerdict
        if (
          typeof value.signer !== 'string' ||
          !isRecoveryVerdict(value.verdict) ||
          value.verdict?.groupID !== groupID ||
          value.verdict.requestID !== requestID
        )
          return null
        return value
      } catch {
        return null
      }
    },
    async sealGroupInfo(request: Uint8Array) {
      const to = authorize({ request, label: 'sealGroupInfo' })
      const parentKey = hubKeyPairFromSeed(hubEpochSeed(epoch, lineage))
      let delegation: string | undefined
      try {
        if (to.delegateKey != null && hubAnchor != null) {
          const chainID = deriveChainID(hubAnchor.genesisKey)
          delegation = toB64U(
            encodeSignedHubStatement(
              signHubStatement({
                secretKey: parentKey.secretKey,
                statement: {
                  kind: 'delegation',
                  chainID,
                  parent: deriveNodeID({ chainID, publicKey: parentKey.publicKey }),
                  delegateKey: fromB64U(to.delegateKey),
                  requesterDID: normalizeDID(to.requesterDID),
                  notAfter: Math.floor(Date.now() / 1000) + 600,
                  nonce: randomBytes(32),
                },
              }),
            ),
          )
        }
      } finally {
        parentKey.secretKey.fill(0)
      }
      return sealReply({
        domain: SEAL_DOMAIN.groupInfo,
        to,
        payload: fromUTF(
          JSON.stringify({
            ...(delegation == null ? {} : { delegation, parentKey: toB64U(parentKey.publicKey) }),
            to: to.requesterDID,
            requestID: to.requestID,
            epoch,
            lineage,
            members: occupiedDIDs(),
            hubControllerHistory: hubControllerHistory.map(toB64U),
            head: ledgerHead,
            controllerLog,
            ...(options.creatorDID == null
              ? {}
              : { attested: { signer: localDID ?? '', ledger: ledgerTokens() } }),
          } satisfies MemoryGroupInfo),
        ),
      })
    },
    async sealLedger(request: Uint8Array) {
      const to = authorize({ request, label: 'sealLedger' })
      return sealReply({
        domain: SEAL_DOMAIN.ledger,
        to,
        payload: fromUTF(JSON.stringify(serveLedger(ledgerTokens()))),
      })
    },
    async openSealedLedger({ sealed, requestID }) {
      const opened = await openReply({ domain: SEAL_DOMAIN.ledger, sealed, requestID })
      if (opened == null) return null
      try {
        const tokens = JSON.parse(toUTF(opened)) as Array<string>
        if (!Array.isArray(tokens) || tokens.some((token) => typeof token !== 'string')) return null
        return tokens
      } catch {
        return null
      }
    },
    async applyRecovery({
      sealed,
      requestID,
    }): Promise<PendingRecovery | { renewalRequired: true } | null> {
      sweepRecoveryKeys()
      const held = ephemeralKeys.get(requestID)
      if (held?.requiresDelegate && held.delegate == null) return null
      const delegate = held?.delegate ?? null
      if (held != null) held.delegate = null
      let transferred = false
      let returnsDelegate = true
      try {
        const info = await open(sealed, requestID)
        if (info == null || refusesReply(info)) return null
        const trusted = trustedResponders()
        if (controllerLog != null) {
          if (info.controllerLog == null) return null
          const { events: knownEvents, ...knownState } = controllerLog
          const { events: offeredEvents, ...offeredState } = info.controllerLog
          if (
            !isDeepStrictEqual(knownState, offeredState) ||
            !Array.isArray(offeredEvents) ||
            !knownEvents.every((known) => {
              return offeredEvents.some((event) => isDeepStrictEqual(known, event))
            })
          )
            return null
        }
        let closed = false
        let claimed = false
        const close = () => {
          closed = true
          delegate?.secretKey.fill(0)
        }
        let authorizedDelegation: Omit<PendingRecoveryDelegation, 'child' | 'childKey'> | undefined
        if (delegate != null) {
          if (info.delegation == null || info.parentKey == null || hubAnchor == null) return null
          const chainID = deriveChainID(hubAnchor.genesisKey)
          const signed = decodeSignedHubStatement(fromB64U(info.delegation))
          const statement = verifyHubStatement({
            signed,
            publicKey: fromB64U(info.parentKey),
            kind: 'delegation',
          })
          if (
            !equalBytes(statement.chainID, chainID) ||
            !equalBytes(
              statement.parent,
              deriveNodeID({ chainID, publicKey: fromB64U(info.parentKey) }),
            ) ||
            !equalBytes(statement.delegateKey, delegate.publicKey) ||
            statement.requesterDID !== normalizeDID(localDID ?? '')
          )
            return null
          authorizedDelegation = {
            chainID,
            parent: statement.parent,
            delegation: fromB64U(info.delegation),
            notAfter: statement.notAfter,
          }
        } else if (info.delegation != null || info.parentKey != null) return null
        if (!prepared) await prepare()
        if (
          (binding != null || info.controllerLog != null) &&
          !usable(preparedBinding, info.controllerLog)
        ) {
          preparedBinding = await askBinding()
          if (!usable(preparedBinding, info.controllerLog)) {
            returnsDelegate = false
            return { renewalRequired: true }
          }
        }
        const candidateBinding =
          preparedBinding == null ? undefined : structuredClone(preparedBinding)
        const candidateBindingID =
          candidateBinding == null ? undefined : bindingID(candidateBinding)
        let accepted = false
        let refused = false
        let tuple: { position: string; commitDigest: string; tag: string } | undefined
        const commit = encodeMemoryCommit({
          epoch: info.epoch,
          committerDID: localDID ?? '',
          entryIDs: [],
          options: {
            head: info.head,
            external: true,
            nonce: requestID,
            ...(candidateBinding == null || localDID == null
              ? {}
              : {
                  bindings: { [localDID]: candidateBinding },
                  signatureKeys:
                    options.signatureKey == null ? undefined : { [localDID]: options.signatureKey },
                }),
          },
        })
        let delegated: PendingRecovery['delegated'] = null
        if (authorizedDelegation != null) {
          const child = hubKeyPairFromSeed(
            hubEpochSeed(info.epoch + 1, memoryNextLineage(info.lineage, commit)),
          )
          child.secretKey.fill(0)
          delegated = {
            ...authorizedDelegation,
            child: deriveNodeID({
              chainID: authorizedDelegation.chainID,
              publicKey: child.publicKey,
            }),
            childKey: child.publicKey,
          }
        }
        sweepRecoveryKeys()
        if (ephemeralKeys.get(requestID) !== held) {
          returnsDelegate = false
          close()
          return null
        }
        transferred = true
        return {
          delegated: structuredClone(delegated),
          onDiscarded: close,
          signRotation: async (transcript) => {
            if (closed || claimed) throw new Error('Recovery signer closed')
            claimed = true
            try {
              const signingTranscript = structuredClone(transcript)
              if (delegated == null || delegate == null)
                throw new Error('Missing recovery delegation')
              if (
                !equalBytes(signingTranscript.chainID, delegated.chainID) ||
                normalizeDID(signingTranscript.committerDID) !== normalizeDID(localDID ?? '')
              )
                throw new Error('Invalid recovery transcript')
              await Promise.resolve()
              if (closed) throw new Error('Recovery signer closed')
              const signed = signHubStatement({
                secretKey: delegate.secretKey,
                statement: {
                  kind: 'rotation',
                  chainID: signingTranscript.chainID,
                  commitTopic: signingTranscript.commitTopic,
                  expectedHead: signingTranscript.expectedHead,
                  publishID: signingTranscript.publishID,
                  committerDID: normalizeDID(localDID ?? ''),
                  parent: delegated.parent,
                  epoch: info.epoch + 1,
                  childKey: delegated.childKey,
                  handover: null,
                },
              })
              return {
                epoch: info.epoch + 1,
                parent: delegated.parent.slice(),
                child: delegated.child.slice(),
                childKey: delegated.childKey.slice(),
                handover: null,
                signed,
              }
            } finally {
              close()
            }
          },
          commit,
          epoch: info.epoch + 1,
          markBindingUnusable: () => {
            if (candidateBindingID == null) return
            const id = candidateBindingID
            unusable.delete(id)
            unusable.add(id)
            while (unusable.size > 16) {
              const oldest = unusable.values().next().value
              if (oldest != null) unusable.delete(oldest)
            }
          },
          confirmationKey: async ({ position, commitDigest }) => {
            if (
              tuple != null &&
              (tuple.position !== position || tuple.commitDigest !== commitDigest)
            )
              throw new Error('Pending recovery already bound to another commit')
            const key = confirmationKeyAt({
              at: info.epoch + 1,
              position,
              digest: commitDigest,
              lineage: memoryNextLineage(info.lineage, commit),
            })
            tuple = { position, commitDigest, tag: tagFor(key, requestID) }
            return key
          },
          judgeVerdict: async ({ signer, verdict }) => {
            if (
              tuple == null ||
              !isRecoveryVerdict(verdict) ||
              verdict.groupID !== groupID ||
              verdict.requestID !== requestID ||
              verdict.position !== tuple.position ||
              verdict.commitDigest !== tuple.commitDigest
            )
              return 'advisory'
            if (verdict.verdict === 'confirmed' && trusted != null && !trusted.includes(signer))
              return 'advisory'
            if (verdict.verdict === 'confirmed')
              return verdict.epoch === info.epoch + 1 && verdict.tag === tuple.tag
                ? 'authoritative'
                : 'advisory'
            return info.members.includes(signer) ? 'authoritative' : 'advisory'
          },
          onAccepted: async () => {
            close()
            if (accepted) return
            if (!refused && failRecoveryAdopt) {
              failRecoveryAdopt = false
              throw new Error('the process died in the acceptance window')
            }
            if (!refused && refuseRecoveryAdopt) {
              refuseRecoveryAdopt = false
              refused = true
            }
            if (refused)
              throw HubChainErrors.create('RECOVERY_CANDIDATE_REFUSED', {
                message: 'the host refused this recovery for good',
              })
            ledger = []
            ledgerHead = info.head
            if (info.attested != null && options.creatorDID != null) {
              for (const token of info.attested.ledger) bodies.set(memoryEntryID(token), token)
              ledger = info.attested.ledger.map(memoryEntryID)
              for (const did of occupiedDIDs()) slotRemoveDID(did)
              for (const did of info.members) slotAdd(did)
            }
            if (localDID != null) {
              slotRemoveDID(localDID)
              slotAdd(localDID)
            }
            lineage = info.lineage
            advance(info.epoch + 1, commit)
            binding = candidateBinding
            controllerLog = structuredClone(info.controllerLog)
            hubControllerHistory = info.hubControllerHistory.map((key) => fromB64U(key))
            const digest = toB64U(sha256(commit))
            recoveryReceipts = [
              digest,
              ...recoveryReceipts.filter((held) => held !== digest),
            ].slice(0, 16)
            accepted = true
          },
        }
      } finally {
        if (!transferred && delegate != null) {
          sweepRecoveryKeys()
          const current = ephemeralKeys.get(requestID)
          if (returnsDelegate && current?.requiresDelegate && current.delegate == null)
            current.delegate = delegate
          else delegate.secretKey.fill(0)
        }
      }
    },
    async hubController() {
      const history = structuredClone(hubControllerHistory)
      const key = history.at(-1)
      return key == null ? null : { key, index: history.length - 1, history }
    },
    async hubAnchor() {
      return hubAnchor === null
        ? null
        : {
            genesisKey: new Uint8Array(hubAnchor.genesisKey),
            initialControllerKey:
              hubAnchor.initialControllerKey === null
                ? null
                : new Uint8Array(hubAnchor.initialControllerKey),
          }
    },
    exportRecoverySecret() {
      if (recoverySecret.length < 32) throw new Error('Recovery secret must be at least 32 bytes')
      return recoverySecret.slice()
    },
  }
}
