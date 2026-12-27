import {
  type CryptoOptions,
  decodeMultibase,
  encodeMultibase,
  isVerifiedToken,
  normalizeDID,
  type SigningIdentity,
  signingKeysOf,
  stringifyToken,
  type Token,
  verifyToken,
} from '@kokuin/token'
import {
  assertHubPublicKey,
  decodeSignedHubStatement,
  deriveChainID,
  deriveNodeID,
  encodeSignedHubStatement,
  verifyHubStatement,
} from '@kumiai/hub-chain'
import { sha256 } from '@noble/hashes/sha2.js'
import { concatBytes, equalBytes } from '@sozai/bytes'
import { fromB64U, toB64U } from '@sozai/codec'

import { type GroupAnchor, readGroupAnchorExtension, readHubAnchorKeys } from './anchor.js'
import { nativeContext } from './engine/native-state.js'
import {
  type CanonicalGroupInfo,
  decodeCanonicalGroupInfo,
  generateRecoveryKeyPair,
  isSignedBy,
  openRecovery,
  sealRecovery,
} from './engine/recovery.js'
import { XWING_KEM } from './engine/xwing.js'
import {
  exportGroupInfo,
  type GroupHandle,
  inspectGroupInfo,
  readGroupInfoBinding,
} from './group.js'
import { engineContextFor } from './group-handle.js'
import { assertHeadMatches, computeHead, decodeLedgerHead } from './head.js'
import { signHubDelegation } from './hub-delegation.js'
import { authorityIdentity } from './identity.js'
import { ledgerEntryDigest } from './ledger.js'
import { isRemovedManager } from './removed-manager.js'

const utf8 = new TextEncoder()

export const RECOVERY_DELEGATION_LIFETIME_SECONDS = 600

export type RecoveryDelegation = {
  chainID: Uint8Array
  parent: Uint8Array
  parentKey: Uint8Array
  delegation: Uint8Array
  notAfter: number
}

export const RECOVERY_REQUEST_TYPE = 'kumiai.recovery-request'

export const RECOVERY_GROUPINFO_TYPE = 'kumiai.recovery-groupinfo'

export const SEALED_GROUP_INFO_VERSION = 1

export const SEALED_LEDGER_VERSION = 1

const kem = XWING_KEM

export type FailParams = {
  reason: SealedReplyRejection
  message: string
  options?: ErrorOptions
}

export type SealedReplyKind = {
  hpkeInfo: Uint8Array
  aadDomain: Uint8Array
  version: number
  fail: (params: FailParams) => Error
}

const GROUP_INFO_REPLY: SealedReplyKind = {
  hpkeInfo: utf8.encode('kumiai/mls/recovery/v1'),
  aadDomain: utf8.encode('kumiai/mls/recovery-aad/v1'),
  version: SEALED_GROUP_INFO_VERSION,
  fail: ({ reason, message, options }) => new SealedGroupInfoError({ reason, message, ...options }),
}

const LEDGER_REPLY: SealedReplyKind = {
  hpkeInfo: utf8.encode('kumiai/mls/recovery-ledger/v1'),
  aadDomain: utf8.encode('kumiai/mls/recovery-ledger-aad/v1'),
  version: SEALED_LEDGER_VERSION,
  fail: ({ reason, message, options }) => new SealedLedgerError({ reason, message, ...options }),
}

export type RecoveryRequest = {
  asksEveryone?: true
  type: typeof RECOVERY_REQUEST_TYPE
  groupID: string
  requestID: string
  ephemeralKey: string
  delegateKey?: string
}

export type VerifiedRecoveryRequest = {
  asksEveryone?: true
  requesterDID: string
  groupID: string
  requestID: string
  ephemeralPublicKey: Uint8Array
  delegateKey: Uint8Array | null
}

export type RecoveryRequestRejection =
  'unverified' | 'malformed' | 'group-mismatch' | 'not-a-member'

export type RecoveryRequestErrorParams = {
  reason: RecoveryRequestRejection
  message: string
} & ErrorOptions

export class RecoveryRequestError extends Error {
  #reason: RecoveryRequestRejection

  constructor({ reason, message, ...options }: RecoveryRequestErrorParams) {
    super(message, options)
    this.name = 'RecoveryRequestError'
    this.#reason = reason
  }

  get reason(): RecoveryRequestRejection {
    return this.#reason
  }
}

export type SealedReplyRejection = 'not-for-me' | 'malformed'

