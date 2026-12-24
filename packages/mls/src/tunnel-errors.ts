import { CodedError } from '@sozai/error'

import { MLSErrors } from './error-registry.js'

export type TunnelMessageErrorReason =
  | 'size'
  | 'format'
  | 'epoch'
  | 'seal'
  | 'sender'
  | 'recipient'
  | 'kem'
  | 'signature'
  | 'lapsed'
  | 'mismatch'

export class TunnelMessageError extends CodedError {
  #detail: TunnelMessageErrorReason

  constructor(reason: TunnelMessageErrorReason, options?: ErrorOptions) {
    super(
      MLSErrors.params('TUNNEL_MESSAGE_INVALID', {
        ...options,
        message: `Tunnel message refused: ${reason}`,
        data: { detail: reason },
      }),
    )
    this.name = 'TunnelMessageError'
    this.#detail = reason
  }

  get detail(): TunnelMessageErrorReason {
    return this.#detail
  }
}

export class TunnelEpochChangedError extends CodedError {
  constructor() {
    super(
      MLSErrors.params('TUNNEL_EPOCH_CHANGED', {
        message: 'The group is not at the epoch of this tunnel attempt',
      }),
    )
    this.name = 'TunnelEpochChangedError'
  }
}

export class TunnelDisposedError extends CodedError {
  constructor() {
    super(MLSErrors.params('TUNNEL_DISPOSED', { message: 'Tunnel keys are disposed' }))
    this.name = 'TunnelDisposedError'
  }
}
