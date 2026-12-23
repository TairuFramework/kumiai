import { expect, test, vi } from 'vitest'

import { takeResult } from '../src/tunnel-context.js'

test('a result that comes after the abort is given back', async () => {
  const controller = new AbortController()
  const work = Promise.withResolvers<string>()
  const discard = vi.fn()
  const taken = takeResult({ work: work.promise, signal: controller.signal, discard })
  const reason = new Error('stopped')
  controller.abort(reason)
  await expect(taken).rejects.toBe(reason)
  expect(discard).not.toHaveBeenCalled()
  work.resolve('late')
  await vi.waitFor(() => expect(discard).toHaveBeenCalledExactlyOnceWith('late'))
})

test('a result in time is kept', async () => {
  const discard = vi.fn()
  const { signal } = new AbortController()
  expect(await takeResult({ work: Promise.resolve('value'), signal, discard })).toBe('value')
  expect(discard).not.toHaveBeenCalled()
})