export type SealedGroupInfoRejection =
  SealedReplyRejection | 'unauthenticated' | 'group-mismatch' | 'invalid-delegation'

export type SealedLedgerRejection = SealedReplyRejection

export type SealedGroupInfoErrorParams = {
  reason: SealedGroupInfoRejection
  message: string
} & ErrorOptions

export class SealedGroupInfoError extends Error {
  #reason: SealedGroupInfoRejection

  constructor({ reason, message, ...options }: SealedGroupInfoErrorParams) {
    super(message, options)
    this.name = 'SealedGroupInfoError'
    this.#reason = reason
  }

  get reason(): SealedGroupInfoRejection {
    return this.#reason
  }
}

export type SealedLedgerErrorParams = {
  reason: SealedReplyRejection
  message: string
} & ErrorOptions

export class SealedLedgerError extends Error {
  #reason: SealedReplyRejection

  constructor({ reason, message, ...options }: SealedLedgerErrorParams) {
    super(message, options)
    this.name = 'SealedLedgerError'
    this.#reason = reason
  }

  get reason(): SealedReplyRejection {
    return this.#reason
  }
}

function frameField(value: string): Uint8Array {
  const bytes = utf8.encode(value)
  const framed = new Uint8Array(4 + bytes.length)
  new DataView(framed.buffer).setUint32(0, bytes.length, false)
  framed.set(bytes, 4)
  return framed
}

type ResponderAttestation = {
  type: typeof RECOVERY_GROUPINFO_TYPE
  groupID: string
  requestID: string
  groupInfoDigest: string
  ledgerDigest?: string
  delegation?: string
  parentKey?: string
}

type FrameAttestedGroupInfoParams = {
  attestation: string
  groupInfo: Uint8Array
  ledger?: Uint8Array
}

function frameAttestedGroupInfo({
  attestation,
  groupInfo,
  ledger,
}: FrameAttestedGroupInfoParams): Uint8Array {
  const token = utf8.encode(attestation)
  if (ledger != null) {
    const out = new Uint8Array(8 + token.length + groupInfo.length + ledger.length)
    const view = new DataView(out.buffer)
    view.setUint32(0, token.length, false)
    out.set(token, 4)
    view.setUint32(4 + token.length, groupInfo.length, false)
    out.set(groupInfo, 8 + token.length)
    out.set(ledger, 8 + token.length + groupInfo.length)
    return out
  }
  const out = new Uint8Array(4 + token.length + groupInfo.length)
  new DataView(out.buffer).setUint32(0, token.length, false)
  out.set(token, 4)
  out.set(groupInfo, 4 + token.length)
  return out
}

type AttestedGroupInfo = {
  attestation: string
  groupInfo: Uint8Array
  ledger?: Uint8Array
}

function repliesWithLedger(anchor: GroupAnchor): boolean {
  return anchor.controller != null || anchor.creatorManaged === true
}

function unframeAttestedGroupInfo(bytes: Uint8Array, withLedger: boolean): AttestedGroupInfo {
  if (bytes.length < 4) throw new Error('attested GroupInfo frame is truncated')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const length = view.getUint32(0, false)
  if (4 + length > bytes.length) throw new Error('attested GroupInfo frame is truncated')
  const attestation = new TextDecoder().decode(bytes.subarray(4, 4 + length))
  if (!withLedger) return { attestation, groupInfo: bytes.slice(4 + length) }
  if (8 + length > bytes.length) throw new Error('attested GroupInfo frame is truncated')
  const groupInfoLength = view.getUint32(4 + length, false)
  const end = 8 + length + groupInfoLength
  if (end > bytes.length) throw new Error('attested GroupInfo frame is truncated')
  return { attestation, groupInfo: bytes.slice(8 + length, end), ledger: bytes.slice(end) }
}

type RecoveryAADParams = {
  kind: SealedReplyKind
  groupID: string
  requesterDID: string
  requestID: string
}

function recoveryAAD({ kind, groupID, requesterDID, requestID }: RecoveryAADParams): Uint8Array {
  return concatBytes([
    kind.aadDomain,
    frameField(groupID),
    frameField(normalizeDID(requesterDID)),
    frameField(requestID),
  ])
}

function decodeKeyText(text: string): Uint8Array {
  try {
    return decodeMultibase(text)
  } catch {
    // biome-ignore lint/style/useErrorCause: the decoder's error quotes the key text.
    throw new Error('Key is not multibase text')
  }
}

