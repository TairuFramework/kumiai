import { HubActivationError } from './errors.js'

export class InstalledProofUnavailableError extends HubActivationError {
  #wait: (signal: AbortSignal) => Promise<void>

  constructor(wait: (signal: AbortSignal) => Promise<void>) {
    super({ phase: 'proof', cause: 'Installed proof is not armed' })
    this.#wait = wait
  }

  wait(signal: AbortSignal): Promise<void> {
    return this.#wait(signal)
  }
}
