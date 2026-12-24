import type { GroupHandle } from '../group-handle.js'
import type { EngineCheckpoint, EngineContext } from './state.js'

type HandleInternals = {
  checkpoint(): EngineCheckpoint
  context(): EngineContext
  encryptionPermit(): symbol | undefined
}
export const HANDLE_INTERNALS = new WeakMap<GroupHandle, HandleInternals>()
export function handleInternals(handle: GroupHandle): HandleInternals {
  const internals = HANDLE_INTERNALS.get(handle)
  if (internals == null) throw new Error('Unknown group handle')
  return internals
}