export type VerifyRecoveryRequestParams = {
  token: string
} & CryptoOptions

export async function verifyRecoveryRequest({
  token,
  ...options
}: VerifyRecoveryRequestParams): Promise<VerifiedRecoveryRequest> {
  let verified: Token
  try {
    verified = await verifyToken({
      keyPurpose: 'authority',
      ...options,
      token: token,
    })
  } catch (cause) {
    // biome-ignore lint/style/useErrorCause: cause IS passed; the rule only reads argument 1, and these take (reason, message, options).
    throw new RecoveryRequestError({
      reason: 'unverified',
      message: 'recovery request signature did not verify',
      cause,
    })
  }
  if (!isVerifiedToken(verified)) {
    throw new RecoveryRequestError({
      reason: 'unverified',
      message: 'recovery request is not signed',
    })
  }

  const {
    iss,
    type,
    groupID,
    requestID,
    ephemeralKey,
    delegateKey: requestedKey,
  } = verified.payload
  if (
    (verified.payload.asksEveryone !== undefined && verified.payload.asksEveryone !== true) ||
    type !== RECOVERY_REQUEST_TYPE ||
    typeof groupID !== 'string' ||
    typeof requestID !== 'string' ||
    typeof ephemeralKey !== 'string'
  ) {
    throw new RecoveryRequestError({
      reason: 'malformed',
      message: 'recovery request payload is malformed',
    })
  }

  let ephemeralPublicKey: Uint8Array
  try {
    ephemeralPublicKey = decodeKeyText(ephemeralKey)
  } catch (cause) {
    // biome-ignore lint/style/useErrorCause: cause IS passed; the rule only reads argument 1, and these take (reason, message, options).
    throw new RecoveryRequestError({
      reason: 'malformed',
      message: 'recovery request ephemeral key is not multibase',
      cause,
    })
  }
  if (ephemeralPublicKey.length !== kem.publicKeyLength) {
    throw new RecoveryRequestError({
      reason: 'malformed',
      message: `recovery request ephemeral key must be ${kem.publicKeyLength} bytes`,
    })
  }

  let delegateKey: Uint8Array | null = null
  try {
    if (requestedKey !== undefined) {
      if (typeof requestedKey !== 'string') throw new Error('Delegate key is not text')
      delegateKey = decodeKeyText(requestedKey)
      assertHubPublicKey(delegateKey)
    }
  } catch (cause) {
    const error = new RecoveryRequestError({
      reason: 'malformed',
      message: 'recovery delegate key is not an Ed25519 public key',
      cause,
    })
    throw error
  }
  return {
    requesterDID: normalizeDID(iss),
    groupID,
    requestID,
    ephemeralPublicKey,
    delegateKey,
    ...(verified.payload.asksEveryone === true ? { asksEveryone: true as const } : {}),
  }
}

export type CreateRecoveryRequestParams = {
  asksEveryone?: true
  group: GroupHandle
  identity: SigningIdentity
  requestID: string
  delegateKey?: Uint8Array
}

export type CreateRecoveryRequestResult = {
  request: string
  ephemeralPublicKey: Uint8Array
  ephemeralPrivateKey: Uint8Array
}

export async function createRecoveryRequest(
  params: CreateRecoveryRequestParams,
): Promise<CreateRecoveryRequestResult> {
  const { group, identity, requestID } = params
  if (normalizeDID(identity.id) !== normalizeDID(group.credential.id)) {
    throw new Error(
      `createRecoveryRequest: identity.id (${identity.id}) must match the handle credential (${group.credential.id})`,
    )
  }

  const { ephemeralPublicKey, ephemeralPrivateKey } = await generateRecoveryKeyPair(
    engineContextFor(group),
  )

  const signed = await authorityIdentity(identity).signAuthorityToken<RecoveryRequest>({
    payload: {
      type: RECOVERY_REQUEST_TYPE,
      ...(params.asksEveryone === true ? { asksEveryone: true as const } : {}),
      groupID: group.groupID,
      requestID,
      ephemeralKey: encodeMultibase(ephemeralPublicKey),
      ...(params.delegateKey === undefined
        ? {}
        : { delegateKey: encodeMultibase(params.delegateKey) }),
    },
    embedLongForm: true,
  })

  return { request: stringifyToken(signed), ephemeralPublicKey, ephemeralPrivateKey }
}

