import type { StoredMessage } from '@kumiai/hub-protocol'
import type { MailboxHub, MailboxHubEvent } from '@kumiai/hub-tunnel'
import { BackpressureError, encodeEnvelope } from '@kumiai/hub-tunnel'
import { toB64 } from '@sozai/codec'
import { afterEach, expect, test, vi } from 'vitest'

import { createBufferedPeerHubView } from '../src/buffered-peer-hub-view.js'

const cleanup: Array<() => void> = []
afterEach(() => {
  for (const close of cleanup.splice(0)) close()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

async function settle() {
  for (let index = 0; index < 30; index++) await Promise.resolve()
}

async function until(name: string, predicate: () => boolean) {
  for (let index = 0; index < 10_000; index++) {
    if (predicate()) return
    await Promise.resolve()
  }
  throw new Error(`Timed out waiting for ${name}`)
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

const receiveParams = { subscriberDID: 'did:key:local', topicID: 'topic' }
const subscribeParams = { ...receiveParams, retention: 604800 }

function fixture(reconnectTimeoutMs = 100) {
  const pending: Array<StoredMessage> = []
  let wake: (() => void) | undefined
  let closed = false
  let streamError: Error | undefined
  let epoch = 1
  const epochListeners = new Set<() => void>()
  const statusListeners = new Set<(event: MailboxHubEvent) => void>()
  const events = {
    on: vi.fn((_name: string, listener: (event: MailboxHubEvent) => void) => {
      statusListeners.add(listener)
      return () => {
        statusListeners.delete(listener)
      }
    }),
  } as unknown as NonNullable<MailboxHub['events']>
  const acked: Array<string> = []
  const subscribe = vi.fn<MailboxHub['subscribe']>(async () => {})
  const unsubscribe = vi.fn()
  const receive = vi.fn<MailboxHub['receive']>(() => {
    closed = false
    return {
      [Symbol.asyncIterator]: async function* () {
        while (!closed) {
          if (streamError) throw streamError
          const frame = pending.shift()
          if (frame != null) yield frame
          else
            await new Promise<void>((resolve) => {
              wake = resolve
            })
        }
      },
      return: () => {
        closed = true
        wake?.()
      },
      ack: (id: string) => {
        acked.push(id)
      },
    }
  })
  const hub: MailboxHub = {
    subscribe,
    unsubscribe,
    receive,
    events,
    publish: vi.fn(async () => ({ sequenceID: 'published' })),
  }
  const frameEpochs = new Map<string, bigint | undefined>()
  const epochs = {
    currentEpoch: vi.fn((): number | null => epoch),
    inspectEpoch: vi.fn((bytes: Uint8Array) => frameEpochs.get(toB64(bytes))),
    onEpochChanged: (callback: () => void) => {
      epochListeners.add(callback)
      return () => {
        epochListeners.delete(callback)
      }
    },
  }
  const logger = { warn: vi.fn<(message: string, context?: Record<string, unknown>) => void>() }
  const view = createBufferedPeerHubView({
    hub,
    peerDID: 'did:key:peer',
    groupID: 'group',
    logger,
    reconnectTimeoutMs,
    epochs,
  })
  cleanup.push(view.dispose)
  let frameCounter = 0
  const message = (sequenceID: string, future = false): StoredMessage => {
    const ciphertext = toB64(new TextEncoder().encode(`frame-${frameCounter++}`))
    frameEpochs.set(ciphertext, BigInt(future ? 2 : 1))
    return {
      sequenceID,
      senderDID: 'did:key:peer',
      topicID: 'topic',
      payload: encodeEnvelope({
        v: 1,
        groupID: 'group',
        ciphertext,
      }),
    }
  }
  const push = async (...messages: Array<StoredMessage>) => {
    pending.push(...messages)
    wake?.()
    for (let index = 0; index < messages.length * 6 + 30; index++) await Promise.resolve()
  }
  return {
    view,
    hub,
    message,
    push,
    acked,
    logger,
    epochs,
    subscribe,
    unsubscribe,
    receive,
    epochListeners,
    statusListeners,
    emitStatus: (type: MailboxHubEvent['type']) => {
      for (const listener of statusListeners) listener({ type })
    },
    end: () => {
      closed = true
      wake?.()
    },
    fail: () => {
      streamError = new Error('receive failed')
      wake?.()
    },
    rotate: () => {
      epoch++
      for (const listener of epochListeners) listener()
    },
  }
}

test('a held future frame does not block a current frame', async () => {
  const f = fixture(1000)
  const receive = f.view.receive({ subscriberDID: 'did:key:local', topicID: 'topic' })
  const iterator = receive[Symbol.asyncIterator]()
  await f.push(f.message('future', true), f.message('current'))
  const next = iterator.next()
  const result = await Promise.race([
    next,
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 100)),
  ])
  expect(result).toMatchObject({ value: { sequenceID: 'current' }, done: false })
  f.rotate()
  expect(await iterator.next()).toMatchObject({ value: { sequenceID: 'future' }, done: false })
})

test('a held frame expires and is logged and acknowledged when its commit never arrives', async () => {
  vi.useFakeTimers()
  const f = fixture()
  const warning = f.logger.warn
  f.view.receive({ subscriberDID: 'did:key:local', topicID: 'topic' })
  await f.push(f.message('future', true))
  await vi.advanceTimersByTimeAsync(101)
  expect(f.acked).toEqual(['future'])
  expect(
    (warning.mock.calls as unknown as Array<[string, Record<string, unknown>]>).some(
      ([, fields]) => fields?.reason === 'future-epoch-timeout',
    ),
  ).toBe(true)
})

test('held frames have a separate count cap and overflow is logged and acknowledged', async () => {
  const f = fixture()
  const warning = f.logger.warn
  f.view.receive({ subscriberDID: 'did:key:local', topicID: 'topic' })
  await f.push(...Array.from({ length: 17 }, (_, index) => f.message(`held-${index}`, true)))
  expect(f.acked).toEqual(['held-16'])
  expect(
    (warning.mock.calls as unknown as Array<[string, Record<string, unknown>]>).some(
      ([, fields]) => fields?.reason === 'future-epoch-capacity',
    ),
  ).toBe(true)
})

test('a replay of a queued sequence is delivered once', async () => {
  const f = fixture()
  const receive = f.view.receive({ subscriberDID: 'did:key:local', topicID: 'topic' })
  const iterator = receive[Symbol.asyncIterator]()
  await f.push(f.message('a'), f.message('a'), f.message('b'))
  expect(await iterator.next()).toMatchObject({ value: { sequenceID: 'a' } })
  expect(await iterator.next()).toMatchObject({ value: { sequenceID: 'b' } })
})

test('handoff overflow is logged and leaves its triggering frame unacknowledged for replay', async () => {
  const f = fixture()
  const warning = f.logger.warn
  const receive = f.view.receive({ subscriberDID: 'did:key:local', topicID: 'topic' })
  const iterator = receive[Symbol.asyncIterator]()
  await f.push(...Array.from({ length: 257 }, (_, index) => f.message(`ready-${index}`)))
  for (let index = 0; index < 256; index++)
    expect(await iterator.next()).toMatchObject({ value: { sequenceID: `ready-${index}` } })
  await expect(iterator.next()).rejects.toBeInstanceOf(BackpressureError)
  expect(f.acked).not.toContain('ready-256')
  expect(
    (warning.mock.calls as unknown as Array<[string, Record<string, unknown>]>).some(
      ([, fields]) => fields?.sequenceID === 'ready-256' && fields.reason === 'handoff-capacity',
    ),
  ).toBe(true)
})

test('receive after disposal throws without starting a drain', () => {
  const f = fixture()
  f.view.dispose()
  expect(() => f.view.receive({ subscriberDID: 'did:key:local', topicID: 'topic' })).toThrow(
    'disposed',
  )
})

test('a drain refuses a second reader until the first returns', async () => {
  const f = fixture()
  const first = f.view.receive({ subscriberDID: 'did:key:local', topicID: 'topic' })
  expect(() => f.view.receive({ subscriberDID: 'did:key:local', topicID: 'topic' })).toThrow(
    'reader',
  )
  first.return?.()
  const next = f.view.receive({ subscriberDID: 'did:key:local', topicID: 'topic' })
  await f.push(f.message('successor'))
  expect(await next[Symbol.asyncIterator]().next()).toMatchObject({
    value: { sequenceID: 'successor' },
  })
})

test('a successor replaces an overflowed drain and drops held frames', async () => {
  const f = fixture(30_000)
  const warning = f.logger.warn
  const first = f.view.receive({ subscriberDID: 'did:key:local', topicID: 'topic' })
  await f.push(
    f.message('held', true),
    ...Array.from({ length: 257 }, (_, index) => f.message(`ready-${index}`)),
  )
  first.return?.()
  const successor = f.view.receive({ subscriberDID: 'did:key:local', topicID: 'topic' })
  const iterator = successor[Symbol.asyncIterator]()
  for (let index = 0; index < 256; index++)
    expect(await iterator.next()).toMatchObject({ value: { sequenceID: `ready-${index}` } })
  await f.push(f.message('new-frame'))
  expect(await iterator.next()).toMatchObject({ value: { sequenceID: 'new-frame' }, done: false })
  expect(f.acked).toEqual(['held'])
  expect(
    (warning.mock.calls as unknown as Array<[string, Record<string, unknown>]>).some(
      ([, fields]) => fields?.sequenceID === 'held' && fields.reason === 'drain-replaced',
    ),
  ).toBe(true)
  expect(f.acked).not.toContain('ready-256')
})

test('epoch change wakes a held reader', async () => {
  const f = fixture(30_000)
  const iterator = f.view.receive(receiveParams)[Symbol.asyncIterator]()
  let yielded = false
  const next = iterator.next().then((result) => {
    yielded = true
    return result
  })
  await f.push(f.message('held', true))
  expect(yielded).toBe(false)
  f.rotate()
  expect(await next).toMatchObject({ done: false, value: { sequenceID: 'held' } })
})

test('dispose unsubscribes epoch inspection and hub events', async () => {
  vi.useFakeTimers()
  const f = fixture()
  const inFlight = deferred()
  f.subscribe.mockImplementationOnce(() => inFlight.promise)
  const subscription = f.view.subscribe(subscribeParams)
  await until('subscribe started before disposal', () => f.subscribe.mock.calls.length === 1)
  f.view.receive(receiveParams)
  await f.push(f.message('held', true))
  expect(f.epochListeners.size).toBe(1)
  expect(f.statusListeners.size).toBe(1)
  f.view.dispose()
  expect(f.epochListeners.size).toBe(0)
  expect(f.statusListeners.size).toBe(0)
  expect(vi.getTimerCount()).toBe(0)
  const inspections = f.epochs.inspectEpoch.mock.calls.length
  f.rotate()
  f.emitStatus('connected')
  inFlight.resolve()
  await subscription
  expect(f.epochs.inspectEpoch.mock.calls.length).toBe(inspections)
  expect(vi.getTimerCount()).toBe(0)
  await expect(f.view.subscribe(subscribeParams)).rejects.toThrow('disposed')
  expect(f.subscribe).toHaveBeenCalledTimes(1)
})

test('subscribe forwards retention and a failed subscribe retries it', async () => {
  const f = fixture()
  f.subscribe.mockRejectedValueOnce(new Error('lost response'))
  await expect(f.view.subscribe(subscribeParams)).rejects.toThrow('lost response')
  await f.view.subscribe(subscribeParams)
  expect(f.subscribe.mock.calls).toEqual([[subscribeParams], [subscribeParams]])
})

test('changed retention on an armed topic is forwarded', async () => {
  const f = fixture()
  const changed = { ...subscribeParams, retention: 1209600 }
  await f.view.subscribe(subscribeParams)
  await f.view.subscribe(changed)
  await f.view.subscribe(changed)
  expect(f.subscribe.mock.calls).toEqual([[subscribeParams], [changed]])
})

test('a failed changed subscribe never caches the old retention', async () => {
  const f = fixture()
  const changed = { ...subscribeParams, retention: 1209600 }
  await f.view.subscribe(subscribeParams)
  f.subscribe.mockRejectedValueOnce(new Error('changed response lost'))
  await expect(f.view.subscribe(changed)).rejects.toThrow('changed response lost')
  await f.view.subscribe(subscribeParams)
  expect(f.subscribe.mock.calls, 'old retention must reach the hub after uncertain change').toEqual(
    [[subscribeParams], [changed], [subscribeParams]],
  )
})

test('concurrent subscribes are serialised in call order', async () => {
  const f = fixture()
  const first = deferred()
  const second = deferred()
  f.subscribe
    .mockImplementationOnce(() => first.promise)
    .mockImplementationOnce(() => second.promise)
  const a = f.view.subscribe(subscribeParams)
  const changed = { ...subscribeParams, retention: 1209600 }
  const b = f.view.subscribe(changed)
  await until('first concurrent subscribe starts', () => f.subscribe.mock.calls.length >= 1)
  await settle()
  expect(f.subscribe.mock.calls, 'second inner subscribe must wait for the first').toEqual([
    [subscribeParams],
  ])
  first.resolve()
  await a
  await until('second concurrent subscribe starts', () => f.subscribe.mock.calls.length === 2)
  expect(f.subscribe.mock.calls).toEqual([[subscribeParams], [changed]])
  second.resolve()
  await b
  await f.view.subscribe(changed)
  expect(f.subscribe).toHaveBeenCalledTimes(2)
})

test.each(['connected', 'reconnecting'] as const)(
  'a hub reconnect event clears retention memory (%s)',
  async (status) => {
    const f = fixture()
    await f.view.subscribe(subscribeParams)
    f.emitStatus(status)
    await f.view.subscribe(subscribeParams)
    expect(f.subscribe.mock.calls).toEqual([[subscribeParams], [subscribeParams]])
  },
)

test('a reconnect during an in-flight subscribe leaves nothing cached', async () => {
  const f = fixture()
  const first = deferred()
  f.subscribe.mockImplementationOnce(() => first.promise)
  const subscribing = f.view.subscribe(subscribeParams)
  await until(
    'in-flight subscribe starts before reconnect',
    () => f.subscribe.mock.calls.length === 1,
  )
  f.emitStatus('connected')
  first.resolve()
  await subscribing
  await f.view.subscribe(subscribeParams)
  expect(f.subscribe.mock.calls, 'pre-reconnect success must not cache retention').toEqual([
    [subscribeParams],
    [subscribeParams],
  ])
})

test.each(['end', 'throw'] as const)(
  'an ended drain clears retention memory (%s)',
  async (mode) => {
    const f = fixture()
    await f.view.subscribe(subscribeParams)
    const iterator = f.view.receive(receiveParams)[Symbol.asyncIterator]()
    const next = iterator.next()
    if (mode === 'throw') {
      f.fail()
      await expect(next).rejects.toThrow('receive failed')
    } else {
      f.end()
      expect(await next).toEqual({ done: true, value: undefined })
    }
    await f.view.subscribe(subscribeParams)
    expect(f.subscribe.mock.calls).toEqual([[subscribeParams], [subscribeParams]])
  },
)

test('uninspectable and malformed frames pass through', async () => {
  const f = fixture()
  f.epochs.inspectEpoch.mockReturnValueOnce(undefined).mockImplementationOnce(() => {
    throw new Error('unknown ciphertext')
  })
  const iterator = f.view.receive(receiveParams)[Symbol.asyncIterator]()
  const malformed = { ...f.message('malformed'), payload: new Uint8Array([255]) }
  await f.push(f.message('unknown'), f.message('throws'), malformed)
  for (const sequenceID of ['unknown', 'throws', 'malformed']) {
    expect(await iterator.next()).toMatchObject({ done: false, value: { sequenceID } })
  }
})

test('a replayed acknowledged sequence never reaches the reader', async () => {
  const f = fixture()
  const receive = f.view.receive(receiveParams)
  const iterator = receive[Symbol.asyncIterator]()
  await f.push(f.message('s1'))
  expect(await iterator.next()).toMatchObject({ value: { sequenceID: 's1' } })
  await receive.ack?.('s1')
  await f.push(f.message('s1'), f.message('s2'))
  expect(await iterator.next()).toMatchObject({ value: { sequenceID: 's2' } })
  expect(f.acked).toEqual(['s1', 's1'])
})

test('unsubscribe is suppressed and another sender is filtered before epoch inspection', async () => {
  const f = fixture()
  await f.view.unsubscribe?.(receiveParams)
  expect(f.unsubscribe).not.toHaveBeenCalled()
  const iterator = f.view.receive(receiveParams)[Symbol.asyncIterator]()
  await f.push({ ...f.message('other'), senderDID: 'did:key:other' }, f.message('peer'))
  expect(await iterator.next()).toMatchObject({ value: { sequenceID: 'peer' } })
  expect(f.epochs.inspectEpoch).toHaveBeenCalledTimes(1)
  expect(f.acked).toEqual([])
})

test.each(['input', 'dispose'] as const)(
  'an immediate reader handoff preserves the successor wakeup (%s)',
  async (trigger) => {
    const f = fixture()
    const first = f.view.receive(receiveParams)
    const firstNext = first[Symbol.asyncIterator]().next()
    first.return?.()
    const successor = f.view.receive(receiveParams)
    let successorResult: IteratorResult<StoredMessage> | undefined
    const successorNext = successor[Symbol.asyncIterator]()
      .next()
      .then((result) => {
        successorResult = result
        return result
      })
    expect(await firstNext).toEqual({ done: true, value: undefined })
    expect(successorResult).toBeUndefined()
    if (trigger === 'input') await f.push(f.message('successor'))
    else f.view.dispose()
    await settle()
    expect(successorResult, `successor pending read must settle on ${trigger}`).toEqual(
      trigger === 'input'
        ? { done: false, value: expect.objectContaining({ sequenceID: 'successor' }) }
        : { done: true, value: undefined },
    )
    await successorNext
  },
)

test.each(['ready', 'held'] as const)(
  'a replay buffered before acknowledgement never reaches the reader (%s)',
  async (buffer) => {
    const f = fixture(30_000)
    const receive = f.view.receive(receiveParams)
    const iterator = receive[Symbol.asyncIterator]()
    const original = f.message('s1')
    await f.push(original)
    expect(await iterator.next()).toMatchObject({ value: { sequenceID: 's1' } })
    // The hub can replay a known sequence with bytes claiming a future epoch.
    const replay = buffer === 'held' ? f.message('s1', true) : original
    await f.push(replay, f.message('s2'))
    await receive.ack?.('s1')
    expect(await iterator.next(), 'buffered acknowledged replay must be skipped').toMatchObject({
      done: false,
      value: { sequenceID: 's2' },
    })
    expect(f.acked, 'buffered replay is acknowledged again').toEqual(['s1', 's1'])
    if (buffer === 'held') f.rotate()
    await f.push(f.message('s3'))
    expect(await iterator.next()).toMatchObject({ value: { sequenceID: 's3' } })
  },
)

test.each(['subscription', 'iterator'] as const)(
  'repeated reader return preserves successor ownership and settles all reads (%s)',
  async (api) => {
    const f = fixture()
    const a = f.view.receive(receiveParams)
    const aIterator = a[Symbol.asyncIterator]()
    const aNext = aIterator.next()
    if (api === 'subscription') a.return?.()
    else void aIterator.return?.()
    const b = f.view.receive(receiveParams)
    const bIterator = b[Symbol.asyncIterator]()
    let bResult: IteratorResult<StoredMessage> | undefined
    const bNext = bIterator.next().then((result) => {
      bResult = result
      return result
    })
    // Delayed cleanup uses the other return API, after B has acquired ownership.
    if (api === 'subscription') void aIterator.return?.()
    else a.return?.()
    let cError: unknown
    let cNext: Promise<IteratorResult<StoredMessage>> | undefined
    let cResult: IteratorResult<StoredMessage> | undefined
    try {
      const c = f.view.receive(receiveParams)
      cNext = c[Symbol.asyncIterator]()
        .next()
        .then((result) => {
          cResult = result
          return result
        })
    } catch (error) {
      cError = error
    }
    expect(await aNext).toEqual({ done: true, value: undefined })
    await f.push(f.message('first'), f.message('second'))
    expect(bResult, 'B must retain ownership after A returns again').toMatchObject({
      done: false,
      value: { sequenceID: 'first' },
    })
    await bNext
    expect(await bIterator.next()).toMatchObject({ value: { sequenceID: 'second' } })
    let bDisposed: IteratorResult<StoredMessage> | undefined
    const bPending = bIterator.next().then((result) => {
      bDisposed = result
      return result
    })
    f.view.dispose()
    f.view.dispose()
    await settle()
    expect(bDisposed, 'disposal must settle B pending read').toEqual({
      done: true,
      value: undefined,
    })
    if (cNext != null) {
      expect(cResult, 'disposal must settle C if it was admitted').toBeDefined()
      await cNext
    }
    expect(cError, 'occupied drain must reject C with a reader error').toMatchObject({
      name: 'BufferedPeerHubViewError',
      message: expect.stringContaining('reader'),
    })
    await bPending
  },
)

test('iterator throw releases only its reader and remains idempotent after handoff', async () => {
  const f = fixture()
  const a = f.view.receive(receiveParams)
  const aIterator = a[Symbol.asyncIterator]()
  const aNext = aIterator.next()
  const failure = new Error('reader cancelled')
  expect(aIterator.throw, 'reader iterator must support cancellation by throw').toBeTypeOf(
    'function',
  )
  await expect(aIterator.throw?.(failure)).rejects.toBe(failure)
  const b = f.view.receive(receiveParams)
  const bNext = b[Symbol.asyncIterator]().next()
  await expect(aIterator.throw?.(failure)).rejects.toBe(failure)
  expect(() => f.view.receive(receiveParams)).toThrow('reader')
  f.view.dispose()
  expect(await aNext).toEqual({ done: true, value: undefined })
  expect(await bNext).toEqual({ done: true, value: undefined })
})

test('a failed reader releases its ownership before a replacement drain starts', async () => {
  const f = fixture()
  const a = f.view.receive(receiveParams)
  const next = a[Symbol.asyncIterator]().next()
  f.fail()
  await expect(next).rejects.toThrow('receive failed')
  expect(
    () => f.view.receive(receiveParams),
    'failed read must release its ownership',
  ).not.toThrow()
})
