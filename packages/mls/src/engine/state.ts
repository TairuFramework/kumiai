import type { ClientState, MlsContext } from 'ts-mls'

declare const stateBrand: unique symbol
declare const contextBrand: unique symbol
export type EngineState = ClientState & { [stateBrand]: true }
export type EngineContext = MlsContext & { [contextBrand]: true }
export type EngineCheckpoint = { state: EngineState; reservation: HandshakeReservation | null }

export type HandshakeReservation = {
  epoch: bigint
  generation: number
  consumed: boolean
}