export type SealToRequestParams = {
  kind: SealedReplyKind
  group: GroupHandle
  request: string
  plaintext: Uint8Array
  requireMember?: boolean
}

type AssertRecoveryRequesterParams = {
  group: GroupHandle
  verified: VerifiedRecoveryRequest
  requireMember?: boolean
}

async function assertRecoveryRequester({
  group,
  verified,
  requireMember = true,
}: AssertRecoveryRequesterParams): Promise<void> {
  if (verified.groupID !== group.groupID) {
    throw new RecoveryRequestError({
      reason: 'group-mismatch',
      message: `recovery request names group ${verified.groupID}, not ${group.groupID}`,
    })
  }
  if (
    (group.anchor.controller != null &&
      (await isRemovedManager({
        registry: group.registry,
        controller: group.anchor.controller,
        did: verified.requesterDID,
        crypto: group.crypto,
      }))) ||
    (requireMember && group.findMemberLeafIndex(verified.requesterDID) === undefined)
  ) {
    throw new RecoveryRequestError({
      reason: 'not-a-member',
      message: `recovery requester ${verified.requesterDID} has no leaf in the current ratchet tree`,
    })
  }
}

export async function sealToRequest(params: SealToRequestParams): Promise<Uint8Array> {
  const { kind, group, request, plaintext, requireMember = true } = params
  const verified = await verifyRecoveryRequest({ token: request, crypto: group.crypto })

  await assertRecoveryRequester({ group, verified, requireMember })

  const aad = recoveryAAD({
    kind,
    groupID: group.groupID,
    requesterDID: verified.requesterDID,
    requestID: verified.requestID,
  })
  const { ct, enc } = await sealRecovery({
    context: engineContextFor(group),
    publicKey: verified.ephemeralPublicKey,
    plaintext,
    info: kind.hpkeInfo,
    aad,
  })

  const sealed = new Uint8Array(1 + enc.length + ct.length)
  sealed[0] = kind.version
  sealed.set(enc, 1)
  sealed.set(ct, 1 + enc.length)
  return sealed
}

export async function openSealedReply(params: OpenSealedReplyParams): Promise<Uint8Array> {
  const { kind, group, sealed, requestID, ephemeralPrivateKey } = params
  if (sealed.length < 1 + kem.encLength + 16 || sealed[0] !== kind.version) {
    throw kind.fail({
      reason: 'malformed',
      message: 'sealed reply frame is truncated or carries an unknown version',
    })
  }
  const enc = sealed.slice(1, 1 + kem.encLength)
  const ct = sealed.slice(1 + kem.encLength)

  const aad = recoveryAAD({
    kind,
    groupID: group.groupID,
    requesterDID: group.credential.id,
    requestID,
  })

  if (ephemeralPrivateKey.length !== kem.privateKeyLength) {
    throw new Error(
      `openSealedReply: retained ephemeral private key must be ${kem.privateKeyLength} bytes, not ${ephemeralPrivateKey.length} — a corrupt or truncated own key, not a reply for another member`,
    )
  }
  return openRecovery({
    context: engineContextFor(group),
    privateBytes: ephemeralPrivateKey,
    enc,
    ct,
    info: kind.hpkeInfo,
    aad,
    fail: (cause) =>
      kind.fail({
        reason: 'not-for-me',
        message: 'sealed reply does not open for this member and request',
        options: { cause },
      }),
  })
}

export type SealGroupInfoParams = {
  group: GroupHandle
  identity: SigningIdentity
  request: string
  now?: () => number
}

