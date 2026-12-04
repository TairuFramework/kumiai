import {
  type CryptoOptions,
  decodeMultibase,
  encodeMultibase,
  isVerifiedToken,
  normalizeDID,
  type SignedPayload,
  type SigningIdentity,
  stringifyToken,
  verifyToken,
} from '@kokuin/token'
import { sha256 } from '@noble/hashes/sha2.js'
import { concatBytes, equalBytes } from '@sozai/bytes'
import {
  decode,
  encode,
  type GroupInfo,
  mlsMessageDecoder,
  mlsMessageEncoder,
  wireformats,
} from 'ts-mls'

import { LEDGER_HEAD_EXTENSION_TYPE, readGroupAnchorExtension } from './anchor.js'
import { exportGroupInfo, type GroupHandle, readGroupInfoBinding } from './group.js'
import { assertHeadMatches, computeHead, decodeLedgerHead } from './head.js'
import { ledgerEntryDigest } from './ledger.js'
import { varLen } from './sender-data.js'

const utf8 = new TextEncoder()

export const RECOVERY_REQUEST_TYPE = 'kumiai.recovery-request'

export const RECOVERY_GROUPINFO_TYPE = 'kumiai.recovery-groupinfo'

export const SEALED_GROUP_INFO_VERSION = 1

export const SEALED_LEDGER_VERSION = 1

const KEM_OUTPUT_LENGTH = 32

const KEM_PRIVATE_KEY_LENGTH = 32

const MIN_SEALED_LENGTH = 1 + KEM_OUTPUT_LENGTH + 16

export type SealedReplyKind = {
  hpkeInfo: Uint8Array
  aadDomain: Uint8Array
  version: number
  fail: (reason: SealedReplyRejection, message: string, options?: ErrorOptions) => Error
}

const GROUP_INFO_REPLY: SealedReplyKind = {
  hpkeInfo: utf8.encode('kumiai/mls/recovery/v1'),
  aadDomain: utf8.encode('kumiai/mls/recovery-aad/v1'),
  version: SEALED_GROUP_INFO_VERSION,
  fail: (reason, message, options) => new SealedGroupInfoError({ reason, message, ...options }),
}

const LEDGER_REPLY: SealedReplyKind = {
  hpkeInfo: utf8.encode('kumiai/mls/recovery-ledger/v1'),
  aadDomain: utf8.encode('kumiai/mls/recovery-ledger-aad/v1'),
  version: SEALED_LEDGER_VERSION,
  fail: (reason, message, options) => new SealedLedgerError({ reason, message, ...options }),
}

export type RecoveryRequest = {
  type: typeof RECOVERY_REQUEST_TYPE
  groupID: string
  requestID: string
  ephemeralKey: string
}

export type VerifiedRecoveryRequest = {
  requesterDID: string
  groupID: string
  requestID: string
  ephemeralPublicKey: Uint8Array
}

export type RecoveryRequestRejection =
  | 'unverified'
  | 'malformed'
  | 'group-mismatch'
  | 'not-a-member'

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

export type SealedGroupInfoRejection = SealedReplyRejection | 'unauthenticated' | 'group-mismatch'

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
}

