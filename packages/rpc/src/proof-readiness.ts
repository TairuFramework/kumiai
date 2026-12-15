import { HubActivationError } from './errors.js'

export class InstalledProofUnavailableError extends HubActivationError {
  #wait: (signal: AbortSignal) => Promise<void>

  constructor(
    wait: (signal: AbortSignal) => Promise<void>,
    cause = 'Installed proof is not armed',
  ) {
    super({ phase: 'proof', cause })
    this.#wait = wait
  }

  wait(signal: AbortSignal): Promise<void> {
    return this.#wait(signal)
  }
}