export async function sealGroupInfo(params: SealGroupInfoParams): Promise<Uint8Array> {
  const { group, identity, request } = params
  if (normalizeDID(identity.id) !== normalizeDID(group.credential.id)) {
    throw new Error(
      `sealGroupInfo: identity.id (${identity.id}) must match the responding handle credential (${group.credential.id})`,
    )
  }

  const verified = await verifyRecoveryRequest({ token: request, crypto: group.crypto })
  await assertRecoveryRequester({ group, verified })
  const { groupInfo } = await exportGroupInfo({ group })
  const anchor = readHubAnchorKeys(group.anchor)
  let delegationFields: { delegation: string; parentKey: string } | undefined
  if (verified.delegateKey != null && anchor != null) {
    const delegated = await signHubDelegation({
      handle: group,
      chainID: deriveChainID(anchor.genesisKey),
      delegateKey: verified.delegateKey,
      requesterDID: verified.requesterDID,
      notAfter:
        Math.floor((params.now ?? Date.now)() / 1000) + RECOVERY_DELEGATION_LIFETIME_SECONDS,
      nonce: nativeContext(engineContextFor(group)).cipherSuite.rng.randomBytes(32),
    })
    if (BigInt(delegated.epoch) !== inspectGroupInfo(groupInfo).epoch)
      throw new Error('Recovery delegation epoch differs from exported GroupInfo epoch')
    delegationFields = {
      delegation: toB64U(encodeSignedHubStatement(delegated.signed)),
      parentKey: encodeMultibase(delegated.parentKey),
    }
  }
  const ledger = repliesWithLedger(group.anchor)
    ? encodeLedgerTokens(await group.getLedger())
    : undefined

  const signed = await authorityIdentity(identity).signAuthorityToken<ResponderAttestation>({
    payload: {
      type: RECOVERY_GROUPINFO_TYPE,
      groupID: verified.groupID,
      requestID: verified.requestID,
      groupInfoDigest: encodeMultibase(sha256(groupInfo)),
      ...delegationFields,
      ...(ledger == null ? {} : { ledgerDigest: encodeMultibase(sha256(ledger)) }),
    },
    embedLongForm: true,
  })

  const plaintext = frameAttestedGroupInfo({
    attestation: stringifyToken(signed),
    groupInfo,
    ledger,
  })
  return await sealToRequest({ kind: GROUP_INFO_REPLY, group, request, plaintext })
}

export type OpenSealedGroupInfoParams = {
  delegateKey?: Uint8Array
  group: GroupHandle
  sealed: Uint8Array
  requestID: string
  ephemeralPrivateKey: Uint8Array
}

export type OpenSealedReplyParams = OpenSealedGroupInfoParams & { kind: SealedReplyKind }

type AssertResponderIsMemberParams = {
  attestation: string
  group: GroupHandle
  requestID: string
  groupInfo: Uint8Array
  signature: Uint8Array
  ledger?: Uint8Array
}

async function assertResponderIsMember(
  params: AssertResponderIsMemberParams,
): Promise<{ signer: string; payload: DelegationClaims }> {
  const { attestation, group, requestID, groupInfo, signature, ledger } = params
  let verified: Token
  try {
    verified = await verifyToken({
      keyPurpose: 'authority',
      crypto: group.crypto,
      token: attestation,
    })
  } catch (cause) {
    // biome-ignore lint/style/useErrorCause: cause IS passed; the rule only reads argument 1, and these take (reason, message, options).
    throw new SealedGroupInfoError({
      reason: 'unauthenticated',
      message: 'responder attestation signature did not verify',
      cause,
    })
  }
  if (!isVerifiedToken(verified)) {
    throw new SealedGroupInfoError({
      reason: 'unauthenticated',
      message: 'responder attestation is not signed',
    })
  }

  const {
    iss,
    type,
    groupID,
    requestID: attestedRequestID,
    groupInfoDigest,
    ledgerDigest,
    delegation,
    parentKey,
  } = verified.payload
  if (
    type !== RECOVERY_GROUPINFO_TYPE ||
    groupID !== group.groupID ||
    attestedRequestID !== requestID ||
    typeof groupInfoDigest !== 'string' ||
    groupInfoDigest !== encodeMultibase(sha256(groupInfo)) ||
    (ledger != null && ledgerDigest !== encodeMultibase(sha256(ledger)))
  ) {
    throw new SealedGroupInfoError({
      reason: 'unauthenticated',
      message: 'responder attestation does not bind this group, request, and GroupInfo',
    })
  }
  const authenticationKey = signingKeysOf({ did: iss, relationship: 'authentication' })?.[0]
  if (authenticationKey == null) {
    throw new SealedGroupInfoError({
      reason: 'unauthenticated',
      message: 'responder attestation signer has no authentication key',
    })
  }
  if (
    !(await isSignedBy({
      groupInfo,
      signature,
      publicKey: authenticationKey.publicKey,
      context: engineContextFor(group),
    }))
  ) {
    throw new SealedGroupInfoError({
      reason: 'unauthenticated',
      message: 'responder attestation signer did not sign the GroupInfo',
    })
  }
  if (
    group.anchor.controller == null &&
    group.findMemberLeafIndex(normalizeDID(iss)) === undefined
  ) {
    throw new SealedGroupInfoError({
      reason: 'unauthenticated',
      message: "responder holds no leaf in the requester's last-known ratchet tree",
    })
  }
  return { signer: normalizeDID(iss), payload: { delegation, parentKey } }
}

