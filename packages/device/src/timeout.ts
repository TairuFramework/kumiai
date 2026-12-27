import { MAX_DELAY_MS, onAbort, raceSignal, ScheduledTimeout } from '@sozai/async'

import { DeviceErrors } from './error-registry.js'

export const HUB_REQUEST_TIMEOUT_MS = 120_000

export function checkRequestTimeout(value: number | undefined): void {
  if (value === undefined || (value > 0 && value <= MAX_DELAY_MS)) return
  throw DeviceErrors.create('HUB_TIMEOUT_INVALID', {
    message: `requestTimeoutMs must be above 0 and at most ${MAX_DELAY_MS}`,
  })
}

type WithTimeoutParams<T> = {
  work: Promise<T>
  delay: number
  signal?: AbortSignal
  error(): unknown
}

export async function withTimeout<T>({
  work,
  delay,
  signal,
  error,
}: WithTimeoutParams<T>): Promise<T> {
  const timeout = ScheduledTimeout.in(delay)
  const controller = new AbortController()
  const stop = onAbort(timeout.signal, () => controller.abort(error()))
  try {
    const pending = raceSignal(work, controller.signal)
    return await (signal == null ? pending : raceSignal(pending, signal))
  } finally {
    timeout.cancel()
    stop()
  }
}
