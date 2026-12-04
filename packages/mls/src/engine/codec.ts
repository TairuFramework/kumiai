import { equalBytes } from '@sozai/bytes'
import type { RatchetTree } from 'ts-mls'
import { clientStateDecoder, clientStateEncoder, encode } from 'ts-mls'

import {
  ClientStateReservationError,
  UnsupportedEngineError,
  UnsupportedStateVersionError,
} from '../errors.js'
import { assertNoPendingLeafProposals } from './pending-proposals.js'
import { ownHandshakeGeneration } from './reservation.js'
import type { EngineCheckpoint, EngineState, HandshakeReservation } from './state.js'

export const ENGINE_ID_TS_MLS = 1
export const ENGINE_FORMAT_TS_MLS_2 = 1

const CLIENT_STATE_VERSION = 4
const RESERVATION_BYTES = 13
// Match ts-mls decode()'s default input limit, even though we call the decoder directly.
const MAX_BODY_BYTES = 64_000_000

export function decodeEnvelope(encoded: Uint8Array): EngineCheckpoint | undefined {
  const version = encoded[0]
  if (version === undefined) return undefined
  // Unsupported versions remain distinguishable from malformed storage.
  if (version !== CLIENT_STATE_VERSION) {
    throw new UnsupportedStateVersionError({ version })
  }
  if (encoded.length < 5) return undefined
  const engineView = new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength)
  const engineID = engineView.getUint16(1)
  const engineFormat = engineView.getUint16(3)
  if (engineID !== ENGINE_ID_TS_MLS || engineFormat !== ENGINE_FORMAT_TS_MLS_2) {
    throw new UnsupportedEngineError({ engineID, engineFormat })
  }
  const flags = encoded[5]
  if (flags !== 0 && flags !== 1) return undefined
  const view = new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength)
  let offset = 6
  let reservation: HandshakeReservation | null = null
  if (flags === 1) {
    if (encoded.length < offset + RESERVATION_BYTES || (encoded[18] !== 0 && encoded[18] !== 1))
      return undefined
    reservation = {
      epoch: view.getBigUint64(offset),
      generation: view.getUint32(offset + 8),
      consumed: encoded[18] === 1,
    }
    offset += RESERVATION_BYTES
  }
  const readLength = () => {
    if (encoded.length - offset < 4) return undefined
    const length = view.getUint32(offset)
    offset += 4
    return length
  }
  const bodyLength = readLength()
  if (
    bodyLength === undefined ||
    bodyLength === 0 ||
    bodyLength > MAX_BODY_BYTES ||
    bodyLength !== encoded.length - offset
  ) {
    return undefined
  }
  // ts-mls secrets are views. Even Buffer inputs must be copied before ratcheting zeroes them.
  const bodyCopy = new Uint8Array(encoded.subarray(offset, offset + bodyLength))
  offset += bodyLength
  try {
    const result = clientStateDecoder(bodyCopy, 0)
    if (result === undefined || result[1] !== bodyCopy.length) return undefined
    const state = result[0] as EngineState
    assertNoPendingLeafProposals(state.unappliedProposals)
    // Reject lossy upstream decoding, such as duplicate record keys.
    const canonicalBody = encode(clientStateEncoder, state)
    if (!equalBytes(canonicalBody, bodyCopy)) {
      return undefined
    }
    if (offset !== encoded.length) return undefined
    if (reservation !== null) {
      if (
        reservation.epoch !== state.groupContext.epoch ||
        reservation.generation > ownHandshakeGeneration(state)
      )
        return undefined
    }
    return { state, reservation }
  } catch {
    return undefined
  }
}

export function encodeEnvelope({
  state,
  reservation: heldReservation,
}: EngineCheckpoint): Uint8Array {
  let reservation = heldReservation
  if (
    reservation != null &&
    (typeof reservation.epoch !== 'bigint' ||
      reservation.epoch < 0n ||
      reservation.epoch > 0xffffffffffffffffn ||
      !Number.isInteger(reservation.generation) ||
      reservation.generation < 0 ||
      reservation.generation > 0xffffffff ||
      typeof reservation.consumed !== 'boolean')
  ) {
    throw new ClientStateReservationError()
  }
  if (reservation != null) {
    if (reservation.epoch < state.groupContext.epoch) reservation = null
    else if (
      reservation.epoch > state.groupContext.epoch ||
      reservation.generation > ownHandshakeGeneration(state)
    )
      throw new ClientStateReservationError()
  }
  assertNoPendingLeafProposals(state.unappliedProposals)
  const body = encode(clientStateEncoder, state)
  if (body.length === 0 || body.length > MAX_BODY_BYTES) {
    throw new RangeError('EngineState payload length must be between 1 and 64,000,000')
  }
  const header = reservation == null ? 6 : 6 + RESERVATION_BYTES
  const out = new Uint8Array(header + 4 + body.length)
  const view = new DataView(out.buffer)
  out[0] = CLIENT_STATE_VERSION
  view.setUint16(1, ENGINE_ID_TS_MLS)
  view.setUint16(3, ENGINE_FORMAT_TS_MLS_2)
  out[5] = reservation == null ? 0 : 1
  if (reservation != null) {
    view.setBigUint64(6, reservation.epoch)
    view.setUint32(14, reservation.generation)
    out[18] = reservation.consumed ? 1 : 0
  }
  view.setUint32(header, body.length)
  out.set(body, header + 4)
  return out
}
export function sanitizeRatchetTree(tree: ReadonlyArray<unknown>): RatchetTree {
  return tree.map((node) => (node == null ? undefined : node)) as RatchetTree
}
