import type { ReadableStreamReadResult } from 'node:stream/web'
import { fromUTF } from '@sozai/codec'
import { describe, expect, test } from 'vitest'

import { createMemoryBus } from '../src/bus.js'
import { type BroadcastMessage, createBroadcastTransport, decodeFrame } from '../src/transport.js'

function makeMessage(prc: string, data: Record<string, unknown>): BroadcastMessage {
  return { payload: { typ: 'event', prc, data } }
}

const TIMEOUT = 'timeout' as const

describe('createBroadcastTransport', () => {
  test('fans written messages to other transports on the same topic', async () => {
    const bus = createMemoryBus()
    const sender = createBroadcastTransport({ topicID: 'topic-x', bus })
    const receiverA = createBroadcastTransport({ topicID: 'topic-x', bus })
    const receiverB = createBroadcastTransport({ topicID: 'topic-x', bus })

    await sender.write(makeMessage('greet', { hello: 'world' }))

    const a = await receiverA.read()
    const b = await receiverB.read()
    expect(a.value).toEqual(makeMessage('greet', { hello: 'world' }))
    expect(b.value).toEqual(makeMessage('greet', { hello: 'world' }))

    await sender.dispose()
    await receiverA.dispose()
    await receiverB.dispose()
  })

  test('does not deliver across topics', async () => {
    const bus = createMemoryBus()
    const sender = createBroadcastTransport({ topicID: 'topic-x', bus })
    const other = createBroadcastTransport({ topicID: 'topic-y', bus })

    await sender.write(makeMessage('greet', { hello: 'world' }))
    const result = await Promise.race([
      other.read(),
      new Promise((resolve) => setTimeout(() => resolve('timeout'), 50)),
    ])
    expect(result).toBe('timeout')

    await sender.dispose()
    await other.dispose()
  })

  test('dispose() closes the readable so parked reads resolve rather than hang', async () => {
    const bus = createMemoryBus()
    const transport = createBroadcastTransport<BroadcastMessage, BroadcastMessage>({
      topicID: 'topic-dispose',
      bus,
    })

    const readPromise = transport.read()

    await new Promise<void>((resolve) => setTimeout(resolve, 0))

    await transport.dispose()
    const result = await Promise.race([
      readPromise,
      new Promise<typeof TIMEOUT>((resolve) => setTimeout(() => resolve(TIMEOUT), 500)),
    ])

    expect(result).not.toBe(TIMEOUT)
    expect((result as ReadableStreamReadResult<BroadcastMessage>).done).toBe(true)
  })

  test('write() rejects non-event payloads', async () => {
    const bus = createMemoryBus()
    const transport = createBroadcastTransport({ topicID: 'topic-x', bus })

    await expect(
      transport.write({ payload: { typ: 'request', prc: 'x', data: {} } }),
    ).rejects.toThrow(/event/i)

    await transport.dispose()
  })

  test('write() resolves for a normal event payload', async () => {
    const bus = createMemoryBus()
    const transport = createBroadcastTransport({ topicID: 'topic-x', bus })

    await expect(transport.write(makeMessage('ok', {}))).resolves.toBeUndefined()

    await transport.dispose()
  })

  test('a per-message decode failure does not kill the stream', async () => {
    const bus = createMemoryBus()
    const receiver = createBroadcastTransport({ topicID: 'topic-x', bus })

    bus.publish({ topicID: 'topic-x', payload: fromUTF('this-is-not-valid-json{{{{') })

    await new Promise<void>((resolve) => setTimeout(resolve, 0))

    const sender = createBroadcastTransport({ topicID: 'topic-x', bus })
    await sender.write(makeMessage('hello', { n: 1 }))
    const result = await Promise.race([
      receiver.read(),
      new Promise<typeof TIMEOUT>((resolve) => setTimeout(() => resolve(TIMEOUT), 500)),
    ])

    expect(result).not.toBe(TIMEOUT)
    expect((result as ReadableStreamReadResult<BroadcastMessage>).value).toEqual(
      makeMessage('hello', { n: 1 }),
    )

    await sender.dispose()
    await receiver.dispose()
  })

  test('applies wrap on write and unwrap on read (round-trip)', async () => {
    const bus = createMemoryBus()
    const mask = (bytes: Uint8Array) => bytes.map((byte) => byte ^ 0x5a)
    const sender = createBroadcastTransport({ topicID: 't', bus, wrap: mask })
    const receiver = createBroadcastTransport({ topicID: 't', bus, unwrap: mask })

    await sender.write(makeMessage('m', { n: 42 }))
    const got = await receiver.read()
    expect(got.value).toEqual(makeMessage('m', { n: 42 }))

    await sender.dispose()
    await receiver.dispose()
  })

  test('write() accepts a ctrl payload', async () => {
    const bus = createMemoryBus()
    const transport = createBroadcastTransport({ topicID: 'topic-x', bus })

    await expect(
      transport.write({
        payload: { typ: 'ctrl', prc: 'x', data: { kind: 'req', rid: 'r', prm: {} } },
      }),
    ).resolves.toBeUndefined()

    await transport.dispose()
  })

  test('decodeFrame refuses a frame from an older wire version', () => {
    const v1 = fromUTF(JSON.stringify({ payload: { typ: 'event', prc: 'x', data: {} }, v: 1 }))
    expect(() => decodeFrame(v1)).toThrow(/version/i)
  })
})
