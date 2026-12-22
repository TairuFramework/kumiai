import { DeviceDisposedError } from './errors.js'

export type TaskScope = {
  signal: AbortSignal
  run<T>(work: () => T | Promise<T>): Promise<T>
  close(reason?: unknown): void
  settled(): Promise<Array<unknown>>
}

export function createTaskScope(): TaskScope {
  const controller = new AbortController()
  const running = new Set<Promise<unknown>>()
  const errors: Array<unknown> = []

  return {
    signal: controller.signal,
    run: <T>(work: () => T | Promise<T>): Promise<T> => {
      if (controller.signal.aborted) return Promise.reject(controller.signal.reason)

      let task: Promise<unknown>
      const result = new Promise<T>((resolve) => resolve(work()))
      task = result.then(
        () => {
          running.delete(task)
        },
        (error: unknown) => {
          if (controller.signal.aborted) errors.push(error)
          running.delete(task)
        },
      )
      running.add(task)
      return result
    },
    close: (reason = new DeviceDisposedError()) => controller.abort(reason),
    settled: async () => {
      while (running.size > 0) await Promise.all(running)
      return [...errors]
    },
  }
}
