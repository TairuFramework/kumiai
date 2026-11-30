import { setImmediate } from 'node:timers/promises'
import { onTestFinished, vi } from 'vitest'

import { createRecoveryClock } from '../../src/testing.js'

/** Keep transport and reply jitter live; deadlines advance only when the test asks. */
export function controlRecoveryClock(replyDelayMs = 0) {
  const clock = createRecoveryClock({
    replyDelayMs,
    install: () => {
      vi.useFakeTimers({
        toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
        shouldClearNativeTimers: true,
      })
    },
    restore: () => {
      vi.useRealTimers()
    },
    advance: async (ms) => {
      await vi.advanceTimersByTimeAsync(ms)
    },
    interceptTimeout: (schedule) => {
      const timeout = vi.spyOn(globalThis, 'setTimeout').mockImplementation(schedule)
      return () => {
        timeout.mockRestore()
      }
    },
  })
  onTestFinished(() => {
    clock.dispose()
  })
}

/**
 * Drain protocol work without spending deadline time. `performance` stays real because
 * controlRecoveryClock does not fake it.
 */
export async function drainUntil(
  done: () => boolean | Promise<boolean>,
  description: string,
  timeoutMs = 20_000,
) {
  const startedAt = performance.now()
  while (!(await done())) {
    if (performance.now() - startedAt >= timeoutMs) {
      throw new Error(`Timed out waiting for ${description} after ${timeoutMs}ms`)
    }
    await vi.advanceTimersByTimeAsync(0)
    await setImmediate()
  }
}
