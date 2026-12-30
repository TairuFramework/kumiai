import { sha256 } from '@noble/hashes/sha2.js'
import { equalBytes } from '@sozai/bytes'
import { fromB64U, fromUTF, toB64U } from '@sozai/codec'
import { CodedError } from '@sozai/error'

import { PeerErrors } from './error-registry.js'
import type { OwedEntriesIntent, RecoveryRecord } from './recovery-journal.js'

export type DelegatedAttempt = {
  chainID: string
  parent: string
  child: string
  rotation: Uint8Array
  delegation: Uint8Array
  notAfter: number
}

export type RecoveryAttempt = {
  expectedHead: string | null
  commit: Uint8Array
  epoch: number
  requestID: string
  request: Uint8Array
  freshIn: string | null
  delegated: DelegatedAttempt | null
}

export type OpenRecoveryRecord = RecoveryRecord & { attempt: RecoveryAttempt }

export type RecoveryRecordErrorParams = { publishID: string | null; cause: unknown }

export class RecoveryRecordError extends CodedError {
  #publishID: string | null

  constructor({ publishID, cause }: RecoveryRecordErrorParams) {
    super(
      PeerErrors.params('RECOVERY_RECORD_INVALID', {
        message: `Invalid recovery record${publishID == null ? '' : ` ${publishID}`}`,
        cause,
      }),
    )
    this.name = 'RecoveryRecordError'
    this.#publishID = publishID
  }

  get publishID(): string | null {
    return this.#publishID
  }
}

type FieldsParams = {
  value: unknown
  required: Array<string>
  optional?: Array<string>
}

function fields({ value, required, optional = [] }: FieldsParams): Record<string, unknown> {
  if (value == null || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Expected object')
  const object = value as Record<string, unknown>
  if (
    required.some((key) => !Object.hasOwn(object, key)) ||
    Object.keys(object).some((key) => !required.includes(key) && !optional.includes(key))
  )
    throw new Error('Invalid fields')
  return object
}

function text(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Expected string')
  return value
}

function nullableText(value: unknown): string | null {
  return value === null ? null : text(value)
}

function integer(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0)
    throw new Error('Expected non-negative integer')
  return value
}

function bytes(value: unknown): Uint8Array {
  const encoded = text(value)
  if (!/^[A-Za-z0-9_-]*$/.test(encoded)) throw new Error('Invalid base64url')
  const decoded = fromB64U(encoded)
  if (toB64U(decoded) !== encoded) throw new Error('Invalid base64url')
  return decoded
}

function encode(value: unknown): Uint8Array {
  return new Uint8Array([1, ...fromUTF(JSON.stringify(value))])
}

function decode(value: Uint8Array): unknown {
  if (!(value instanceof Uint8Array) || value[0] !== 1)
    throw new Error('Unsupported recovery version')
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(value.subarray(1)))
}

export function encodeRecoveryAttempt(attempt: RecoveryAttempt): Uint8Array {
  return encode({
    ...attempt,
    commit: toB64U(attempt.commit),
    request: toB64U(attempt.request),
    delegated:
      attempt.delegated == null
        ? null
        : {
            ...attempt.delegated,
            rotation: toB64U(attempt.delegated.rotation),
            delegation: toB64U(attempt.delegated.delegation),
          },
  })
}

function decodeAttempt(content: Uint8Array): RecoveryAttempt {
  const value = fields({
    value: decode(content),
    required: ['expectedHead', 'commit', 'epoch', 'requestID', 'request', 'freshIn', 'delegated'],
  })
  let delegated: DelegatedAttempt | null = null
  if (value.delegated !== null) {
    const entry = fields({
      value: value.delegated,
      required: ['chainID', 'parent', 'child', 'rotation', 'delegation', 'notAfter'],
    })
    delegated = {
      chainID: text(entry.chainID),
      parent: text(entry.parent),
      child: text(entry.child),
      rotation: bytes(entry.rotation),
      delegation: bytes(entry.delegation),
      notAfter: integer(entry.notAfter),
    }
  }
  return {
    expectedHead: nullableText(value.expectedHead),
    commit: bytes(value.commit),
    epoch: integer(value.epoch),
    requestID: text(value.requestID),
    request: bytes(value.request),
    freshIn: nullableText(value.freshIn),
    delegated,
  }
}

export function recoveryIdentity(commit: Uint8Array): Uint8Array {
  return sha256(commit)
}

export function openRecoveryRecord(record: RecoveryRecord): OpenRecoveryRecord {
  try {
    if (record == null || typeof record.publishID !== 'string' || record.publishID.length === 0)
      throw new Error('Invalid publication ID')
    if (
      !(record.identity instanceof Uint8Array) ||
      record.identity.length !== 32 ||
      !(record.content instanceof Uint8Array)
    )
      throw new Error('Invalid recovery bytes')
    if (
      record.position !== null &&
      (typeof record.position !== 'string' || record.position.length === 0)
    )
      throw new Error('Invalid position')
    if (
      record.fingerprint !== null &&
      (!(record.fingerprint instanceof Uint8Array) || record.fingerprint.length !== 32)
    )
      throw new Error('Invalid fingerprint')
    if (
      typeof record.abandoned !== 'boolean' ||
      (record.position === null && (record.fingerprint !== null || record.abandoned))
    )
      throw new Error('Invalid recovery outcome')
    const attempt = decodeAttempt(record.content)
    const identity = recoveryIdentity(attempt.commit)
    if (!equalBytes(record.identity, identity))
      throw new Error('Recovery identity differs from commit')
    return { ...record, attempt }
  } catch (cause) {
    const error = new RecoveryRecordError({
      publishID: typeof record?.publishID === 'string' ? record.publishID : null,
      cause,
    })
    throw error
  }
}

function strings(value: unknown): Array<string> {
  if (!Array.isArray(value)) throw new Error('Expected entries')
  return value.map(text)
}

export function encodeOwedIntent(intent: OwedEntriesIntent): Uint8Array {
  return encode(intent)
}

export function decodeOwedIntent(content: Uint8Array): OwedEntriesIntent {
  try {
    const value = fields({
      value: decode(content),
      required: ['owed', 'awaitingBootstrap'],
      optional: ['inFlight'],
    })
    let awaitingBootstrap: OwedEntriesIntent['awaitingBootstrap'] = null
    if (value.awaitingBootstrap !== null) {
      const entry = fields({
        value: value.awaitingBootstrap,
        required: ['publishID', 'attemptID', 'trigger', 'entries'],
      })
      if (entry.trigger !== 'automatic' && entry.trigger !== 'consumer')
        throw new Error('Invalid recovery trigger')
      awaitingBootstrap = {
        publishID: text(entry.publishID),
        attemptID: text(entry.attemptID),
        trigger: entry.trigger,
        entries: strings(entry.entries),
      }
    }
    return {
      owed: strings(value.owed),
      awaitingBootstrap,
      ...(Object.hasOwn(value, 'inFlight') ? { inFlight: strings(value.inFlight) } : {}),
    }
  } catch (cause) {
    const error = new RecoveryRecordError({ publishID: null, cause })
    throw error
  }
}
