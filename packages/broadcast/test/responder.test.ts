import { fromUTF } from '@sozai/codec'
import { EventEmitter } from '@sozai/event'
import { createRuntime } from '@sozai/runtime'
import { describe, expect, test, vi } from 'vitest'

import { createMemoryBus } from '../src/bus.js'
import { BroadcastClient } from '../src/client.js'
import { createBroadcastResponder, suppressible } from '../src/responder.js'
import { createBroadcastTransport, encodeFrame } from '../src/transport.js'

const TOPIC = 'group-topic'

describe('createBroadcastResponder', () => {
  test('answers a request from the client', async () => {
    const bus = createMemoryBus()
    const responder = createBroadcastResponder({
      transport: createBroadcastTransport({ topicID: TOPIC, bus }),
      from: 'peer-1',
      requestHandlers: { add: ({ prm }) => (prm as { n: number }).n + 1 },
    })
    const client = new BroadcastClient({
      transport: createBroadcastTransport({ topicID: TOPIC, bus }),
    })

    const result = await client.request({ prc: 'add', prm: { n: 41 }, timeoutMs: 1000 })
    expect(result).toBe(42)

    await client.dispose()
    await responder.dispose()
  })

  test('reports a thrown handler error as an error reply', async () => {
    const bus = createMemoryBus()
    const responder = createBroadcastResponder({
      transport: createBroadcastTransport({ topicID: TOPIC, bus }),
      from: 'peer-1',
      requestHandlers: {
        boom: () => {
          throw new Error('kaboom')
        },
      },
    })
    const client = new BroadcastClient({
      transport: createBroadcastTransport({ topicID: TOPIC, bus }),
    })

    await expect(
      client.request({ prc: 'boom', prm: {}, errorThreshold: 1, timeoutMs: 1000 }),
    ).rejects.toThrow(/error/i)

    await client.dispose()
    await responder.dispose()
  })

  test('keeps answering valid requests after a malformed inbound message', async () => {
    const bus = createMemoryBus()
    const responder = createBroadcastResponder({
      transport: createBroadcastTransport({ topicID: TOPIC, bus }),
      from: 'peer-1',
      requestHandlers: { ping: () => 'pong' },
    })
    const client = new BroadcastClient({
      transport: createBroadcastTransport({ topicID: TOPIC, bus }),
    })

    bus.publish({ topicID: TOPIC, payload: fromUTF('not-valid-json{{{{') })

    await new Promise<void>((resolve) => setTimeout(resolve, 0))

    const result = await client.request({ prc: 'ping', prm: {}, timeoutMs: 1000 })
    expect(result).toBe('pong')

    await client.dispose()
    await responder.dispose()
  })

  test('answers only the procedures that it was given', async () => {
    const bus = createMemoryBus()
    const responder = createBroadcastResponder({
      transport: createBroadcastTransport({ topicID: TOPIC, bus }),
      from: 'peer-1',
      requestHandlers: { ping: () => 'pong' },
    })
    const listener = createBroadcastTransport({ topicID: TOPIC, bus })
    const sender = createBroadcastTransport({ topicID: TOPIC, bus })
    for (const prc of ['constructor', 'toString', '__proto__', 'ping'])
      await sender.write({
        payload: { typ: 'ctrl', prc, data: { kind: 'req', rid: `to-${prc}`, prm: {} } },
      })

    const replies: Array<unknown> = []
    for await (const { payload } of listener) {
      const { data } = payload
      if (typeof data !== 'object' || data === null || !('kind' in data) || data.kind !== 'res')
        continue
      replies.push(data)
      if ('rid' in data && data.rid === 'to-ping') break
    }
    expect(replies).toEqual([{ kind: 'res', rid: 'to-ping', ok: 'pong' }])

    await sender.dispose()
    await listener.dispose()
    await responder.dispose()
  })

  test('suppressible: a slow responder stays silent once it sees another reply', async () => {
    const bus = createMemoryBus()
    const fast = createBroadcastResponder({
      transport: createBroadcastTransport({ topicID: TOPIC, bus }),
      from: 'peer-1',
      requestHandlers: { catchup: suppressible({ handler: () => 'answer', jitterMs: 100 }) },
      getJitterMs: () => 0,
    })
    const slowHandler = vi.fn(() => 'answer')
    const slow = createBroadcastResponder({
      transport: createBroadcastTransport({ topicID: TOPIC, bus }),
      from: 'peer-2',
      requestHandlers: { catchup: suppressible({ handler: slowHandler, jitterMs: 100 }) },
      getJitterMs: () => 50,
    })
    const client = new BroadcastClient({
      transport: createBroadcastTransport({ topicID: TOPIC, bus }),
    })

    const result = await client.request({ prc: 'catchup', prm: {}, timeoutMs: 200 })
    expect(result).toBe('answer')
    expect(slowHandler).not.toHaveBeenCalled()

    await client.dispose()
    await fast.dispose()
    await slow.dispose()
  })

  test('suppressible: a fast erroring responder does not suppress a slower successful one', async () => {
    const bus = createMemoryBus()
    const failing = createBroadcastResponder({
      transport: createBroadcastTransport({ topicID: TOPIC, bus }),
      from: 'peer-1',
      requestHandlers: {
        ask: suppressible({
          handler: () => {
            throw new Error('nope')
          },
          jitterMs: 100,
        }),
      },
      getJitterMs: () => 0,
    })
    const healthy = createBroadcastResponder({
      transport: createBroadcastTransport({ topicID: TOPIC, bus }),
      from: 'peer-2',
      requestHandlers: { ask: suppressible({ handler: () => 'ok', jitterMs: 100 }) },
      getJitterMs: () => 50,
    })
    const client = new BroadcastClient({
      transport: createBroadcastTransport({ topicID: TOPIC, bus }),
    })

    const result = await client.request({ prc: 'ask', prm: {}, timeoutMs: 500 })
    expect(result).toBe('ok')

    await client.dispose()
    await failing.dispose()
    await healthy.dispose()
  })

  test('an observed error reply does not suppress this responder', async () => {
    const bus = createMemoryBus()
    const rid = 'fixed-rid'
    const responder = createBroadcastResponder({
      transport: createBroadcastTransport({ topicID: TOPIC, bus }),
      from: 'peer-1',
      requestHandlers: { ping: suppressible({ handler: () => 'pong', jitterMs: 0 }) },
      getJitterMs: () => 0,
    })
    bus.publish({
      topicID: TOPIC,
      payload: encodeFrame({
        payload: { typ: 'ctrl', prc: 'ping', data: { kind: 'res', rid, err: 'boom' } },
      }),
    })
    const client = new BroadcastClient({
      transport: createBroadcastTransport({ topicID: TOPIC, bus }),
      runtime: createRuntime({ getRandomID: () => rid }),
    })

    const result = await client.request({ prc: 'ping', prm: {}, timeoutMs: 500 })
    expect(result).toBe('pong')

    await client.dispose()
    await responder.dispose()
  })

  test('dispatches a fire-and-forget event to the events emitter', async () => {
    const bus = createMemoryBus()
    const events = new EventEmitter<{ note: { data: unknown; senderDID?: string } }>()
    const received: Array<{ data: unknown; senderDID?: string }> = []
    events.on('note', (e) => {
      received.push(e)
    })
    const responder = createBroadcastResponder({
      transport: createBroadcastTransport({ topicID: TOPIC, bus }),
      from: 'peer-1',
      requestHandlers: {},
      events,
    })
    const client = new BroadcastClient({
      transport: createBroadcastTransport({ topicID: TOPIC, bus }),
    })

    await client.dispatch({ prc: 'note', data: { hello: 'world' } })
    await new Promise<void>((resolve) => setTimeout(resolve, 10))

    expect(received).toHaveLength(1)
    expect(received[0]?.data).toEqual({ hello: 'world' })

    await client.dispose()
    await responder.dispose()
  })

  test('delivers an app event whose data is shaped like a control frame', async () => {
    const bus = createMemoryBus()
    const events = new EventEmitter<{ note: { data: unknown; senderDID?: string } }>()
    const received: Array<{ data: unknown; senderDID?: string }> = []
    events.on('note', (e) => {
      received.push(e)
    })
    const responder = createBroadcastResponder({
      transport: createBroadcastTransport({ topicID: TOPIC, bus }),
      from: 'peer-1',
      requestHandlers: {},
      events,
    })

    bus.publish({
      topicID: TOPIC,
      payload: encodeFrame({
        payload: { typ: 'event', prc: 'note', data: { kind: 'req', rid: 'x', hello: 'world' } },
      }),
    })
    await new Promise<void>((resolve) => setTimeout(resolve, 10))

    expect(received).toHaveLength(1)
    expect(received[0]?.data).toEqual({ kind: 'req', rid: 'x', hello: 'world' })

    await responder.dispose()
  })

  test('drops a malformed ctrl frame instead of forwarding it to events', async () => {
    const bus = createMemoryBus()
    const events = new EventEmitter<{ note: { data: unknown; senderDID?: string } }>()
    const received: Array<{ data: unknown; senderDID?: string }> = []
    events.on('note', (e) => {
      received.push(e)
    })
    const responder = createBroadcastResponder({
      transport: createBroadcastTransport({ topicID: TOPIC, bus }),
      from: 'peer-1',
      requestHandlers: {},
      events,
    })

    bus.publish({
      topicID: TOPIC,
      payload: encodeFrame({
        payload: { typ: 'ctrl', prc: 'note', data: { kind: 'req', rid: 123, prm: {} } },
      }),
    })
    await new Promise<void>((resolve) => setTimeout(resolve, 10))

    expect(received).toHaveLength(0)

    await responder.dispose()
  })

  test('aborts an in-flight request handler on dispose', async () => {
    const bus = createMemoryBus()
    let capturedSignal: AbortSignal | undefined
    let release: () => void = () => {}
    const started = new Promise<void>((resolve) => {
      release = resolve
    })
    const responder = createBroadcastResponder({
      transport: createBroadcastTransport({ topicID: TOPIC, bus }),
      from: 'peer-1',
      requestHandlers: {
        slow: ({ context }) => {
          capturedSignal = context?.signal
          release()
          return new Promise((resolve) => {
            context?.signal?.addEventListener('abort', () => resolve('aborted'), { once: true })
          })
        },
      },
    })
    const client = new BroadcastClient({
      transport: createBroadcastTransport({ topicID: TOPIC, bus }),
    })

    void client.request({ prc: 'slow', prm: {}, timeoutMs: 1000 }).catch(() => {})
    await started
    expect(capturedSignal?.aborted).toBe(false)

    await responder.dispose()
    expect(capturedSignal?.aborted).toBe(true)

    await client.dispose()
  })

  test('does not register a stray suppress timer or write when a handler resolves on abort after dispose', async () => {
    const bus = createMemoryBus()
    let release: () => void = () => {}
    const started = new Promise<void>((resolve) => {
      release = resolve
    })
    const responder = createBroadcastResponder({
      transport: createBroadcastTransport({ topicID: TOPIC, bus }),
      from: 'peer-1',
      requestHandlers: {
        slow: ({ context }) => {
          release()
          return new Promise((resolve) => {
            context?.signal?.addEventListener('abort', () => resolve('aborted'), { once: true })
          })
        },
      },
    })
    const client = new BroadcastClient({
      transport: createBroadcastTransport({ topicID: TOPIC, bus }),
    })

    void client.request({ prc: 'slow', prm: {}, timeoutMs: 1000 }).catch(() => {})
    await started

    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout')
    await responder.dispose()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()

    const registeredSuppressTimer = setTimeoutSpy.mock.calls.some(([, ms]) => ms === 30_000)
    expect(registeredSuppressTimer).toBe(false)
    setTimeoutSpy.mockRestore()

    await client.dispose()
  })
})
