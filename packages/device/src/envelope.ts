import { type CryptoProvider, nobleCrypto } from '@kokuin/crypto'
import { type MultiKeyIdentity, normalizeDID, stringifyToken, verifyToken } from '@kokuin/token'
import {
  type Invite,
  type KeyPackageBundle,
  type KeyPackageBytes,
  keyPackageBytes,
  privateKeyPackageBytes,
} from '@kumiai/mls'
import { fromB64U, toB64U } from '@sozai/codec'

export type InviteBody = {
  groupID: string
  anchored: boolean
  hubURL: string
  hubServerDID: string
  hubStoreID: string
  inviter: string
  invite: Invite
  welcome: Uint8Array
  appData?: Uint8Array
}
export type VerifiedInvite = { body: InviteBody; requestDigest: string }
const REQUEST_LIMIT = 256 * 1024
const INVITE_LIMIT = 8 * 1024 * 1024
const APP_LIMIT = 1024 * 1024
const encoder = new TextEncoder()
const decoder = new TextDecoder('utf-8', { fatal: true })

function pack(parts: Array<Uint8Array>, limit: number): Uint8Array {
  const size = 1 + parts.reduce((size, part) => size + 4 + part.length, 0)
  if (size > limit) throw new Error('Envelope exceeds size limit')
  const bytes = new Uint8Array(size)
  bytes[0] = 1
  const view = new DataView(bytes.buffer)
  let offset = 1
  for (const part of parts) {
    view.setUint32(offset, part.length)
    bytes.set(part, offset + 4)
    offset += 4 + part.length
  }
  return bytes
}

type UnpackEnvelopeParams = { bytes: Uint8Array; count: number; limit: number }
function unpack({ bytes, count, limit }: UnpackEnvelopeParams): Array<Uint8Array> {
  if (bytes.length > limit || bytes[0] !== 1) throw new Error('Invalid envelope size or version')
  const parts: Array<Uint8Array> = []
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = 1
  for (let index = 0; index < count; index++) {
    if (offset + 4 > bytes.length) throw new Error('Truncated envelope')
    const size = view.getUint32(offset)
    offset += 4
    if (offset + size > bytes.length) throw new Error('Truncated envelope')
    parts.push(bytes.slice(offset, offset + size))
    offset += size
  }
  if (offset !== bytes.length) throw new Error('Trailing envelope bytes')
  return parts
}

export function encodeRequest(keyPackage: Uint8Array): Uint8Array {
  if (keyPackage.length + 1 > REQUEST_LIMIT) throw new Error('Request exceeds size limit')
  return new Uint8Array([1, ...keyPackage])
}

export function decodeRequest(bytes: Uint8Array): KeyPackageBytes {
  if (bytes.length > REQUEST_LIMIT || bytes[0] !== 1)
    throw new Error('Invalid request size or version')
  return keyPackageBytes(bytes.slice(1))
}

export function encodePendingBundle(bundle: KeyPackageBundle): Uint8Array {
  return pack(
    [bundle.publicPackage, bundle.privatePackage, encoder.encode(bundle.ownerDID)],
    INVITE_LIMIT,
  )
}

export function decodePendingBundle(bytes: Uint8Array): KeyPackageBundle {
  const [publicPart, privatePart, owner] = unpack({ bytes, count: 3, limit: INVITE_LIMIT })
  if (publicPart == null || privatePart == null || owner == null) throw new Error('Invalid bundle')
  return {
    publicPackage: keyPackageBytes(publicPart),
    privatePackage: privateKeyPackageBytes(privatePart),
    ownerDID: decoder.decode(owner),
  }
}

export async function digest(
  bytes: Uint8Array,
  crypto: CryptoProvider = nobleCrypto,
): Promise<string> {
  return toB64U(await crypto.blake3({ input: bytes, dkLen: 32 }))
}

function object(value: unknown): value is Record<string, unknown> {
  return value != null && typeof value === 'object' && !Array.isArray(value)
}

function bytes(value: unknown): Uint8Array {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]*$/.test(value))
    throw new Error('Invalid body bytes')
  const result = fromB64U(value)
  if (toB64U(result) !== value) throw new Error('Invalid body bytes')
  return result
}

