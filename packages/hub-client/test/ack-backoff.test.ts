import { expect, test } from 'vitest'

import { AckBatch } from '../src/ack-backoff.js'

test('flush waits for a size-triggered send already in flight', async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const received: Array<string> = []
  const batch = new AckBatch({
    flushMs: 10000,
    flushMax: 1,
    send: async (ids) => {
      entered.resolve()
      await release.promise
      received.push(...ids)
    },
  })

  batch.add('s1')
  await entered.promise
  let flushed = false
  const flushing = batch.flush().then(() => {
    flushed = true
  })
  try {
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect(flushed).toBe(false)
    expect(received).toEqual([])
  } finally {
    release.resolve()
    await flushing
    batch.dispose()
  }
  expect(received).toEqual(['s1'])
})
