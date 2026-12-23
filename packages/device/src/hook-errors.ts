import { CodedError, hasCategory } from '@sozai/error'

import { DeviceErrors } from './error-registry.js'

export class SettlementHookError extends CodedError {
  constructor(message: string, options?: ErrorOptions) {
    super(DeviceErrors.params('SETTLEMENT_HOOK_FAILED', { ...options, message }))
    this.name = 'SettlementHookError'
  }
}

export async function settlementWrite<TValue>(write: () => Promise<TValue>): Promise<TValue> {
  try {
    return await write()
  } catch (error) {
    if (!hasCategory(error, 'outcomeUnknown')) throw error
    throw DeviceErrors.create('SETTLEMENT_WRITE_INTERRUPTED', {
      message: 'A settlement write may have been applied',
      cause: error,
    })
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
