import { equalBytes } from '@sozai/bytes'
import { clientStateDecoder, clientStateEncoder, encode, type RatchetTree } from 'ts-mls'

import {
  ClientStateReservationError,
  UnsupportedEngineError,
  UnsupportedStateVersionError,
} from '../errors.js'
import { type NativeState, nativeState } from './native-state.js'
import { assertNoPendingLeafProposals } from './pending-proposals.js'
import { ownHandshakeGeneration } from './reservation.js'
import type { EngineCheckpoint, HandshakeReservation } from './state.js'

export const ENGINE_ID_TS_MLS = 1
export const ENGINE_FORMAT_TS_MLS_2 = 1

const CLIENT_STATE_VERSION = 4
const RESERVATION_BYTES = 13

const MAX_BODY_BYTES = 64_000_000

export function decodeEnvelope(encoded: Uint8Array): EngineCheckpoint | undefined {
  const version = encoded[0]
  if (version === undefined) return undefined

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
  if (flags === undefined || (flags & ~3) !== 0) return undefined
  const view = new DataView(encoded.buffer, encoded.byteOffset, encoded.byteLength)
  let offset = 6
  let reservation: HandshakeReservation | null = null
  if ((flags & 1) !== 0) {
    if (encoded.length < offset + RESERVATION_BYTES || (encoded[18] !== 0 && encoded[18] !== 1))
      return undefined
    reservation = {
      epoch: view.getBigUint64(offset),
      generation: view.getUint32(offset + 8),
      consumed: encoded[18] === 1,
    }
    offset += RESERVATION_BYTES
  }
  const recoveryReceipts: Array<Uint8Array> = []
  if ((flags & 2) !== 0) {
    const count = encoded[offset++]
    if (count === undefined || count < 1 || count > 16 || encoded.length < offset + count * 32)
      return undefined
    for (let index = 0; index < count; index++) {
      const receipt = encoded.slice(offset, offset + 32)
      if (recoveryReceipts.some((held) => equalBytes(held, receipt))) return undefined
      recoveryReceipts.push(receipt)
      offset += 32
    }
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

  const bodyCopy = new Uint8Array(encoded.subarray(offset, offset + bodyLength))
  offset += bodyLength
  try {
    const result = clientStateDecoder(bodyCopy, 0)
    if (result === undefined || result[1] !== bodyCopy.length) return undefined
    const state = result[0] as NativeState
    assertNoPendingLeafProposals(nativeState(state).unappliedProposals)

    const canonicalBody = encode(clientStateEncoder, nativeState(state))
    if (!equalBytes(canonicalBody, bodyCopy)) {
      return undefined
    }
    if (offset !== encoded.length) return undefined
    if (reservation !== null) {
      if (
        reservation.epoch !== nativeState(state).groupContext.epoch ||
        nativeState(state).secretTree.leafNodes[nativeState(state).privatePath.leafIndex * 2] ==
          null ||
        reservation.generation > ownHandshakeGeneration(nativeState(state))
      )
        return undefined
    }
    return { state: nativeState(state), reservation, recoveryReceipts }
  } catch {
    return undefined
  }
}

export function encodeEnvelope({
  state,
  reservation: heldReservation,
  recoveryReceipts,
}: EngineCheckpoint): Uint8Array {
  if (
    recoveryReceipts.length > 16 ||
    recoveryReceipts.some(
      (receipt, index) =>
        receipt.length !== 32 ||
        recoveryReceipts.slice(0, index).some((held) => equalBytes(held, receipt)),
    )
  )
    throw new RangeError('Invalid recovery receipts')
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
    if (reservation.epoch < nativeState(state).groupContext.epoch) reservation = null
    else if (
      reservation.epoch > nativeState(state).groupContext.epoch ||
      reservation.generation > ownHandshakeGeneration(nativeState(state))
    )
      throw new ClientStateReservationError()
  }
  assertNoPendingLeafProposals(nativeState(state).unappliedProposals)
  const body = encode(clientStateEncoder, nativeState(state))
  if (body.length === 0 || body.length > MAX_BODY_BYTES) {
    throw new RangeError('EngineState payload length must be between 1 and 64,000,000')
  }
  const receiptOffset = reservation == null ? 6 : 6 + RESERVATION_BYTES
  const header =
    receiptOffset + (recoveryReceipts.length === 0 ? 0 : 1 + recoveryReceipts.length * 32)
  const out = new Uint8Array(header + 4 + body.length)
  const view = new DataView(out.buffer)
  out[0] = CLIENT_STATE_VERSION
  view.setUint16(1, ENGINE_ID_TS_MLS)
  view.setUint16(3, ENGINE_FORMAT_TS_MLS_2)
  out[5] = (reservation == null ? 0 : 1) | (recoveryReceipts.length === 0 ? 0 : 2)
  if (reservation != null) {
    view.setBigUint64(6, reservation.epoch)
    view.setUint32(14, reservation.generation)
    out[18] = reservation.consumed ? 1 : 0
  }
  if (recoveryReceipts.length > 0) {
    out[receiptOffset] = recoveryReceipts.length
    for (const [index, receipt] of recoveryReceipts.entries())
      out.set(receipt, receiptOffset + 1 + index * 32)
  }
  view.setUint32(header, body.length)
  out.set(body, header + 4)
  return out
}
export function sanitizeRatchetTree(tree: ReadonlyArray<unknown>): RatchetTree {
  return tree.map((node) => (node == null ? undefined : node)) as RatchetTree
}
