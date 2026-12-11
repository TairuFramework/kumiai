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
  #hubIndex: number
  #localIndex: number

  constructor(params: ControllerMismatchErrorParams) {
    super(
      `Adoption controller mismatch at hub index ${params.hubIndex}, local index ${params.localIndex}`,
    )
    this.#hubIndex = params.hubIndex
    this.#localIndex = params.localIndex
  }

  get hubIndex(): number {
    return this.#hubIndex
  }

  get localIndex(): number {
    return this.#localIndex
  }
}
export type RollbackSuspectedErrorParams = { nodeID: string; epoch: number }
export class RollbackSuspectedError extends Error {
  override name = 'RollbackSuspectedError'
  #nodeID: string
  #epoch: number

  constructor(params: RollbackSuspectedErrorParams) {
    super(`Adoption rollback suspected at ${params.nodeID}, epoch ${params.epoch}`)
    this.#nodeID = params.nodeID
    this.#epoch = params.epoch
  }

  get nodeID(): string {
    return this.#nodeID
  }

  get epoch(): number {
    return this.#epoch
  }
}

export type AdoptionSignerErrorParams = { cause: unknown }
export class AdoptionSignerError extends Error {
  override name = 'AdoptionSignerError'
  constructor({ cause }: AdoptionSignerErrorParams) {
    super('Invalid adoption signer result', { cause })
  }
}
