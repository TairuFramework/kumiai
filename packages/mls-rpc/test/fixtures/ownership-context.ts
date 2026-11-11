import { AsyncLocalStorage } from 'node:async_hooks'

import type { OwnershipContextPort } from '../../src/persistence-types.js'

export function createAsyncLocalOwnershipContext(): OwnershipContextPort {
  const context = new AsyncLocalStorage<object>()
  return {
    run: (token, fn) => context.run(token, fn),
    get: () => context.getStore(),
  }
}

export const openedDeliveryContext = createAsyncLocalOwnershipContext()

/** A host boundary that keeps every rejection it sees and can throw one from a later call. */
export function createRetainingOwnershipContext() {
  const inner = createAsyncLocalOwnershipContext()
  const rejections: Array<unknown> = []
  let replay: { error: unknown } | null = null
  const port: OwnershipContextPort = {
    run(token, fn) {
      const armed = replay
      replay = null
      if (armed !== null) throw armed.error
      const result = inner.run(token, fn)
      if (result instanceof Promise)
        result.then(undefined, (error: unknown) => {
          rejections.push(error)
        })
      return result
    },
    get: inner.get,
  }
  return {
    port,
    /** The first retained rejection whose class has this (module-internal) name. */
    retained(name: string): unknown {
      const found = rejections.find(
        (error) => error instanceof Error && error.constructor.name === name,
      )
      if (found === undefined) throw new Error(`No retained ${name}`)
      return found
    },
    throwOnNextRun(error: unknown): void {
      replay = { error }
    },
  }
}
