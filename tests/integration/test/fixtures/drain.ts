import { setImmediate } from 'node:timers/promises'
import { vi } from 'vitest'

const wallNow = performance.now.bind(performance)

export type DrainUntilParams = {
  done: () => boolean | Promise<boolean>
  description: string
  timeoutMs?: number
}

export async function drainUntil({ done, description, timeoutMs = 8000 }: DrainUntilParams) {
  const startedAt = wallNow()
  while (!(await done())) {
    if (wallNow() - startedAt >= timeoutMs) {
      throw new Error(`Timed out waiting for ${description} after ${timeoutMs}ms`)
    }
    await vi.advanceTimersByTimeAsync(0)
    await setImmediate()
  }
}
