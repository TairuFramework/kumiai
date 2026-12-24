import { expect, test } from 'vitest'

import {
  createTunnelFrameWindow,
  decodeTunnelContent,
  encodeEmptyFrame,
  encodeEndFrame,
  encodeTunnelMessage,
} from '../src/tunnel-frames.js'
import { WAITING_FRAME_BYTES, WAITING_FRAMES } from '../src/tunnel-limits.js'

test('frames have a fixed form', () => {
  expect(encodeTunnelMessage({ a: 1 })).toEqual(new Uint8Array([0, 123, 34, 97, 34, 58, 49, 125]))
  expect(encodeEmptyFrame()).toEqual(new Uint8Array([1]))
  expect(encodeEndFrame(true)).toEqual(new Uint8Array([2, 0]))
  expect(encodeEndFrame(false)).toEqual(new Uint8Array([2, 1]))
  expect(decodeTunnelContent(encodeTunnelMessage('é'))).toEqual({
    kind: 'message',
    value: 'é',
    size: 4,
  })
  expect(decodeTunnelContent(encodeEmptyFrame())).toEqual({ kind: 'empty' })
  expect(decodeTunnelContent(encodeEndFrame(true))).toEqual({ kind: 'end', clean: true })
  expect(decodeTunnelContent(encodeEndFrame(false))).toEqual({ kind: 'end', clean: false })
})

test.each([[[]], [[0]], [[0, 123]], [[1, 0]], [[2]], [[2, 2]], [[2, 0, 0]], [[3]]])(
  'other bytes are refused: %j',
  (bytes) => {
    expect(decodeTunnelContent(new Uint8Array(bytes))).toBeNull()
  },
)

test('a value that is not JSON is refused', () => {
  const refusal = (value: unknown) => {
    try {
      encodeTunnelMessage(value)
    } catch (error) {
      return error
    }
  }
  expect(refusal(undefined)).toMatchObject({ reason: 'TUNNEL_VALUE_INVALID', category: 'invalid' })
  expect(refusal(1n)).toMatchObject({
    reason: 'TUNNEL_VALUE_INVALID',
    cause: expect.any(TypeError),
  })
})

test('frames leave the window in order and once', () => {
  const window = createTunnelFrameWindow()
  const frame = (number: number) => ({ number, plaintext: new Uint8Array([number]) })
  expect(window.add(frame(1))).toBe('added')
  expect(window.add(frame(1))).toBe('old')
  expect(window.take()).toBeUndefined()
  expect(window.add(frame(0))).toBe('added')
  expect([window.take(), window.take(), window.take()]).toEqual([
    new Uint8Array([0]),
    new Uint8Array([1]),
    undefined,
  ])
  expect(window.add(frame(0))).toBe('old')
  expect(window.expected()).toBe(2)
})

test('the window holds 64 frames and always takes the expected one', () => {
  const window = createTunnelFrameWindow()
  const plaintext = new Uint8Array(1)
  for (let number = 1; number <= WAITING_FRAMES; number++)
    expect(window.add({ number, plaintext })).toBe('added')
  expect(window.add({ number: WAITING_FRAMES + 1, plaintext })).toBe('full')
  expect(window.add({ number: 0, plaintext })).toBe('added')
})

test('the window holds 1 MiB', () => {
  const window = createTunnelFrameWindow()
  expect(window.add({ number: 1, plaintext: new Uint8Array(WAITING_FRAME_BYTES) })).toBe('added')
  expect(window.add({ number: 2, plaintext: new Uint8Array(1) })).toBe('full')
  expect(window.add({ number: 0, plaintext: new Uint8Array(1) })).toBe('added')
  expect([window.take()?.length, window.take()?.length]).toEqual([1, WAITING_FRAME_BYTES])
  expect(window.add({ number: 3, plaintext: new Uint8Array(WAITING_FRAME_BYTES) })).toBe('added')
})
