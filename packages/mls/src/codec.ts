import type { ClientState as MLSClientState, RatchetTree } from 'ts-mls'

import { decodeEnvelope, encodeEnvelope } from './engine/codec.js'
import type { HandshakeReservation } from './engine/state.js'

/** Local reservation evidence travels with every durable MLS checkpoint. */
export type ClientState = MLSClientState & {
  handshakeReservation?: HandshakeReservation
}

export function encodeClientState(state: ClientState): Uint8Array {
  return encodeEnvelope(state)
}

export function decodeClientState(encoded: Uint8Array): ClientState | undefined {
  return decodeEnvelope(encoded)
}

export function sanitizeRatchetTree(tree: ReadonlyArray<unknown>): RatchetTree {
  return tree.map((node) => (node == null ? undefined : node)) as RatchetTree
}
