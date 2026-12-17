import { describe, expect, test } from 'vitest'

import type { BroadcastBus } from '../src/bus.js'
import { BroadcastClient } from '../src/client.js'
import { createBroadcastTransport } from '../src/transport.js'

const TOPIC = 'group-topic'

function parkedBus() {
  const reached = Promise.withResolvers<void>()
  const published = Promise.withResolvers<void>()
  const bus: BroadcastBus = {
    publish: () => {
      reached.resolve()
      return published.promise
    },
    subscribe: () => () => {},
  }
  return { bus, reached: reached.promise, published }
}

async function settlesWithinTurns(promise: Promise<unknown>, turns = 20): Promise<boolean> {
  let settled = false
  void promise.then(
    () => {
      settled = true
    },
    () => {
      settled = true
    },
  )
  for (let turn = 0; turn < turns && !settled; turn++) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
  return settled
}

describe('BroadcastClient.dispose with a publish in flight', () => {
  test('dispose flushes the in-flight write and settles once the bus rejects it', async () => {
    const { bus, reached, published } = parkedBus()
    const client = new BroadcastClient({
      transport: createBroadcastTransport({ topicID: TOPIC, bus }),
    })
    const sending = client.dispatch({ prc: 'chat/changed' }).then(
      () => 'sent',
      (error: unknown) => error,
    )
    await reached

    const disposing = client.dispose()
    expect(await settlesWithinTurns(disposing)).toBe(false)
    const refusal = new Error('bus shut down')
    published.reject(refusal)
    expect(await settlesWithinTurns(disposing)).toBe(true)
    expect(await sending).toBe(refusal)
  })

  test('dispose flushes the in-flight write and reports it sent once the bus accepts it', async () => {
    const { bus, reached, published } = parkedBus()
    const client = new BroadcastClient({
      transport: createBroadcastTransport({ topicID: TOPIC, bus }),
    })
    const sending = client.dispatch({ prc: 'chat/changed' }).then(
      () => 'sent',
      (error: unknown) => error,
    )
    await reached

    const disposing = client.dispose()
    expect(await settlesWithinTurns(disposing)).toBe(false)
    published.resolve()
    expect(await settlesWithinTurns(disposing)).toBe(true)
    expect(await sending).toBe('sent')
  })
})
