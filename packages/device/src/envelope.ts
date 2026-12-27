import { blake3B64U, type CryptoProvider } from '@kokuin/crypto'
import { type MultiKeyIdentity, normalizeDID, stringifyToken, verifyToken } from '@kokuin/token'
import {
  type Invite,
  type KeyPackageBundle,
  type KeyPackageBytes,
  keyPackageBytes,
  privateKeyPackageBytes,
} from '@kumiai/mls'
import { concatBytes } from '@sozai/bytes'
import { fromB64U, fromUTF, toB64U, toUTF } from '@sozai/codec'
import { parse } from '@sozai/json'
import { asType, createValidator, type FromSchema, type Schema } from '@sozai/schema'

import { DeviceErrors } from './error-registry.js'

export type InviteBody = {
  controller?: string
  groupID: string
  anchored: boolean
  hubURL: string
  hubServerDID: string
  hubStoreID: string
  logPosition?: string
  inviter: string
  invite: Invite
  welcome: Uint8Array
  appData?: Uint8Array
}
export type VerifiedInvite = { body: InviteBody; requestDigest: string }
const REQUEST_LIMIT = 256 * 1024
const INVITE_LIMIT = 8 * 1024 * 1024
const APP_LIMIT = 1024 * 1024

const inviteBodySchema = {
  type: 'object',
  properties: {
    groupID: { type: 'string' },
    controller: { type: 'string' },
    anchored: { type: 'boolean' },
    hubURL: { type: 'string' },
    hubServerDID: { type: 'string' },
    hubStoreID: { type: 'string', minLength: 1 },
    logPosition: { type: 'string', minLength: 1 },
    inviter: { type: 'string' },
    invite: {
      type: 'object',
      properties: {
        groupID: { type: 'string' },
        inviterID: { type: 'string' },
        recipientDID: { type: 'string' },
        ledgerEntries: { type: 'array', items: { type: 'string' } },
      },
      required: ['groupID', 'inviterID', 'recipientDID', 'ledgerEntries'],
    },
    welcome: { type: 'string' },
    appData: { type: 'string' },
  },
  required: [
    'groupID',
    'anchored',
    'hubURL',
    'hubServerDID',
    'hubStoreID',
    'inviter',
    'invite',
    'welcome',
  ],
} as const satisfies Schema

const validateInviteBody = createValidator(inviteBodySchema)

function pack(parts: Array<Uint8Array>, limit: number): Uint8Array {
  const bytes = concatBytes([
    new Uint8Array([1]),
    ...parts.flatMap((part) => {
      const size = new Uint8Array(4)
      new DataView(size.buffer).setUint32(0, part.length)
      return [size, part]
    }),
  ])
  if (bytes.length > limit)
    throw DeviceErrors.create('ENVELOPE_TOO_LARGE', { message: 'Envelope exceeds size limit' })
  return bytes
}

type UnpackEnvelopeParams = { bytes: Uint8Array; count: number; limit: number }
function unpack({ bytes, count, limit }: UnpackEnvelopeParams): Array<Uint8Array> {
  if (bytes.length > limit || bytes[0] !== 1)
    throw DeviceErrors.create('ENVELOPE_MALFORMED', { message: 'Invalid envelope size or version' })
  const parts: Array<Uint8Array> = []
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = 1
  for (let index = 0; index < count; index++) {
    if (offset + 4 > bytes.length)
      throw DeviceErrors.create('ENVELOPE_MALFORMED', { message: 'Truncated envelope' })
    const size = view.getUint32(offset)
    offset += 4
    if (offset + size > bytes.length)
      throw DeviceErrors.create('ENVELOPE_MALFORMED', { message: 'Truncated envelope' })
    parts.push(bytes.slice(offset, offset + size))
    offset += size
  }
  if (offset !== bytes.length)
    throw DeviceErrors.create('ENVELOPE_MALFORMED', { message: 'Trailing envelope bytes' })
  return parts
}

export function encodeRequest(keyPackage: Uint8Array): Uint8Array {
  if (keyPackage.length + 1 > REQUEST_LIMIT)
    throw DeviceErrors.create('ENVELOPE_TOO_LARGE', { message: 'Request exceeds size limit' })
  return concatBytes([new Uint8Array([1]), keyPackage])
}

export function decodeRequest(bytes: Uint8Array): KeyPackageBytes {
  if (bytes.length > REQUEST_LIMIT || bytes[0] !== 1)
    throw DeviceErrors.create('ENVELOPE_MALFORMED', { message: 'Invalid request size or version' })
  return keyPackageBytes(bytes.slice(1))
}

