export type AdoptionProtocolErrorParams = { message: string; cause?: unknown }
export class AdoptionProtocolError extends Error {
  override name = 'AdoptionProtocolError'
  constructor({ message, cause }: AdoptionProtocolErrorParams) {
    super(message, { cause })
  }
}
export type ControllerMismatchErrorParams = { hubIndex: number; localIndex: number }
export class ControllerMismatchError extends Error {
  override name = 'ControllerMismatchError'
  constructor(params: ControllerMismatchErrorParams) {
    super(
      `Adoption controller mismatch at hub index ${params.hubIndex}, local index ${params.localIndex}`,
    )
  }
}
export type RollbackSuspectedErrorParams = { nodeID: string; epoch: number }
export class RollbackSuspectedError extends Error {
  override name = 'RollbackSuspectedError'
  constructor(params: RollbackSuspectedErrorParams) {
    super(`Adoption rollback suspected at ${params.nodeID}, epoch ${params.epoch}`)
  }
}
