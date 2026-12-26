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

test.each(['dispose', 'failure', 'removal', 'forget', 'rejoin'] as const)(
  'a %s signal releases the tracked callback before its late rejection',
  async (event) => {
    const calls = createHostCalls()
    const signal = new AbortController()
    const release = Promise.withResolvers<null>()
    const controllers = trackControllers({
      calls,
      signal: signal.signal,
      controllers: { renew: () => release.promise },
    })
    const error = new Error(event)
    const result = expect(controllers?.renew?.(request)).rejects.toBe(error)
    expect(calls.isRunning()).toBe(true)
    signal.abort(error)
    await result
    expect(calls.isRunning()).toBe(false)
    release.reject(new Error('late rejection'))
    await Promise.resolve()
    expect(calls.isRunning()).toBe(false)
  },
)
