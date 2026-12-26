import { expect, test } from 'vitest'

import { createHostCalls, trackControllers } from '../src/host-calls.js'

const request = {
  groupID: 'group',
  controllerID: 'controller',
  current: { id: 'controller', head: { sequence: 0, digest: 'head' } },
  recorded: { head: null, generation: 0 },
}

test.each([false, true])(
  'a recovery renewal callback is tracked until it ends: throws=%s',
  async (throws) => {
    const calls = createHostCalls()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const error = new Error('app unavailable')
    const controllers = trackControllers({
      calls,
      controllers: {
        renew: async () => {
          entered.resolve()
          await release.promise
          if (throws) throw error
          return null
        },
      },
    })
    const result = controllers?.renew?.(request)
    await entered.promise
    expect(calls.isRunning()).toBe(true)
    release.resolve()
    if (throws) await expect(result).rejects.toBe(error)
    else expect(await result).toBeNull()
    expect(calls.isRunning()).toBe(false)
  },
)
