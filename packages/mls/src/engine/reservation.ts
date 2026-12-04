import { GroupStateMismatchError } from '../errors.js'
import { nativeState } from './native-state.js'
import type { EngineCheckpoint, EngineState, HandshakeReservation } from './state.js'

export type { HandshakeReservation } from './state.js'

export function ownHandshakeGeneration(state: EngineState): number {
  return (
    nativeState(state).secretTree.leafNodes[nativeState(state).privatePath.leafIndex * 2]?.handshake
      .generation ?? 0
  )
}

export type MergeReservationsParams = {
  epoch: bigint
  durable: EngineCheckpoint
  volatile: EngineCheckpoint
  mergedGeneration: number
}

export function mergeReservations({
  epoch,
  durable,
  volatile,
  mergedGeneration,
}: MergeReservationsParams): HandshakeReservation | undefined {
  let merged: HandshakeReservation | undefined
  for (const { state, reservation } of [durable, volatile]) {
    if (reservation == null || reservation.epoch !== epoch) continue
    if (reservation.generation > ownHandshakeGeneration(nativeState(state))) {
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
