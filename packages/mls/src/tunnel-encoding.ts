import { normalizeDID } from '@kokuin/token'
import { concatBytes } from '@sozai/bytes'
import { fromUTF } from '@sozai/codec'

import { XWING_ENC_LENGTH, XWING_PUBLIC_KEY_LENGTH } from './engine/xwing-params.js'
import { TunnelMessageError } from './tunnel-errors.js'

export const TUNNEL_VERSION = 1
export const TUNNEL_MESSAGE_MAX_BYTES: number = 32 * 1024
export const TUNNEL_PROTOCOL_MAX_BYTES = 256
export const TUNNEL_NONCE_LENGTH = 24
export const TUNNEL_RANDOM_LENGTH = 32
export const TUNNEL_TAG_LENGTH = 16
export const TUNNEL_SIGNATURE_SCHEME = 0x0807

const DOMAIN = 'kumiai/tunnel/v1/'
const DIGEST_LENGTH = 32
const SIGNATURE_LENGTH = 64
const UINT64_LENGTH = 8
const HEADER_LENGTH = 1 + UINT64_LENGTH + TUNNEL_NONCE_LENGTH
const FRAME_HEADER_LENGTH = 1 + UINT64_LENGTH
const REASONS: ReadonlyArray<TunnelRefusalReason> = ['refused', 'busy', 'unsupported']

export type TunnelRefusalReason = 'refused' | 'busy' | 'unsupported'
export type TunnelMessageKind = 'open' | 'answer'
export type TunnelDirection = 0 | 1

export type TunnelOpenStatement = {
  kind: 'open'
  groupID: string
  epoch: bigint
  protocol: string
  openerDID: string
  acceptorDID: string
  random: Uint8Array
  publicKey: Uint8Array
}

type AnswerFields = {
  groupID: string
  epoch: bigint
  acceptorDID: string
  openerDID: string
  openDigest: Uint8Array
}

export type TunnelAcceptStatement = AnswerFields & {
  kind: 'accept'
  encapsulation: Uint8Array
}

export type TunnelRefuseStatement = AnswerFields & {
  kind: 'refuse'
  reason: TunnelRefusalReason
}

export type TunnelStatement = TunnelOpenStatement | TunnelAcceptStatement | TunnelRefuseStatement

export type SignedTunnelStatement = {
  statement: TunnelStatement
  signature: Uint8Array
}

export type SealedTunnelMessage = {
  epoch: bigint
  nonce: Uint8Array
  ciphertext: Uint8Array
}

export type TunnelFrameParts = {
  number: number
  ciphertext: Uint8Array
}

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })

function refuseFormat(options?: ErrorOptions): never {
  throw new TunnelMessageError('format', options)
}

export function encodeTunnelFields(fields: Array<Uint8Array | string>): Uint8Array {
  return concatBytes(
    fields.flatMap((field) => {
      const bytes = typeof field === 'string' ? fromUTF(field) : field
      const length = new Uint8Array(4)
      new DataView(length.buffer).setUint32(0, bytes.length)
      return [length, bytes]
    }),
  )
}

export function encodeUint64(value: bigint | number): Uint8Array {
  const bytes = new Uint8Array(UINT64_LENGTH)
  new DataView(bytes.buffer).setBigUint64(0, BigInt(value))
  return bytes
}

function readUint64(bytes: Uint8Array): bigint {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getBigUint64(0)
}

function readText(bytes: Uint8Array): string {
  try {
    return decoder.decode(bytes)
  } catch (cause) {
    return refuseFormat({ cause })
  }
}

export function canonicalDID(did: string): string | null {
  try {
    return normalizeDID(did)
  } catch {
    return null
  }
}

function readProtocol(bytes: Uint8Array): string {
  if (bytes.length === 0 || bytes.length > TUNNEL_PROTOCOL_MAX_BYTES) refuseFormat()
  return readText(bytes)
}

export function assertTunnelProtocol(protocol: string): void {
  if (readProtocol(fromUTF(protocol)) !== protocol) refuseFormat()
}

class FieldReader {
  #bytes: Uint8Array
  #view: DataView
  #offset = 0

