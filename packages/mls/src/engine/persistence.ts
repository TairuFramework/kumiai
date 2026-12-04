import { equalBytes } from '@sozai/bytes'

import type { ClientState } from '../codec.js'
import { GroupStateMismatchError } from '../errors.js'
import { mergeReceiveSecretTree } from '../secret-tree.js'
import { mergeReservations, ownHandshakeGeneration } from './reservation.js'
export function mergeReceiveEngineState(state: ClientState, source: ClientState): void {
  if (!equalBytes(state.groupContext.groupId, source.groupContext.groupId)) {
    throw new GroupStateMismatchError('groupID')
  }
  if (state.groupContext.epoch !== source.groupContext.epoch) {
    throw new GroupStateMismatchError('epoch')
  }
  if (!equalBytes(state.groupContext.treeHash, source.groupContext.treeHash)) {
    throw new GroupStateMismatchError('treeHash')
  }
  if (state.privatePath.leafIndex !== source.privatePath.leafIndex) {
    throw new GroupStateMismatchError('leafIndex')
  }
  const secretTree = mergeReceiveSecretTree({ target: state.secretTree, source: source.secretTree })
  const reservation = mergeReservations({
    epoch: state.groupContext.epoch,
    durable: state,
    volatile: source,
    mergedGeneration: ownHandshakeGeneration({ ...state, secretTree }),
  })
  state.secretTree = secretTree
  if (reservation === undefined) delete state.handshakeReservation
  else state.handshakeReservation = reservation
}
