import { expect, test, vi } from 'vitest'

import { UNREAD_BYTES, UNREAD_MESSAGES } from '../src/tunnel-limits.js'
import { createTunnelStreams } from '../src/tunnel-transport.js'

function setup() {
  const write = vi.fn(async (_value: unknown) => {})
  const close = vi.fn(async () => {})
  return { write, close, ...createTunnelStreams({ write, close }) }
}

test('a place in the queue is given back when the app reads a message', async () => {
  const f = setup()
  for (let index = 0; index < UNREAD_MESSAGES; index++) expect(f.push(index, 1)).toBe(true)
  expect(f.push('over', 1)).toBe(false)
  expect((await f.transport.read()).value).toBe(0)
  expect(f.push('fits', 1)).toBe(true)
  expect(f.push('over', 1)).toBe(false)
})

test('bytes are given back when the app reads a message', async () => {
  const f = setup()
  expect(f.push('first', UNREAD_BYTES)).toBe(true)
  expect(f.push('over', 1)).toBe(false)
  expect((await f.transport.read()).value).toBe('first')
  expect(f.push('again', UNREAD_BYTES)).toBe(true)
})

test('waiting reads get the messages in order', async () => {
  const f = setup()
  const reads = [f.transport.read(), f.transport.read()]
  f.push('one', 1)
  f.push('two', 1)
  expect((await Promise.all(reads)).map((read) => read.value)).toEqual(['one', 'two'])
})

test('unread messages come before the end', async () => {
  const f = setup()
  const read = vi.fn()
  void f.read.then(read)
  f.push('one', 1)
  f.push('two', 1)
  f.endReading()
  expect((await f.transport.read()).value).toBe('one')
  expect(read).not.toHaveBeenCalled()
  expect((await f.transport.read()).value).toBe('two')
  expect((await f.transport.read()).done).toBe(true)
  expect(read).toHaveBeenCalledOnce()
})

test('writes accepted before the stop are written and later ones are refused', async () => {
  const f = setup()
  const gate = Promise.withResolvers<void>()
  f.write.mockImplementationOnce(() => gate.promise)
  const writes = [f.transport.write('one'), f.transport.write('two')]
  await vi.waitFor(() => expect(f.write).toHaveBeenCalledOnce())
  const stopped = vi.fn()
  void f.stopWriting().then(stopped)
  const late = f.transport.write('three')
  const refused = expect(late).rejects.toMatchObject({ detail: 'ended' })
  await Promise.resolve()
  expect(stopped).not.toHaveBeenCalled()
  gate.resolve()
  await Promise.all(writes)
  await refused
  await vi.waitFor(() => expect(stopped).toHaveBeenCalledOnce())
  expect(f.write.mock.calls).toEqual([['one'], ['two']])
})

test('an error reaches a waiting read and later writes', async () => {
  const f = setup()
  const error = new Error('broken')
  const read = expect(f.transport.read()).rejects.toBe(error)
  await f.transport.write('one')
  f.fail(error)
  await read
  await expect(f.transport.write('two')).rejects.toBe(error)
  await f.read
})

test('disposing a used transport closes the writable side', async () => {
  const f = setup()
  await f.transport.write('one')
  await f.transport.dispose()
  expect(f.close).toHaveBeenCalledOnce()
  await f.stopWriting()
})