  constructor(bytes: Uint8Array) {
    this.#bytes = bytes
    this.#view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  }

  bytes(): Uint8Array {
    const start = this.#offset + 4
    if (start > this.#bytes.length) refuseFormat()
    const end = start + this.#view.getUint32(this.#offset)
    if (end > this.#bytes.length) refuseFormat()
    this.#offset = end
    return this.#bytes.slice(start, end)
  }

  fixed(length: number): Uint8Array {
    const bytes = this.bytes()
    return bytes.length === length ? bytes : refuseFormat()
  }

  text(): string {
    return readText(this.bytes())
  }

  epoch(): bigint {
    return readUint64(this.fixed(UINT64_LENGTH))
  }

  protocol(): string {
    return readProtocol(this.bytes())
  }

  did(): string {
    const did = this.text()
    return did.length > 0 && canonicalDID(did) === did ? did : refuseFormat()
  }

  scheme(): void {
    const [high = 0, low = 0] = this.fixed(2)
    if (((high << 8) | low) !== TUNNEL_SIGNATURE_SCHEME) refuseFormat()
  }

  reason(): TunnelRefusalReason {
    const [code = 0] = this.fixed(1)
    return REASONS[code - 1] ?? refuseFormat()
  }

  signature(): Uint8Array {
    const signature = this.fixed(SIGNATURE_LENGTH)
    if (this.#offset !== this.#bytes.length) refuseFormat()
    return signature
  }
}

function statementFields(statement: TunnelStatement): Array<Uint8Array | string> {
  const scheme = new Uint8Array([TUNNEL_SIGNATURE_SCHEME >> 8, TUNNEL_SIGNATURE_SCHEME & 0xff])
  const common = [scheme, statement.groupID, encodeUint64(statement.epoch)]
  if (statement.kind === 'open') {
    return [
      ...common,
      statement.protocol,
      statement.openerDID,
      statement.acceptorDID,
      statement.random,
      statement.publicKey,
    ]
  }
  return [
    ...common,
    statement.acceptorDID,
    statement.openerDID,
    statement.openDigest,
    statement.kind === 'accept'
      ? statement.encapsulation
      : new Uint8Array([REASONS.indexOf(statement.reason) + 1]),
  ]
}

export function tunnelSigningInput(statement: TunnelStatement): Uint8Array {
  return encodeTunnelFields([`${DOMAIN}${statement.kind}`, ...statementFields(statement)])
}

export function encodeSignedStatement({ statement, signature }: SignedTunnelStatement): Uint8Array {
  return encodeTunnelFields([statement.kind, ...statementFields(statement), signature])
}

function readStatement(reader: FieldReader): TunnelStatement {
  const kind = reader.text()
  if (kind !== 'open' && kind !== 'accept' && kind !== 'refuse') refuseFormat()
  reader.scheme()
  const groupID = reader.text()
  const epoch = reader.epoch()
  if (kind === 'open') {
    return {
      kind,
      groupID,
      epoch,
      protocol: reader.protocol(),
      openerDID: reader.did(),
      acceptorDID: reader.did(),
      random: reader.fixed(TUNNEL_RANDOM_LENGTH),
      publicKey: reader.fixed(XWING_PUBLIC_KEY_LENGTH),
    }
  }
  const answer: AnswerFields = {
    groupID,
    epoch,
    acceptorDID: reader.did(),
    openerDID: reader.did(),
    openDigest: reader.fixed(DIGEST_LENGTH),
  }
  return kind === 'accept'
    ? { ...answer, kind, encapsulation: reader.fixed(XWING_ENC_LENGTH) }
    : { ...answer, kind, reason: reader.reason() }
}

export function decodeSignedStatement(bytes: Uint8Array): SignedTunnelStatement {
  const reader = new FieldReader(bytes)
  const statement = readStatement(reader)
  return { statement, signature: reader.signature() }
}

export function encodeSealedMessage({ epoch, nonce, ciphertext }: SealedTunnelMessage): Uint8Array {
  const message = concatBytes([
    new Uint8Array([TUNNEL_VERSION]),
    encodeUint64(epoch),
    nonce,
    ciphertext,
  ])
  if (message.length > TUNNEL_MESSAGE_MAX_BYTES) throw new TunnelMessageError('size')
  return message
}

export function decodeSealedMessage(message: Uint8Array): SealedTunnelMessage {
  if (message.length > TUNNEL_MESSAGE_MAX_BYTES) throw new TunnelMessageError('size')
  if (message.length < HEADER_LENGTH + TUNNEL_TAG_LENGTH || message[0] !== TUNNEL_VERSION)
    refuseFormat()
  return {
    epoch: readUint64(message.subarray(1, 1 + UINT64_LENGTH)),
    nonce: message.subarray(1 + UINT64_LENGTH, HEADER_LENGTH),
    ciphertext: message.subarray(HEADER_LENGTH),
  }
}

export type SealAssociatedDataParams = {
  kind: TunnelMessageKind
  groupID: string
  epoch: bigint
  topicID: string
}

export function sealAssociatedData({
  kind,
  groupID,
  epoch,
  topicID,
}: SealAssociatedDataParams): Uint8Array {
  return encodeTunnelFields([`${DOMAIN}seal`, kind, groupID, encodeUint64(epoch), topicID])
}

export type SessionInfoParams = {
  output: 'key' | 'topic'
  direction: TunnelDirection
  openDigest: Uint8Array
  acceptDigest: Uint8Array
}

export function sessionInfo({
  output,
  direction,
  openDigest,
  acceptDigest,
}: SessionInfoParams): Uint8Array {
  return encodeTunnelFields([
    `${DOMAIN}session`,
    output,
    new Uint8Array([direction]),
    openDigest,
    acceptDigest,
  ])
}

export function frameAssociatedData(direction: TunnelDirection, number: number): Uint8Array {
  return concatBytes([new Uint8Array([TUNNEL_VERSION, direction]), encodeUint64(number)])
}

export function frameNonce(number: number): Uint8Array {
  return concatBytes([new Uint8Array(4), encodeUint64(number)])
}

export function encodeTunnelFrame({ number, ciphertext }: TunnelFrameParts): Uint8Array {
  return concatBytes([new Uint8Array([TUNNEL_VERSION]), encodeUint64(number), ciphertext])
}

export function decodeTunnelFrame(frame: Uint8Array): TunnelFrameParts | null {
  if (frame.length < FRAME_HEADER_LENGTH + TUNNEL_TAG_LENGTH || frame[0] !== TUNNEL_VERSION)
    return null
  const number = readUint64(frame.subarray(1, FRAME_HEADER_LENGTH))
  if (number > BigInt(Number.MAX_SAFE_INTEGER)) return null
  return { number: Number(number), ciphertext: frame.subarray(FRAME_HEADER_LENGTH) }
}
