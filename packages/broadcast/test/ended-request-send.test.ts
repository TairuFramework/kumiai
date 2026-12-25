import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import type { BroadcastBus } from '../src/bus.js'
import { BroadcastClient } from '../src/client.js'
import { createBroadcastTransport, decodeFrame } from '../src/transport.js'

afterEach(() => {
  vi.useRealTimers()
})

function wrappingClient(getRandomID = createRuntime().getRandomID) {
  const wrapping = Promise.withResolvers<void>()
  const wrapped = Promise.withResolvers<void>()
  const publish = vi.fn<BroadcastBus['publish']>()
  const wrap = vi.fn(async (bytes: Uint8Array) => {
    wrapping.resolve()
    await wrapped.promise
    return bytes
  })
  const client = new BroadcastClient({
    runtime: createRuntime({ getRandomID }),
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

test.each(['request', 'gather'] as const)(
  'a %s that ended is not sent when a new one takes the same ID',
  async (kind) => {
    const { client, publish, wrapping, wrapped } = wrappingClient(() => 'same')
    const first = new AbortController()
    const second = new AbortController()
    const settled = (promise: Promise<unknown>) => promise.catch(() => {})
    const ended = settled(client[kind]({ prc: 'chat/first', signal: first.signal }))
    await wrapping
    first.abort(new Error('Request aborted'))
    await ended
    const current = settled(client[kind]({ prc: 'chat/second', signal: second.signal }))
    wrapped.resolve()
    await vi.waitFor(() => expect(publish).toHaveBeenCalled())
    second.abort(new Error('Request aborted'))
    await current
    await client.dispose()
    expect(publish.mock.calls.map(([{ payload }]) => decodeFrame(payload).payload.prc)).toEqual([
      'chat/second',
    ])
  },
)

test('a failed send of an ended request leaves the new one with its ID pending', async () => {
  const { client, publish, wrap, wrapped } = wrappingClient(() => 'same')
  const failing = Promise.withResolvers<Uint8Array>()
  wrap.mockImplementationOnce(() => failing.promise)
  const first = new AbortController()
  const ended = expect(client.request({ prc: 'chat/first', signal: first.signal })).rejects.toThrow(
    'First aborted',
  )
  await vi.waitFor(() => expect(wrap).toHaveBeenCalledOnce())
  first.abort(new Error('First aborted'))
  await ended
  const current = client.request({ prc: 'chat/second' })
  const rejected = expect(current).rejects.toThrow('BroadcastClient disposed')
  failing.reject(new Error('Encryption failed'))
  wrapped.resolve()
  await vi.waitFor(() => expect(publish).toHaveBeenCalledOnce())
  await client.dispose()
  await rejected
})
