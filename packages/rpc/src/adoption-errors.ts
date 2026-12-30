import { CodedError } from '@sozai/error'

import { PeerErrors } from './error-registry.js'

export type AdoptionProtocolErrorParams = { message: string; cause?: unknown }
export class AdoptionProtocolError extends CodedError {
  override name = 'AdoptionProtocolError'
  constructor({ message, cause }: AdoptionProtocolErrorParams) {
    super(PeerErrors.params('ADOPTION_PROTOCOL_INVALID', { message, cause }))
  }
}
export type ControllerMismatchErrorParams = { hubIndex: number; localIndex: number }
export class ControllerMismatchError extends CodedError {
  override name = 'ControllerMismatchError'
  #hubIndex: number
  #localIndex: number

  constructor(params: ControllerMismatchErrorParams) {
    super(
      PeerErrors.params('ADOPTION_CONTROLLER_MISMATCH', {
        message: `Adoption controller mismatch at hub index ${params.hubIndex}, local index ${params.localIndex}`,
      }),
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
export class RollbackSuspectedError extends CodedError {
  override name = 'RollbackSuspectedError'
  #nodeID: string
  #epoch: number

  constructor(params: RollbackSuspectedErrorParams) {
    super(
      PeerErrors.params('ADOPTION_ROLLBACK_SUSPECTED', {
        message: `Adoption rollback suspected at ${params.nodeID}, epoch ${params.epoch}`,
      }),
    )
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
export class AdoptionSignerError extends CodedError {
  override name = 'AdoptionSignerError'
  constructor({ cause }: AdoptionSignerErrorParams) {
    super(
      PeerErrors.params('ADOPTION_SIGNER_INVALID', {
        message: 'Invalid adoption signer result',
        cause,
      }),
    )
  }
}