export function encodePendingBundle(bundle: KeyPackageBundle): Uint8Array {
  return pack([bundle.publicPackage, bundle.privatePackage, fromUTF(bundle.ownerDID)], INVITE_LIMIT)
}

export function decodePendingBundle(bytes: Uint8Array): KeyPackageBundle {
  const [publicPart, privatePart, owner] = unpack({ bytes, count: 3, limit: INVITE_LIMIT })
  if (publicPart == null || privatePart == null || owner == null)
    throw DeviceErrors.create('ENVELOPE_MALFORMED', { message: 'Invalid bundle' })
  return {
    publicPackage: keyPackageBytes(publicPart),
    privatePackage: privateKeyPackageBytes(privatePart),
    ownerDID: toUTF(owner),
  }
}

type InviteWireBody = FromSchema<typeof inviteBodySchema>
type DecodedBody = { value: InviteWireBody; welcome: Uint8Array; appData?: Uint8Array }

function decodeBody(raw: Uint8Array): DecodedBody {
  try {
    const value = asType(validateInviteBody, parse(toUTF(raw)))
    return {
      value,
      welcome: fromB64U(value.welcome),
      ...(value.appData === undefined ? {} : { appData: fromB64U(value.appData) }),
    }
  } catch {
    // biome-ignore lint/style/useErrorCause: the parser's error quotes the body.
    throw DeviceErrors.create('ENVELOPE_MALFORMED', { message: 'Invalid invite body' })
  }
}

function parseBody(raw: Uint8Array): InviteBody {
  const { value, welcome, appData } = decodeBody(raw)
  if (appData != null && appData.length > APP_LIMIT)
    throw DeviceErrors.create('ENVELOPE_TOO_LARGE', { message: 'App data exceeds size limit' })
  return {
    groupID: value.groupID,
    ...(value.controller === undefined ? {} : { controller: value.controller }),
    anchored: value.anchored,
    hubURL: value.hubURL,
    hubServerDID: value.hubServerDID,
    hubStoreID: value.hubStoreID,
    ...(value.logPosition === undefined ? {} : { logPosition: value.logPosition }),
    inviter: value.inviter,
    invite: {
      groupID: value.invite.groupID,
      inviterID: value.invite.inviterID,
      recipientDID: value.invite.recipientDID,
      ledgerEntries: value.invite.ledgerEntries,
    },
    welcome,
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
  const body = fromUTF(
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
      bodyDigest: await blake3B64U({ input: body, crypto: params.crypto }),
    },
  })
  return pack([fromUTF(stringifyToken(token)), body], INVITE_LIMIT)
}

export type VerifyInviteParams = {
  bytes: Uint8Array
  recipient: string
  crypto?: CryptoProvider
}
export async function verifyInvite(params: VerifyInviteParams): Promise<VerifiedInvite> {
  const [tokenBytes, raw] = unpack({ bytes: params.bytes, count: 2, limit: INVITE_LIMIT })
  if (tokenBytes == null || raw == null)
    throw DeviceErrors.create('ENVELOPE_MALFORMED', { message: 'Invalid invite' })
  const token = await verifyToken({
    token: toUTF(tokenBytes),
    keyPurpose: 'write',
    crypto: params.crypto,
  })
  const payload = token.payload
  if (
    payload.type !== 'kumiai.device.invite.v1' ||
    typeof payload.recipient !== 'string' ||
    normalizeDID(payload.recipient) !== normalizeDID(params.recipient) ||
    typeof payload.requestDigest !== 'string' ||
    payload.bodyDigest !== (await blake3B64U({ input: raw, crypto: params.crypto }))
  )
    throw DeviceErrors.create('INVITE_INVALID', {
      message: 'Invalid invite signature or recipient',
    })
  const body = parseBody(raw)
  if (
    typeof payload.iss !== 'string' ||
    normalizeDID(payload.iss) !== normalizeDID(body.inviter) ||
    normalizeDID(body.invite.inviterID) !== normalizeDID(body.inviter) ||
    normalizeDID(body.invite.recipientDID) !== normalizeDID(params.recipient) ||
    body.invite.groupID !== body.groupID
  )
    throw DeviceErrors.create('INVITE_INVALID', { message: 'Invite identity differs' })
  return { body, requestDigest: payload.requestDigest }
}
