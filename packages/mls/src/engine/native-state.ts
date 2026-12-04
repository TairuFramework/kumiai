import type { ClientState, MlsContext } from 'ts-mls'

import type { EngineContext, EngineState } from './state.js'
export type NativeState = ClientState & EngineState
export type NativeContext = MlsContext & EngineContext
export function nativeState(state: EngineState): NativeState {
  return state as NativeState
}
export function nativeContext(context: EngineContext): NativeContext {
  return context as NativeContext
}
