import { equalBytes } from '@sozai/bytes'

import { GroupStateMismatchError } from '../errors.js'
import { type NativeState, nativeState } from './native-state.js'
import { mergeReservations, ownHandshakeGeneration } from './reservation.js'
import { mergeReceiveSecretTree } from './secret-tree.js'
import type { EngineCheckpoint } from './state.js'
export function mergeReceiveEngineState(
  target: EngineCheckpoint,
  incoming: EngineCheckpoint,
): void {
  const state = nativeState(target.state)
  const source = nativeState(incoming.state)
  if (
    !equalBytes(nativeState(state).groupContext.groupId, nativeState(source).groupContext.groupId)
  ) {
    throw new GroupStateMismatchError('groupID')
  }
  if (nativeState(state).groupContext.epoch !== nativeState(source).groupContext.epoch) {
    throw new GroupStateMismatchError('epoch')
  }
  if (
    !equalBytes(nativeState(state).groupContext.treeHash, nativeState(source).groupContext.treeHash)
  ) {
    throw new GroupStateMismatchError('treeHash')
  }
  if (nativeState(state).privatePath.leafIndex !== nativeState(source).privatePath.leafIndex) {
    throw new GroupStateMismatchError('leafIndex')
  }
  const secretTree = mergeReceiveSecretTree({
    target: nativeState(state).secretTree,
    source: nativeState(source).secretTree,
  })
  const reservation = mergeReservations({
    epoch: nativeState(state).groupContext.epoch,
    durable: target,
    volatile: incoming,
    mergedGeneration: ownHandshakeGeneration({ ...nativeState(state), secretTree } as NativeState),
  })
  nativeState(state).secretTree = secretTree
  target.reservation = reservation ?? null
}
