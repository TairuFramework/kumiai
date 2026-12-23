export type TunnelMessageErrorCode =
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

export class TunnelMessageError extends Error {
  #code: TunnelMessageErrorCode

  constructor(code: TunnelMessageErrorCode, options?: ErrorOptions) {
    super(`Tunnel message refused: ${code}`, options)
    this.name = 'TunnelMessageError'
    this.#code = code
  }

  get code(): TunnelMessageErrorCode {
    return this.#code
  }
}

export class TunnelEpochChangedError extends Error {
  constructor() {
    super('The group is not at the epoch of this tunnel attempt')
    this.name = 'TunnelEpochChangedError'
  }

  get code(): 'TUNNEL_EPOCH_CHANGED' {
    return 'TUNNEL_EPOCH_CHANGED'
  }
}

export class TunnelDisposedError extends Error {
  constructor() {
    super('Tunnel keys are disposed')
    this.name = 'TunnelDisposedError'
  }

  get code(): 'TUNNEL_DISPOSED' {
    return 'TUNNEL_DISPOSED'
  }
}
