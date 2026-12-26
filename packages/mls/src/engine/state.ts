declare const stateBrand: unique symbol
declare const contextBrand: unique symbol
export type EngineState = { [stateBrand]: true }
export type EngineContext = { [contextBrand]: true }
export type EngineCheckpoint = {
  state: EngineState
  reservation: HandshakeReservation | null
  recoveryReceipts: Array<Uint8Array>
}

export type HandshakeReservation = {
  epoch: bigint
  generation: number
  consumed: boolean
}
