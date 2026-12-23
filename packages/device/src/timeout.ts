import { onAbort, raceSignal, ScheduledTimeout } from '@sozai/async'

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
