import { vi } from 'vitest'

const nextTurn = globalThis.setImmediate

export async function turns(count = 1): Promise<void> {
  for (let index = 0; index < count; index++) await new Promise((resolve) => nextTurn(resolve))
}

export async function until(check: () => boolean): Promise<void> {
  for (let index = 0; index < 5000; index++) {
    if (check()) return
    await turns()
  }
  throw new Error('The expected state was not reached')
}

export function useFakeClock(): void {
  vi.useFakeTimers({
    toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'performance'],
  })
}

export async function pass(ms: number): Promise<void> {
  await turns(3)
  await vi.advanceTimersByTimeAsync(ms)
  await turns(3)
}
