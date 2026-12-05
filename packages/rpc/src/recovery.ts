import { fromUTF, toUTF } from '@sozai/codec'

const MAX_REQUEST_ID_BYTES = 128
const MAX_CONFIRMATION_FIELD_BYTES = 0xffff

type EncodeWithRequestIDParams = {
  requestID: string
  payload: Uint8Array
  label: string
  maxBytes?: number
}

type RequestIDPrefixed = { requestID: string; rest: Uint8Array }

function encodeWithRequestID(params: EncodeWithRequestIDParams): Uint8Array {
  const { requestID, payload, label, maxBytes = MAX_REQUEST_ID_BYTES } = params
  const rid = fromUTF(requestID)
  if (rid.length > maxBytes) {
    throw new Error(`${label} requestID is too long`)
  }
  const out = new Uint8Array(2 + rid.length + payload.length)
  new DataView(out.buffer).setUint16(0, rid.length, true)
  out.set(rid, 2)
  out.set(payload, 2 + rid.length)
  return out
}

type DecodeWithRequestIDParams = {
  payload: Uint8Array
  label: string
  maxBytes?: number
}

function decodeWithRequestID({
  payload,
  label,
  maxBytes = MAX_REQUEST_ID_BYTES,
}: DecodeWithRequestIDParams): RequestIDPrefixed {
  if (payload.length < 2) {
    throw new Error(`${label} is too short`)
  }
  const ridLen = new DataView(payload.buffer, payload.byteOffset, payload.byteLength).getUint16(
    0,
    true,
  )
  if (ridLen > maxBytes) {
    throw new Error(`${label} requestID is too long`)
  }
  if (payload.length < 2 + ridLen) {
    throw new Error(`${label} is truncated`)
  }
  return {
    requestID: toUTF(payload.subarray(2, 2 + ridLen)),
    rest: payload.subarray(2 + ridLen),
  }
}

export type EncodeRecoveryRequestParams = {
  requestID: string
  request: Uint8Array
}

export function encodeRecoveryRequest({
  requestID,
  request,
}: EncodeRecoveryRequestParams): Uint8Array {
  return encodeWithRequestID({ requestID, payload: request, label: 'recovery request' })
}

export function decodeRecoveryRequest(payload: Uint8Array): {
  requestID: string
  request: Uint8Array
} {
  const { requestID, rest } = decodeWithRequestID({ payload, label: 'recovery request' })
  return { requestID, request: rest }
}

export type EncodeRecoveryReplyParams = {
  requestID: string
  groupInfo: Uint8Array
}

export function encodeRecoveryReply({
  requestID,
  groupInfo,
}: EncodeRecoveryReplyParams): Uint8Array {
  return encodeWithRequestID({ requestID, payload: groupInfo, label: 'recovery reply' })
}

export function decodeRecoveryReply(payload: Uint8Array): {
  requestID: string
  groupInfo: Uint8Array
} {
  const { requestID, rest } = decodeWithRequestID({ payload, label: 'recovery reply' })
  return { requestID, groupInfo: rest }
}

export type EncodeLedgerRequestParams = {
  requestID: string
  request: Uint8Array
}

export function encodeLedgerRequest({ requestID, request }: EncodeLedgerRequestParams): Uint8Array {
  return encodeWithRequestID({ requestID, payload: request, label: 'ledger request' })
}

export function decodeLedgerRequest(payload: Uint8Array): {
  requestID: string
  request: Uint8Array
} {
  const { requestID, rest } = decodeWithRequestID({ payload, label: 'ledger request' })
  return { requestID, request: rest }
}

export type EncodeLedgerReplyParams = {
  requestID: string
  sealed: Uint8Array
}

export function encodeLedgerReply({ requestID, sealed }: EncodeLedgerReplyParams): Uint8Array {
  return encodeWithRequestID({ requestID, payload: sealed, label: 'ledger reply' })
}

export function decodeLedgerReply(payload: Uint8Array): {
  requestID: string
  sealed: Uint8Array
} {
  const { requestID, rest } = decodeWithRequestID({ payload, label: 'ledger reply' })
  return { requestID, sealed: rest }
}

export type RecoveryConfirmRequest = {
  requestID: string
  request: Uint8Array
  position: string
  commitDigest: string
}

export function encodeRecoveryConfirmRequest(value: RecoveryConfirmRequest): Uint8Array {
  const label = 'recovery confirmation'
  const digestPrefixed = encodeWithRequestID({
    requestID: value.commitDigest,
    payload: value.request,
    label,
    maxBytes: MAX_CONFIRMATION_FIELD_BYTES,
  })
  const positionPrefixed = encodeWithRequestID({
    requestID: value.position,
    payload: digestPrefixed,
    label,
    maxBytes: MAX_CONFIRMATION_FIELD_BYTES,
  })
  return encodeWithRequestID({ requestID: value.requestID, payload: positionPrefixed, label })
}

export function decodeRecoveryConfirmRequest(payload: Uint8Array): RecoveryConfirmRequest {
  const outer = decodeWithRequestID({ payload, label: 'recovery confirmation' })
  const position = decodeWithRequestID({
    payload: outer.rest,
    label: 'recovery confirmation',
    maxBytes: MAX_CONFIRMATION_FIELD_BYTES,
  })
  const digest = decodeWithRequestID({
    payload: position.rest,
    label: 'recovery confirmation',
    maxBytes: MAX_CONFIRMATION_FIELD_BYTES,
  })
  if (digest.rest.length === 0) throw new Error('recovery confirmation has no signed request')
  return {
    requestID: outer.requestID,
    position: position.requestID,
    commitDigest: digest.requestID,
    request: digest.rest,
  }
}

export type EncodeRecoveryVerdictParams = {
  requestID: string
  sealed: Uint8Array
}

export function encodeRecoveryVerdict({
  requestID,
  sealed,
}: EncodeRecoveryVerdictParams): Uint8Array {
  return encodeWithRequestID({ requestID, payload: sealed, label: 'recovery verdict' })
}

export type RecoveryVerdictFrame = { requestID: string; sealed: Uint8Array }

export function decodeRecoveryVerdict(payload: Uint8Array): RecoveryVerdictFrame {
  const { requestID, rest } = decodeWithRequestID({ payload, label: 'recovery verdict' })
  return { requestID, sealed: rest }
}