function parseBody(raw: Uint8Array): InviteBody {
  const value: unknown = JSON.parse(decoder.decode(raw))
  if (
    !object(value) ||
    typeof value.groupID !== 'string' ||
    typeof value.anchored !== 'boolean' ||
    typeof value.hubURL !== 'string' ||
    typeof value.hubServerDID !== 'string' ||
    typeof value.hubStoreID !== 'string' ||
    value.hubStoreID.length === 0 ||
    typeof value.inviter !== 'string' ||
    !object(value.invite)
  )
    throw new Error('Invalid invite body')
  const invite = value.invite
  if (
    typeof invite.groupID !== 'string' ||
    typeof invite.inviterID !== 'string' ||
    typeof invite.recipientDID !== 'string' ||
    !Array.isArray(invite.ledgerEntries) ||
    !invite.ledgerEntries.every((item: unknown) => typeof item === 'string')
  )
    throw new Error('Invalid MLS invite')
  const appData = value.appData === undefined ? undefined : bytes(value.appData)
  if (appData != null && appData.length > APP_LIMIT) throw new Error('App data exceeds size limit')
  return {
    groupID: value.groupID,
    anchored: value.anchored,
    hubURL: value.hubURL,
    hubServerDID: value.hubServerDID,
    hubStoreID: value.hubStoreID,
    inviter: value.inviter,
    invite: {
      groupID: invite.groupID,
      inviterID: invite.inviterID,
      recipientDID: invite.recipientDID,
      ledgerEntries: invite.ledgerEntries,
    },
    welcome: bytes(value.welcome),
    ...(appData === undefined ? {} : { appData }),
  }
}

export type SignInviteParams = {
  identity: MultiKeyIdentity
  recipient: string
  requestDigest: string
  body: InviteBody
  crypto?: CryptoProvider
}
export async function signInvite(params: SignInviteParams): Promise<Uint8Array> {
  const body = encoder.encode(
    JSON.stringify({
      ...params.body,
      welcome: toB64U(params.body.welcome),
      appData: params.body.appData == null ? undefined : toB64U(params.body.appData),
    }),
  )
  parseBody(body)
  const token = await params.identity.signToken({
    embedLongForm: true,
    payload: {
      type: 'kumiai.device.invite.v1',
      recipient: params.recipient,
      requestDigest: params.requestDigest,
      bodyDigest: await digest(body, params.crypto),
    },
  })
  return pack([encoder.encode(stringifyToken(token)), body], INVITE_LIMIT)
}

export type VerifyInviteParams = {
  bytes: Uint8Array
  recipient: string
  crypto?: CryptoProvider
}
export async function verifyInvite(params: VerifyInviteParams): Promise<VerifiedInvite> {
  const [tokenBytes, raw] = unpack({ bytes: params.bytes, count: 2, limit: INVITE_LIMIT })
  if (tokenBytes == null || raw == null) throw new Error('Invalid invite')
  const token = await verifyToken({
    token: decoder.decode(tokenBytes),
    keyPurpose: 'write',
    crypto: params.crypto,
  })
  const payload = token.payload
  if (
    payload.type !== 'kumiai.device.invite.v1' ||
    typeof payload.recipient !== 'string' ||
    normalizeDID(payload.recipient) !== normalizeDID(params.recipient) ||
    typeof payload.requestDigest !== 'string' ||
    payload.bodyDigest !== (await digest(raw, params.crypto))
  )
    throw new Error('Invalid invite signature or recipient')
  const body = parseBody(raw)
  if (
    typeof payload.iss !== 'string' ||
    normalizeDID(payload.iss) !== normalizeDID(body.inviter) ||
    normalizeDID(body.invite.inviterID) !== normalizeDID(body.inviter) ||
    normalizeDID(body.invite.recipientDID) !== normalizeDID(params.recipient) ||
    body.invite.groupID !== body.groupID
  )
    throw new Error('Invite identity differs')
  return { body, requestDigest: payload.requestDigest }
}
