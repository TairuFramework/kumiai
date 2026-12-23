export class SettlementHookError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options)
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
