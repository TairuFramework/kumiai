import type { ReadableStreamReadResult } from 'node:stream/web'
import { fromUTF } from '@sozai/codec'
import { describe, expect, test } from 'vitest'

import { createMemoryBus } from '../src/bus.js'
import { type BroadcastMessage, createBroadcastTransport, decodeFrame } from '../src/transport.js'

function makeMessage(prc: string, data: Record<string, unknown>): BroadcastMessage {
  return { payload: { typ: 'event', prc, data } }
}

/** The losing arm of a `Promise.race` against a read: a sentinel, and its own type. */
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

    // Park a read before any message arrives.
    const readPromise = transport.read()

    // Let the microtask queue settle so the read is truly parked.
    await new Promise<void>((resolve) => setTimeout(resolve, 0))

    // dispose() → writer.close() → in the fixed code → readable controller.close()
    await transport.dispose()
    const result = await Promise.race([
      readPromise,
      new Promise<typeof TIMEOUT>((resolve) => setTimeout(() => resolve(TIMEOUT), 500)),
    ])

    // If the readable was never closed, the 500 ms timeout fires first — test failure.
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

    // A normal event write resolves without error.
    await expect(transport.write(makeMessage('ok', {}))).resolves.toBeUndefined()

    await transport.dispose()
  })

  test('a per-message decode failure does not kill the stream', async () => {
    const bus = createMemoryBus()
    const receiver = createBroadcastTransport({ topicID: 'topic-x', bus })

    // Inject raw bytes that cannot be decoded as JSON.
    bus.publish({ topicID: 'topic-x', payload: fromUTF('this-is-not-valid-json{{{{') })

    // Let the microtask queue settle so the failing decode runs and is discarded.
    await new Promise<void>((resolve) => setTimeout(resolve, 0))

    // Now publish a well-formed event — the subscription must still be alive.
    const sender = createBroadcastTransport({ topicID: 'topic-x', bus })
    await sender.write(makeMessage('hello', { n: 1 }))
    const result = await Promise.race([
      receiver.read(),
      new Promise<typeof TIMEOUT>((resolve) => setTimeout(() => resolve(TIMEOUT), 500)),
    ])

    // If the readable was killed, the timeout fires and this assertion fails.
    expect(result).not.toBe(TIMEOUT)
    expect((result as ReadableStreamReadResult<BroadcastMessage>).value).toEqual(
      makeMessage('hello', { n: 1 }),
    )

    await sender.dispose()
    await receiver.dispose()
  })

  test('applies wrap on write and unwrap on read (round-trip)', async () => {
    const bus = createMemoryBus()
    // XOR transform proves the bytes pass through wrap/unwrap, not raw JSON.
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
    // A hand-built v1 frame: the version stamp this build no longer speaks.
    const v1 = fromUTF(JSON.stringify({ payload: { typ: 'event', prc: 'x', data: {} }, v: 1 }))
    expect(() => decodeFrame(v1)).toThrow(/version/i)
  })
})

test('wire metadata cannot override authenticated transit facts', async () => {
  const bus = createMemoryBus()
  let epoch: number | undefined = 7
  const receiver = createBroadcastTransport({
    topicID: 'metadata',
    bus,
    unwrap: (payload) => ({ payload, senderDID: 'alice', epoch }),
  })
  try {
    for (const expected of [7, undefined]) {
      epoch = expected
      await bus.publish({
        topicID: 'metadata',
        payload: fromUTF(
          JSON.stringify({
            v: 2,
            payload: { typ: 'event', prc: 'posted', data: {} },
            senderDID: 'forged',
            epoch: 99,
          }),
        ),
      })
      const message = (await receiver.read()).value
      expect(message).toMatchObject({ senderDID: 'alice' })
      expect((message as { epoch?: number }).epoch).toBe(expected)
    }
  } finally {
    await receiver.dispose()
  }
})
