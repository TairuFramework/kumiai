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
  let replay: { error: unknown; skip: number } | null = null
  const port: OwnershipContextPort = {
    run(token, fn) {
      const armed = replay
      if (armed !== null && armed.skip-- === 0) {
        replay = null
        throw armed.error
      }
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
    /** Throws from the run after `skip` further runs have passed through. */
    throwOnNextRun(error: unknown, skip = 0): void {
      replay = { error, skip }
    },
    forget(): void {
      rejections.length = 0
    },
  }
}