function frameAttestedGroupInfo(
  attestation: string,
  groupInfo: Uint8Array,
  ledger?: Uint8Array,
): Uint8Array {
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

function unframeAttestedGroupInfo(bytes: Uint8Array, lifecycle: boolean): AttestedGroupInfo {
  if (bytes.length < 4) throw new Error('attested GroupInfo frame is truncated')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const length = view.getUint32(0, false)
  if (4 + length > bytes.length) throw new Error('attested GroupInfo frame is truncated')
  const attestation = new TextDecoder().decode(bytes.subarray(4, 4 + length))
  if (!lifecycle) return { attestation, groupInfo: bytes.slice(4 + length) }
  if (8 + length > bytes.length) throw new Error('attested GroupInfo frame is truncated')
  const groupInfoLength = view.getUint32(4 + length, false)
  const end = 8 + length + groupInfoLength
  if (end > bytes.length) throw new Error('attested GroupInfo frame is truncated')
  return { attestation, groupInfo: bytes.slice(8 + length, end), ledger: bytes.slice(end) }
}

function recoveryAAD(
  kind: SealedReplyKind,
  groupID: string,
  requesterDID: string,
  requestID: string,
): Uint8Array {
  return concatBytes([
    kind.aadDomain,
    frameField(groupID),
    frameField(normalizeDID(requesterDID)),
    frameField(requestID),
  ])
}

export type VerifyRecoveryRequestParams = {
  token: string
} & CryptoOptions

export async function verifyRecoveryRequest({
  token,
  ...options
}: VerifyRecoveryRequestParams): Promise<VerifiedRecoveryRequest> {
  let verified: Awaited<ReturnType<typeof verifyToken<RecoveryRequest>>>
  try {
    verified = await verifyToken<RecoveryRequest>({ ...options, token: token })
  } catch (cause) {
    // biome-ignore lint/style/useErrorCause: cause IS passed; the rule only reads argument 1, and these take (reason, message, options).
    throw new RecoveryRequestError({
      reason: 'unverified',
      message: 'recovery request signature did not verify',
      cause,
    })
  }
  if (!isVerifiedToken<SignedPayload & RecoveryRequest>(verified)) {
    throw new RecoveryRequestError({
      reason: 'unverified',
      message: 'recovery request is not signed',
    })
  }

  const { iss, type, groupID, requestID, ephemeralKey } = verified.payload
  if (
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
    ephemeralPublicKey = decodeMultibase(ephemeralKey)
  } catch (cause) {
    // biome-ignore lint/style/useErrorCause: cause IS passed; the rule only reads argument 1, and these take (reason, message, options).
    throw new RecoveryRequestError({
      reason: 'malformed',
      message: 'recovery request ephemeral key is not multibase',
      cause,
    })
  }
  if (ephemeralPublicKey.length !== KEM_OUTPUT_LENGTH) {
    throw new RecoveryRequestError({
      reason: 'malformed',
      message: `recovery request ephemeral key must be ${KEM_OUTPUT_LENGTH} bytes`,
    })
  }

  return { requesterDID: normalizeDID(iss), groupID, requestID, ephemeralPublicKey }
}

export type CreateRecoveryRequestParams = {
  group: GroupHandle
  identity: SigningIdentity
  requestID: string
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

  const { hpke } = group.context.cipherSuite
  const keyPair = await hpke.generateKeyPair()
  const ephemeralPublicKey = await hpke.exportPublicKey(keyPair.publicKey)
  const ephemeralPrivateKey = await hpke.exportPrivateKey(keyPair.privateKey)

  const signed = await identity.signToken<RecoveryRequest>({
    payload: {
      type: RECOVERY_REQUEST_TYPE,
      groupID: group.groupID,
      requestID,
      ephemeralKey: encodeMultibase(ephemeralPublicKey),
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

export async function sealToRequest(params: SealToRequestParams): Promise<Uint8Array> {
  const { kind, group, request, plaintext, requireMember = true } = params
  const verified = await verifyRecoveryRequest({ token: request, crypto: group.crypto })

  if (verified.groupID !== group.groupID) {
    throw new RecoveryRequestError({
      reason: 'group-mismatch',
      message: `recovery request names group ${verified.groupID}, not ${group.groupID}`,
    })
  }
  if (requireMember && group.findMemberLeafIndex(verified.requesterDID) === undefined) {
    throw new RecoveryRequestError({
      reason: 'not-a-member',
      message: `recovery requester ${verified.requesterDID} has no leaf in the current ratchet tree`,
    })
  }

  const { hpke } = group.context.cipherSuite
  const aad = recoveryAAD(kind, group.groupID, verified.requesterDID, verified.requestID)
  const { ct, enc } = await hpke.seal(
    await hpke.importPublicKey(verified.ephemeralPublicKey),
    plaintext,
    kind.hpkeInfo,
    aad,
  )

  const sealed = new Uint8Array(1 + enc.length + ct.length)
  sealed[0] = kind.version
  sealed.set(enc, 1)
  sealed.set(ct, 1 + enc.length)
  return sealed
}

export async function openSealedReply(params: OpenSealedReplyParams): Promise<Uint8Array> {
  const { kind, group, sealed, requestID, ephemeralPrivateKey } = params
  if (sealed.length < MIN_SEALED_LENGTH || sealed[0] !== kind.version) {
    throw kind.fail('malformed', 'sealed reply frame is truncated or carries an unknown version')
  }
  const enc = sealed.slice(1, 1 + KEM_OUTPUT_LENGTH)
  const ct = sealed.slice(1 + KEM_OUTPUT_LENGTH)

  const { hpke } = group.context.cipherSuite
  const aad = recoveryAAD(kind, group.groupID, group.credential.id, requestID)

  if (ephemeralPrivateKey.length !== KEM_PRIVATE_KEY_LENGTH) {
    throw new Error(
      `openSealedReply: retained ephemeral private key must be ${KEM_PRIVATE_KEY_LENGTH} bytes, not ${ephemeralPrivateKey.length} — a corrupt or truncated own key, not a reply for another member`,
    )
  }
  const privateKey = await hpke.importPrivateKey(ephemeralPrivateKey)

  try {
    return await hpke.open(privateKey, enc, ct, kind.hpkeInfo, aad)
  } catch (cause) {
    throw kind.fail('not-for-me', 'sealed reply does not open for this member and request', {
      cause,
    })
  }
}

export type SealGroupInfoParams = {
  group: GroupHandle
  identity: SigningIdentity
  request: string
}

export async function sealGroupInfo(params: SealGroupInfoParams): Promise<Uint8Array> {
  const { group, identity, request } = params
  if (normalizeDID(identity.id) !== normalizeDID(group.credential.id)) {
    throw new Error(
      `sealGroupInfo: identity.id (${identity.id}) must match the responding handle credential (${group.credential.id})`,
    )
  }

  const verified = await verifyRecoveryRequest({ token: request, crypto: group.crypto })
  const { groupInfo } = await exportGroupInfo({ group })
  const ledger =
    group.anchor.controller == null ? undefined : encodeLedgerTokens(await group.getLedger())

  const signed = await identity.signToken<ResponderAttestation>({
    payload: {
      type: RECOVERY_GROUPINFO_TYPE,
      groupID: verified.groupID,
      requestID: verified.requestID,
      groupInfoDigest: encodeMultibase(sha256(groupInfo)),
      ...(ledger == null ? {} : { ledgerDigest: encodeMultibase(sha256(ledger)) }),
    },
    embedLongForm: true,
  })

  const plaintext = frameAttestedGroupInfo(stringifyToken(signed), groupInfo, ledger)
  return await sealToRequest({ kind: GROUP_INFO_REPLY, group, request, plaintext })
}

export type OpenSealedGroupInfoParams = {
  group: GroupHandle
  sealed: Uint8Array
  requestID: string
  ephemeralPrivateKey: Uint8Array
}

export type OpenSealedReplyParams = OpenSealedGroupInfoParams & { kind: SealedReplyKind }

const GROUP_INFO_TBS_LABEL = utf8.encode('MLS 1.0 GroupInfoTBS')

function decodeCanonicalGroupInfo(bytes: Uint8Array): GroupInfo {
  const message = decode(mlsMessageDecoder, bytes)
  if (message?.wireformat !== wireformats.mls_group_info) throw new Error('Invalid GroupInfo')
  if (!equalBytes(encode(mlsMessageEncoder, message), bytes))
    throw new Error('GroupInfo is not canonically encoded')
  return message.groupInfo
}

async function isSignedBy(
  groupInfo: Uint8Array,
  signature: Uint8Array,
  publicKey: Uint8Array,
  group: GroupHandle,
): Promise<boolean> {
  const tail = varLen(signature)
  if (groupInfo.length < 4 + tail.length) return false
  const tbsEnd = groupInfo.length - tail.length
  if (!equalBytes(groupInfo.subarray(tbsEnd), tail)) return false
  const content = concatBytes([varLen(GROUP_INFO_TBS_LABEL), varLen(groupInfo.subarray(4, tbsEnd))])
  try {
    return await group.context.cipherSuite.signature.verify(publicKey, content, signature)
  } catch {
    return false
  }
}

type AssertResponderIsMemberParams = {
  attestation: string
  group: GroupHandle
  requestID: string
  groupInfo: Uint8Array
  signature: Uint8Array
  ledger?: Uint8Array
}

async function assertResponderIsMember(params: AssertResponderIsMemberParams): Promise<string> {
  const { attestation, group, requestID, groupInfo, signature, ledger } = params
  let verified: Awaited<ReturnType<typeof verifyToken<ResponderAttestation>>>
  try {
    verified = await verifyToken<ResponderAttestation>({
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
  if (!isVerifiedToken<SignedPayload & ResponderAttestation>(verified)) {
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
  if (!(await isSignedBy(groupInfo, signature, verified.verifiedPublicKey, group))) {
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
  return normalizeDID(iss)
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
  const ownData = ownAnchor?.extensionData instanceof Uint8Array ? ownAnchor.extensionData : null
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

export async function openSealedGroupInfo(params: OpenSealedGroupInfoParams): Promise<Uint8Array> {
  return (await openRecoveryGroupInfo(params)).groupInfo
}

export type RecoveryGroupInfo = {
  groupInfo: Uint8Array
  ledger: Array<string>
  signer: string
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
      group.anchor.controller != null,
    ))
  } catch (cause) {
    // biome-ignore lint/style/useErrorCause: cause IS passed; the rule only reads argument 1, and these take (reason, message, options).
    throw new SealedGroupInfoError({
      reason: 'malformed',
      message: 'sealed plaintext is not a framed, attested GroupInfo',
      cause,
    })
  }

  let decoded: GroupInfo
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

  const signer = await assertResponderIsMember({
    attestation,
    group,
    requestID,
    groupInfo,
    signature: decoded.signature,
    ledger,
  })
  assertGroupInfoBoundToGroup(groupInfo, group)
  if (ledger == null) return { groupInfo, ledger: [], signer }

  let tokens: Array<string>
  try {
    tokens = decodeLedgerTokens(ledger)
    const extension = decoded.groupContext.extensions.find(
      (held) => held.extensionType === LEDGER_HEAD_EXTENSION_TYPE,
    )
    const head =
      extension?.extensionData instanceof Uint8Array
        ? decodeLedgerHead(extension.extensionData)
        : null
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
  return { groupInfo, ledger: tokens, signer }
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
