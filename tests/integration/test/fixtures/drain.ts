import { setImmediate } from 'node:timers/promises'
import { vi } from 'vitest'

// Bound at import, before a test fakes `performance`, so the bound below stays wall-clock.
const wallNow = performance.now.bind(performance)

/** Bounded below the 10 s integration test timeout so a missing event names what was awaited. */
export async function drainUntil(
  done: () => boolean | Promise<boolean>,
  description: string,
  timeoutMs = 8000,
) {
  const startedAt = wallNow()
  while (!(await done())) {
    if (wallNow() - startedAt >= timeoutMs) {
      throw new Error(`Timed out waiting for ${description} after ${timeoutMs}ms`)
    }
    await vi.advanceTimersByTimeAsync(0)
    await setImmediate()
  }
}
