import { afterEach, expect, test, vi } from 'vitest'

import type { BroadcastBus } from '../src/bus.js'
import { BroadcastClient } from '../src/client.js'
import { createBroadcastTransport } from '../src/transport.js'

afterEach(() => {
  vi.useRealTimers()
})

function wrappingClient() {
  const wrapping = Promise.withResolvers<void>()
  const wrapped = Promise.withResolvers<void>()
  const publish = vi.fn<BroadcastBus['publish']>()
  const wrap = vi.fn(async (bytes: Uint8Array) => {
    wrapping.resolve()
    await wrapped.promise
    return bytes
  })
  const client = new BroadcastClient({
    transport: createBroadcastTransport({
      topicID: 'group-topic',
      bus: { publish, subscribe: () => () => {} },
      wrap,
    }),
  })
  return { client, publish, wrap, wrapping: wrapping.promise, wrapped }
}

const ends = {
  abort: async ({ controller }: { controller: AbortController }) => {
    controller.abort(new Error('Request aborted'))
  },
  timeout: async () => {
    await vi.advanceTimersByTimeAsync(1000)
  },
  dispose: async ({ client }: { client: BroadcastClient }) => {
    void client.dispose()
    await vi.advanceTimersByTimeAsync(0)
  },
}

for (const kind of ['request', 'gather'] as const) {
  test.each(['abort', 'timeout', 'dispose'] as const)(
    `a ${kind} ended by %s while its message is encrypted is not sent`,
    async (end) => {
      vi.useFakeTimers()
      const { client, publish, wrapping, wrapped } = wrappingClient()
      const controller = new AbortController()
      const sending = client[kind]({
        prc: 'chat/double',
        timeoutMs: 1000,
        signal: controller.signal,
      }).then(
        () => 'ended',
        () => 'ended',
      )
      await wrapping
      await ends[end]({ client, controller })
      expect(await sending).toBe('ended')
      wrapped.resolve()
      await client.dispose()
      expect(publish).not.toHaveBeenCalled()
    },
  )
}

test('a request that ends while an earlier message is sent is not encrypted', async () => {
  const { client, publish, wrap, wrapping, wrapped } = wrappingClient()
  const controller = new AbortController()
  const earlier = client.dispatch({ prc: 'chat/changed' })
  await wrapping
  const request = client.request({ prc: 'chat/double', signal: controller.signal })
  controller.abort(new Error('Request aborted'))
  await expect(request).rejects.toThrow('Request aborted')
  wrapped.resolve()
  await earlier
  await client.dispose()
  expect(wrap).toHaveBeenCalledOnce()
  expect(publish).toHaveBeenCalledOnce()
})

test('a pending request is sent once its message is encrypted', async () => {
  const { client, publish, wrapping, wrapped } = wrappingClient()
  const controller = new AbortController()
  const gathering = client.gather({ prc: 'chat/double', signal: controller.signal })
  await wrapping
  wrapped.resolve()
  await vi.waitFor(() => expect(publish).toHaveBeenCalledOnce())
  controller.abort()
  expect(await gathering).toEqual([])
  await client.dispose()
})
