import { CodedError } from '@sozai/error'

import { DeviceErrors } from './error-registry.js'

export class SettlementHookError extends CodedError {
  constructor(message: string, options?: ErrorOptions) {
    super(DeviceErrors.params('SETTLEMENT_HOOK_FAILED', { ...options, message }))
    this.name = 'SettlementHookError'
  }
}

export async function settlementHook(run: () => Promise<void> | undefined): Promise<void> {
  try {
    await run()
  } catch (error) {
    throw new SettlementHookError(error instanceof Error ? error.message : String(error), {
      cause: error,
    })
  }
}
