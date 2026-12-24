import { HubActivationError } from './errors.js'

export type InstalledProofUnavailableParams = {
  wait: (signal: AbortSignal) => Promise<void>
  isPending: () => boolean
  cause?: string
}

export class InstalledProofUnavailableError extends HubActivationError {
  #wait: (signal: AbortSignal) => Promise<void>
  #isPending: () => boolean

  constructor({
    wait,
    isPending,
    cause = 'Installed proof is not armed',
  }: InstalledProofUnavailableParams) {
    super({ phase: 'proof', cause })
    this.#wait = wait
    this.#isPending = isPending
  }

  isPending(): boolean {
    return this.#isPending()
  }

  wait(signal: AbortSignal): Promise<void> {
    return this.#wait(signal)
  }
}