function assertGroupInfoBoundToGroup(groupInfo: Uint8Array, group: GroupHandle): void {
  const binding = readGroupInfoBinding(groupInfo)
  if (binding.groupID !== group.groupID) {
    throw new SealedGroupInfoError({
      reason: 'group-mismatch',
      message: `sealed GroupInfo names group ${binding.groupID}, not ${group.groupID}`,
    })
  }
  const ownAnchor = readGroupAnchorExtension(group)
  const ownData = ownAnchor?.data instanceof Uint8Array ? ownAnchor.data : null
  if (
    ownData == null ||
    binding.anchorExtensionData == null ||
    !equalBytes(ownData, binding.anchorExtensionData)
  ) {
    throw new SealedGroupInfoError({
      reason: 'group-mismatch',
      message: 'sealed GroupInfo carries a different genesis anchor than the group being healed',
    })
  }
}

type DelegationClaims = { delegation?: unknown; parentKey?: unknown }

type OpenDelegationParams = {
  payload: DelegationClaims
  group: GroupHandle
  delegateKey?: Uint8Array
}

function openDelegation({
  payload,
  group,
  delegateKey,
}: OpenDelegationParams): RecoveryDelegation | null {
  try {
    const hasDelegation = payload.delegation !== undefined
    const hasParentKey = payload.parentKey !== undefined
    if (hasDelegation !== hasParentKey) throw new Error('Incomplete delegation fields')
    if (delegateKey === undefined) {
      if (hasDelegation || hasParentKey) throw new Error('Unrequested delegation')
      return null
    }
    if (!hasDelegation || !hasParentKey) throw new Error('Missing requested delegation')
    if (typeof payload.delegation !== 'string' || typeof payload.parentKey !== 'string')
      throw new Error('Malformed delegation fields')
    const anchor = readHubAnchorKeys(group.anchor)
    if (anchor == null) throw new Error('Delegation requires a hub anchor')
    const chainID = deriveChainID(anchor.genesisKey)
    const parentKey = decodeKeyText(payload.parentKey)
    const parent = deriveNodeID({ chainID, publicKey: parentKey })
    const delegation = fromB64U(payload.delegation)
    const statement = verifyHubStatement({
      signed: decodeSignedHubStatement(delegation),
      publicKey: parentKey,
      kind: 'delegation',
    })
    if (!equalBytes(statement.parent, parent)) throw new Error('Delegation names another parent')
    if (!equalBytes(statement.chainID, chainID)) throw new Error('Delegation names another chain')
    if (statement.requesterDID !== normalizeDID(group.credential.id))
      throw new Error('Delegation names another requester')
    if (!equalBytes(statement.delegateKey, delegateKey))
      throw new Error('Delegation carries another key')
    return { chainID, parent, parentKey, delegation, notAfter: statement.notAfter }
  } catch (cause) {
    const error = new SealedGroupInfoError({
      reason: 'invalid-delegation',
      message: 'Invalid recovery delegation',
      cause,
    })
    throw error
  }
}

export async function openSealedGroupInfo(params: OpenSealedGroupInfoParams): Promise<Uint8Array> {
  return (await openRecoveryGroupInfo(params)).groupInfo
}

export type RecoveryGroupInfo = {
  groupInfo: Uint8Array
  ledger: Array<string>
  signer: string
  delegated: RecoveryDelegation | null
}

