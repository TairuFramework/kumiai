import { fromUTF } from '@sozai/codec'
import { describe, expect, test } from 'vitest'

import { createMemoryBus } from '../src/bus.js'
import { encodeEventFrame } from '../src/event-frame.js'
import { createBroadcastResponder } from '../src/responder.js'
import {
  BROADCAST_VERSION,
  type BroadcastMessage,
  createBroadcastTransport,
  decodeFrame,
  encodeFrame,
} from '../src/transport.js'

const frame = (value: unknown): Uint8Array => fromUTF(JSON.stringify(value))

const malformed: Array<[string, Uint8Array]> = [
  ['not JSON', fromUTF('marker-text')],
  ['wrong UTF-8', new Uint8Array([0x22, 0xff, 0x22])],
  ['null', frame(null)],
  ['a number', frame(7)],
  ['an array', frame([{ v: BROADCAST_VERSION }])],
  ['another version', frame({ v: 'marker-text', payload: { typ: 'event' } })],
  ['no payload', frame({ v: BROADCAST_VERSION })],
  ['a null payload', frame({ v: BROADCAST_VERSION, payload: null })],
  ['an array payload', frame({ v: BROADCAST_VERSION, payload: ['marker-text'] })],
  ['a payload without a type', frame({ v: BROADCAST_VERSION, payload: { prc: 'marker-text' } })],
  ['a procedure of the wrong type', frame({ v: 2, payload: { typ: 'event', prc: 1 } })],
  ['a sender of the wrong type', frame({ v: 2, payload: { typ: 'event' }, senderDID: 1 })],
]

describe('decodeFrame', () => {
  test.each<[string, BroadcastMessage]>([
    ['an event', { payload: { typ: 'event', prc: 'chat/posted', data: { text: 'hi' } } }],
    [
      'a request',
      { payload: { typ: 'ctrl', prc: 'x', data: { kind: 'req', rid: 'r', prm: null } } },
    ],
    ['a sender', { payload: { typ: 'event', prc: 'x' }, senderDID: 'did:key:z1' }],
    ['no procedure and an extra field', { payload: { typ: 'other', extra: [1] } }],
  ])('reads %s that encodeFrame wrote', (_name, message) => {
    expect(decodeFrame(encodeFrame(message))).toEqual(message)
  })

  test('reads a frame that encodeEventFrame wrote', () => {
    expect(decodeFrame(encodeEventFrame({ prc: 'x' }))).toEqual({
      payload: { typ: 'event', prc: 'x', data: {} },
    })
  })

  test.each(malformed)('refuses %s without its text', (_name, bytes) => {
    const error = (() => {
      try {
        decodeFrame(bytes)
      } catch (thrown) {
        return thrown
      }
    })()
    expect(error).toBeInstanceOf(Error)
    expect((error as Error).message).toMatch(/^(Invalid|Unsupported) broadcast frame/)
    expect((error as Error).message).not.toContain('marker-text')
    expect((error as Error).cause).toBeUndefined()
  })
})

test('malformed frames are acknowledged once and do not hold up the next frame', async () => {
  let deliver: ((payload: Uint8Array, ack?: () => void) => void) | undefined
  const transport = createBroadcastTransport({
    topicID: 't',
    bus: {
      publish: async () => {},
      subscribe: ({ onMessage }) => {
        deliver = onMessage
        return () => {}
      },
    },
  })
  let acks = 0
  for (const [, bytes] of malformed) deliver?.(bytes, () => acks++)
  deliver?.(encodeEventFrame({ prc: 'good' }), () => acks++)
  expect((await transport.read()).value).toEqual({
    payload: { typ: 'event', prc: 'good', data: {} },
  })
  await expect.poll(() => acks).toBe(malformed.length + 1)
  await transport.dispose()
})

test('a responder skips control data of the wrong shape and answers the next request', async () => {
  const bus = createMemoryBus()
  const transport = createBroadcastTransport({ topicID: 't', bus })
  const reader = createBroadcastTransport({ topicID: 't', bus })
  const handled: Array<unknown> = []
  const responder = createBroadcastResponder({
    transport,
    from: 'did:key:z1',
    requestHandlers: { x: ({ prm }) => void handled.push(prm) },
  })
  for (const data of [
    null,
    7,
    ['req'],
    { kind: 'req', rid: 1 },
    { kind: 'req', rid: 'r', prm: 'ok' },
  ])
    await bus.publish({
      topicID: 't',
      payload: encodeFrame({ payload: { typ: 'ctrl', prc: 'x', data } }),
    })
  await expect.poll(() => handled).toEqual(['ok'])
  await responder.dispose()
  await transport.dispose()
  await reader.dispose()
})
