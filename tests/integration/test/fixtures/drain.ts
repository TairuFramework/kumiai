import { setImmediate } from 'node:timers/promises'
import { vi } from 'vitest'

const wallNow = performance.now.bind(performance)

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