/** @internal */
export async function openRecoveryGroupInfo(
  params: OpenSealedGroupInfoParams,
): Promise<RecoveryGroupInfo> {
  const { group, sealed, requestID, ephemeralPrivateKey } = params
  const plaintext = await openSealedReply({
    kind: GROUP_INFO_REPLY,
    group,
    sealed,
    requestID,
    ephemeralPrivateKey,
  })

  let attestation: string
  let groupInfo: Uint8Array
  let ledger: Uint8Array | undefined
  try {
    ;({ attestation, groupInfo, ledger } = unframeAttestedGroupInfo(
      plaintext,
      repliesWithLedger(group.anchor),
    ))
  } catch (cause) {
    // biome-ignore lint/style/useErrorCause: cause IS passed; the rule only reads argument 1, and these take (reason, message, options).
    throw new SealedGroupInfoError({
      reason: 'malformed',
      message: 'sealed plaintext is not a framed, attested GroupInfo',
      cause,
    })
  }

  let decoded: CanonicalGroupInfo
  try {
    decoded = decodeCanonicalGroupInfo(groupInfo)
  } catch (cause) {
    // biome-ignore lint/style/useErrorCause: cause IS passed; the rule only reads argument 1, and these take (reason, message, options).
    throw new SealedGroupInfoError({
      reason: 'malformed',
      message: 'sealed plaintext is not a canonical framed MLSMessage(GroupInfo)',
      cause,
    })
  }

  const { signer, payload } = await assertResponderIsMember({
    attestation,
    group,
    requestID,
    groupInfo,
    signature: decoded.signature,
    ledger,
  })
  const delegated = openDelegation({ payload, group, delegateKey: params.delegateKey })
  assertGroupInfoBoundToGroup(groupInfo, group)
  if (ledger == null) return { groupInfo, ledger: [], signer, delegated }

  let tokens: Array<string>
  try {
    tokens = decodeLedgerTokens(ledger)
    const head = decoded.ledgerHeadData == null ? null : decodeLedgerHead(decoded.ledgerHeadData)
    if (head == null)
      throw new SealedGroupInfoError({
        reason: 'malformed',
        message: 'GroupInfo has no ledger head',
      })
    assertHeadMatches({
      expected: head.head,
      actual: computeHead({ groupID: group.groupID, entryIDs: tokens.map(ledgerEntryDigest) }),
    })
  } catch (cause) {
    // biome-ignore lint/style/useErrorCause: cause is passed in the third argument.
    throw new SealedGroupInfoError({
      reason: 'malformed',
      message: 'recovery ledger does not reproduce the GroupInfo head',
      cause,
    })
  }
  return { groupInfo, ledger: tokens, signer, delegated }
}

function encodeLedgerTokens(tokens: Array<string>): Uint8Array {
  const encoded = tokens.map((token) => utf8.encode(token))
  const size = encoded.reduce((total, bytes) => total + 4 + bytes.length, 4)
  const out = new Uint8Array(size)
  const view = new DataView(out.buffer)
  view.setUint32(0, encoded.length, false)
  let offset = 4
  for (const bytes of encoded) {
    view.setUint32(offset, bytes.length, false)
    out.set(bytes, offset + 4)
    offset += 4 + bytes.length
  }
  return out
}

function decodeLedgerTokens(bytes: Uint8Array): Array<string> {
  if (bytes.length < 4) throw new Error('sealed ledger is too short')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const count = view.getUint32(0, false)
  const tokens: Array<string> = []
  let offset = 4
  for (let i = 0; i < count; i++) {
    if (offset + 4 > bytes.length) throw new Error('sealed ledger is truncated')
    const length = view.getUint32(offset, false)
    const start = offset + 4
    if (start + length > bytes.length) throw new Error('sealed ledger is truncated')
    tokens.push(new TextDecoder().decode(bytes.subarray(start, start + length)))
    offset = start + length
  }
  if (offset !== bytes.length) {
    throw new Error('sealed ledger has trailing bytes after the last token')
  }
  return tokens
}

export type SealLedgerParams = {
  group: GroupHandle
  request: string
}

export async function sealLedger(params: SealLedgerParams): Promise<Uint8Array> {
  const { group, request } = params
  const entries = await group.getLedger()
  return await sealToRequest({
    kind: LEDGER_REPLY,
    group,
    request,
    plaintext: encodeLedgerTokens(entries),
  })
}

export type OpenSealedLedgerParams = {
  group: GroupHandle
  sealed: Uint8Array
  requestID: string
  ephemeralPrivateKey: Uint8Array
}

export async function openSealedLedger(params: OpenSealedLedgerParams): Promise<Array<string>> {
  const { group, sealed, requestID, ephemeralPrivateKey } = params
  const plaintext = await openSealedReply({
    kind: LEDGER_REPLY,
    group,
    sealed,
    requestID,
    ephemeralPrivateKey,
  })
  try {
    return decodeLedgerTokens(plaintext)
  } catch (cause) {
    // biome-ignore lint/style/useErrorCause: cause IS passed; the rule only reads argument 1, and these take (reason, message, options).
    throw new SealedLedgerError({
      reason: 'malformed',
      message: 'sealed plaintext is not a framed ledger',
      cause,
    })
  }
}
