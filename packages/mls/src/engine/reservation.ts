import type { ClientState } from '../codec.js'
import { GroupStateMismatchError } from '../errors.js'
import type { HandshakeReservation } from './state.js'

export type { HandshakeReservation } from './state.js'

export function ownHandshakeGeneration(state: ClientState): number {
  return state.secretTree.leafNodes[state.privatePath.leafIndex * 2]?.handshake.generation ?? 0
}

export type MergeReservationsParams = {
  epoch: bigint
  durable: ClientState
  volatile: ClientState
  mergedGeneration: number
}

export function mergeReservations({
  epoch,
  durable,
  volatile,
  mergedGeneration,
}: MergeReservationsParams): HandshakeReservation | undefined {
  let merged: HandshakeReservation | undefined
  for (const state of [durable, volatile]) {
    const reservation = state.handshakeReservation
    if (reservation == null || reservation.epoch !== epoch) continue
    if (reservation.generation > ownHandshakeGeneration(state)) {
      throw new GroupStateMismatchError('reservation')
    }
    if (merged == null || reservation.generation > merged.generation) {
      merged = { ...reservation }
    } else if (reservation.generation === merged.generation) {
      merged.consumed = merged.consumed || reservation.consumed
    }
  }
  return merged != null && merged.generation < mergedGeneration ? undefined : merged
}
