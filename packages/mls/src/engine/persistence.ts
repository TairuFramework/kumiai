import { equalBytes } from '@sozai/bytes'

import { GroupStateMismatchError } from '../errors.js'
import { mergeReservations, ownHandshakeGeneration } from './reservation.js'
import { mergeReceiveSecretTree } from './secret-tree.js'
import type { EngineCheckpoint } from './state.js'
export function mergeReceiveEngineState(
  target: EngineCheckpoint,
  incoming: EngineCheckpoint,
): void {
  const state = target.state
  const source = incoming.state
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
    durable: target,
    volatile: incoming,
    mergedGeneration: ownHandshakeGeneration({ ...state, secretTree }),
  })
  state.secretTree = secretTree
  target.reservation = reservation ?? null
}
