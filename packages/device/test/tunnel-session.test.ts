import { AuthorizationDeniedError, TopicDeniedError } from '@kumiai/hub-protocol'
import type { GroupHandle } from '@kumiai/mls'
import { createRuntime } from '@sozai/runtime'
import { afterEach, beforeAll, beforeEach, expect, test, vi } from 'vitest'

import { TunnelClosedError } from '../src/errors.js'
import { encodeEndFrame, encodeTunnelMessage } from '../src/tunnel-frames.js'
import { UNREAD_BYTES, UNREAD_MESSAGES } from '../src/tunnel-limits.js'
import { createTunnelHandles } from './fixtures/tunnel-keys.js'
import {
  createTunnelPair,
  outcome,
  type TunnelPair,
  type TunnelPairParams,
  type TunnelSide,
} from './fixtures/tunnel-pair.js'

let handles: Array<GroupHandle>
beforeAll(async () => {
  handles = await createTunnelHandles()
})
beforeEach(() => {
  vi.useFakeTimers()
})
afterEach(() => {
  vi.useRealTimers()
})

const settle = () => vi.advanceTimersByTimeAsync(0)
const wait = (ms: number) => vi.advanceTimersByTimeAsync(ms)
async function connected(params?: TunnelPairParams): Promise<TunnelPair> {
  const pair = await createTunnelPair(handles, params)
  await pair.opener.session.confirm()
  await settle()
  return pair
}
const read = async (side: TunnelSide, count: number) => {
  const values: Array<unknown> = []
  while (values.length < count) values.push((await side.session.transport.read()).value)
  return values
}
const failure = (detail: string) => expect.objectContaining({ name: 'TunnelClosedError', detail })
const sent = (pair: TunnelPair, side: TunnelSide) =>
  pair.hub.published.filter((params) => params.senderDID === side.did)
async function expectClosed(pair: TunnelPair) {
  await settle()
  expect([pair.opener.state.closed, pair.acceptor.state.closed]).toEqual([true, true])
  expect(pair.hub.held()).toBe(0)
  expect(vi.getTimerCount()).toBe(0)
}

test('messages arrive in both directions in order', async () => {
  const pair = await connected()
  const values = Array.from({ length: 20 }, (_, index) => ({ index }))
  for (const side of [pair.opener, pair.acceptor])
    for (const value of values) void side.session.transport.write(value)
  expect(await read(pair.acceptor, 20)).toEqual(values)
  expect(await read(pair.opener, 20)).toEqual(values)
  await pair.opener.session.transport.dispose()
  expect((await pair.acceptor.session.transport.read()).done).toBe(true)
  await expectClosed(pair)
  expect(pair.opener.state.end).toBe('local')
  expect(pair.acceptor.state.end).toBe('remote')
})

test('repeated and reordered frames arrive once and in order', async () => {
  const pair = await connected()
  const held: Array<Parameters<typeof pair.hub.deliver>[0]> = []
  pair.hub.route = (message) => {
    held.push(message)
    return []
  }
  for (let index = 0; index < 10; index++) void pair.opener.session.transport.write(index)
  await settle()
  for (const message of [...held.toReversed(), ...held]) pair.hub.deliver(message)
  expect(await read(pair.acceptor, 10)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])
  pair.hub.route = (message) => [message]
  await pair.acceptor.session.transport.dispose()
  await expectClosed(pair)
})

test.each([
  { ahead: 64, reason: undefined },
  { ahead: 65, reason: 'missing' },
])('$ahead frames after a gap end the session: $reason', async ({ ahead, reason }) => {
  const pair = await connected()
  pair.opener.seal(encodeTunnelMessage('lost'))
  for (let index = 0; index < ahead; index++)
    pair.acceptor.session.receive(pair.opener.seal(encodeTunnelMessage(index)))
  await settle()
  if (reason == null) expect(pair.acceptor.state.end).toBeUndefined()
  else expect(await outcome(pair.acceptor.session.transport.read())).toEqual(failure(reason))
  pair.acceptor.session.close({ kind: 'error', error: new Error('done'), notify: false })
  pair.opener.session.close({ kind: 'error', error: new Error('done'), notify: false })
  await expectClosed(pair)
})

test('a gap ends the session after 10 s, counted anew for each gap', async () => {
  const pair = await connected()
  const frames = [0, 1, 2, 3, 4].map((value) => pair.opener.seal(encodeTunnelMessage(value)))
  const receive = (index: number) => {
    const frame = frames[index]
    if (frame != null) pair.acceptor.session.receive(frame)
  }
  receive(1)
  await wait(9_999)
  receive(0)
  receive(4)
  await wait(1)
  receive(2)
  await wait(9_998)
  expect(pair.acceptor.state.end).toBeUndefined()
  await wait(1)
  expect(pair.acceptor.state.end).toBeUndefined()
  await wait(1)
  expect(pair.acceptor.state.end).toBe('error')
  expect(await outcome(pair.acceptor.session.transport.read())).toEqual(failure('missing'))
  expect(await outcome(pair.opener.session.transport.read())).toEqual(failure('peer'))
  await expectClosed(pair)
})

test.each([
  { messages: UNREAD_MESSAGES, size: 1, reason: undefined },
  { messages: UNREAD_MESSAGES + 1, size: 1, reason: 'overflow' },
  { messages: 4, size: UNREAD_BYTES / 4, reason: undefined },
  { messages: 5, size: UNREAD_BYTES / 4, reason: 'overflow' },
])('$messages unread messages of $size bytes: $reason', async ({ messages, size, reason }) => {
  const pair = await connected()
  const value = size === 1 ? 1 : 'x'.repeat(size - 2)
  for (let index = 0; index < messages; index++)
    pair.acceptor.session.receive(pair.opener.seal(encodeTunnelMessage(value)))
  await settle()
  expect(pair.acceptor.state.end).toBe(reason == null ? undefined : 'error')
  if (reason == null) expect(await read(pair.acceptor, 1)).toEqual([value])
  else expect(await outcome(pair.acceptor.session.transport.read())).toEqual(failure(reason))
  for (const side of [pair.opener, pair.acceptor])
    side.session.close({ kind: 'error', error: new Error('done'), notify: false })
  await expectClosed(pair)
})

test('a failed publication sends the same bytes again until the hub takes them', async () => {
  const pair = await connected()
  let failures = 6
  pair.hub.beforePublish = async () => {
    if (failures-- > 0) throw new Error('connection lost')
  }
  const before = sent(pair, pair.opener).length
  const write = pair.opener.session.transport.write('again')
  const attempts = () => sent(pair, pair.opener).length - before
  await settle()
  for (const [index, delay] of [250, 500, 1000, 2000, 4000].entries()) {
    await wait(delay - 1)
    expect(attempts()).toBe(index + 1)
    await wait(1)
    expect(attempts()).toBe(index + 2)
  }
  await wait(4999)
  expect(attempts()).toBe(6)
  await wait(1)
  await write
  const frames = sent(pair, pair.opener)
    .slice(before)
    .map((params) => params.payload)
  expect(frames).toHaveLength(7)
  for (const frame of frames) expect(frame).toEqual(frames[0])
  expect(await read(pair.acceptor, 1)).toEqual(['again'])
  await pair.opener.session.transport.dispose()
  await expectClosed(pair)
})

test('a frame whose reply was lost arrives once', async () => {
  const pair = await connected()
  let lost = true
  pair.hub.afterPublish = async () => {
    if (lost) {
      lost = false
      throw new Error('reply lost')
    }
  }
  void pair.opener.session.transport.write('one')
  void pair.opener.session.transport.write('two')
  await wait(250)
  expect(await read(pair.acceptor, 2)).toEqual(['one', 'two'])
  await pair.opener.session.transport.dispose()
  await expectClosed(pair)
})

test('a failed publication is repeated as soon as the hub reports a connection', async () => {
  const pair = await connected()
  let failures = 3
  pair.hub.beforePublish = async () => {
    if (failures-- > 0) throw new Error('connection lost')
  }
  const write = pair.opener.session.transport.write('one')
  await settle()
  await wait(250)
  await wait(500)
  await settle()
  pair.hub.fire({ type: 'connected' })
  await settle()
  await write
  await pair.opener.session.transport.dispose()
  await expectClosed(pair)
})

test.each([new TopicDeniedError(), new AuthorizationDeniedError()])(
  'a refused publication ends the session with $name',
  async (error) => {
    const pair = await connected()
    pair.hub.beforePublish = async () => {
      throw error
    }
    expect(await outcome(pair.opener.session.transport.write('one'))).toBe(error)
    expect(await outcome(pair.opener.session.transport.read())).toBe(error)
    expect(pair.opener.state.closed).toBe(true)
    pair.acceptor.session.close({ kind: 'error', error, notify: false })
    await expectClosed(pair)
  },
)

test('a hub that never takes a frame ends the session when it is idle', async () => {
  const pair = await connected({ opener: { idleTimeoutMs: 3000 } })
  pair.hub.beforePublish = async () => {
    throw new Error('connection lost')
  }
  const write = outcome(pair.opener.session.transport.write('one'))
  await wait(2999)
  expect(pair.opener.state.end).toBeUndefined()
  await wait(1)
  expect(await write).toEqual(failure('idle'))
  await wait(30_000)
  await expectClosed(pair)
})

test('an end frame that overtakes a message waits for it', async () => {
  const pair = await connected()
  const message = pair.opener.seal(encodeTunnelMessage('last'))
  pair.acceptor.session.receive(pair.opener.seal(encodeEndFrame(true)))
  expect(pair.acceptor.state.end).toBeUndefined()
  pair.acceptor.session.receive(message)
  expect(await read(pair.acceptor, 1)).toEqual(['last'])
  expect((await pair.acceptor.session.transport.read()).done).toBe(true)
  pair.opener.session.close({ kind: 'error', error: new Error('done'), notify: false })
  await expectClosed(pair)
})

test('missing last frames end the session with an error, not cleanly', async () => {
  const pair = await connected()
  await pair.opener.session.transport.write('one')
  pair.hub.route = () => []
  await pair.opener.session.transport.write('two')
  await pair.opener.session.transport.dispose()
  expect(await read(pair.acceptor, 1)).toEqual(['one'])
  const next = outcome(pair.acceptor.session.transport.read())
  await wait(30_000)
  expect(await next).toEqual(failure('idle'))
  await wait(2000)
  await expectClosed(pair)
})

test.each(['opener', 'acceptor'] as const)(
  'a stream from the %s longer than the idle time stays open',
  async (from) => {
    const pair = await connected({
      opener: { idleTimeoutMs: 3000 },
      acceptor: { idleTimeoutMs: 3000 },
    })
    const other = from === 'opener' ? 'acceptor' : 'opener'
    const before = sent(pair, pair[other]).length
    for (let index = 0; index < 20; index++) {
      await pair[from].session.transport.write(index)
      expect(await read(pair[other], 1)).toEqual([index])
      await wait(500)
    }
    expect([pair.opener.state.end, pair.acceptor.state.end]).toEqual([undefined, undefined])
    expect(sent(pair, pair[other]).length - before).toBeLessThanOrEqual(10)
    await wait(3000)
    expect([pair.opener.state.end, pair.acceptor.state.end]).toEqual(['error', 'error'])
    await expectClosed(pair)
  },
)

test('empty frames do not keep a session without messages open', async () => {
  const pair = await connected()
  await wait(29_999)
  expect(pair.opener.state.end).toBeUndefined()
  await wait(1)
  expect(pair.opener.state.end).toBe('error')
  await expectClosed(pair)
})

test('a side that keeps sending to a dead one ends', async () => {
  const pair = await connected({ opener: { idleTimeoutMs: 3000 } })
  pair.hub.route = (message) => (message.senderDID === pair.opener.did ? [message] : [])
  const results: Array<unknown> = []
  for (let index = 0; index < 4; index++) {
    results.push(await outcome(pair.opener.session.transport.write(index)))
    await wait(1000)
  }
  expect(results).toEqual(['done', 'done', 'done', failure('idle')])
  pair.acceptor.session.close({ kind: 'error', error: new Error('done'), notify: false })
  await expectClosed(pair)
})

test.each(['monotonicNow', 'now'] as const)(
  'a session ends after 24 hours by %s',
  async (clock) => {
    let ahead = 0
    const runtime = createRuntime({
      [clock]: () => (clock === 'now' ? Date.now() : performance.now()) + ahead,
    })
    const pair = await connected({
      opener: { runtime, idleTimeoutMs: 86_400_000 },
      acceptor: { idleTimeoutMs: 86_400_000 },
    })
    ahead = 86_400_000 - 61_000
    await wait(60_000)
    expect(pair.opener.state.end).toBeUndefined()
    await wait(60_000)
    expect(await outcome(pair.opener.session.transport.read())).toEqual(failure('expired'))
    pair.acceptor.session.close({ kind: 'error', error: new Error('done'), notify: false })
    await expectClosed(pair)
  },
)

test('a frame that does not open is dropped and logged once', async () => {
  const warn = vi.fn()
  const { getLogger } = await import('@sozai/log')
  const logger = getLogger(['test'])
  vi.spyOn(logger, 'warn').mockImplementation(warn)
  const pair = await connected({ acceptor: { logger } })
  pair.acceptor.session.receive(new Uint8Array([1, 2, 3]))
  const frame = pair.opener.seal(encodeTunnelMessage('good'))
  const forged = frame.slice()
  forged[forged.length - 1] = (forged.at(-1) ?? 0) ^ 1
  pair.acceptor.session.receive(forged)
  pair.acceptor.session.receive(frame)
  expect(await read(pair.acceptor, 1)).toEqual(['good'])
  expect(warn).toHaveBeenCalledOnce()
  for (const side of [pair.opener, pair.acceptor])
    side.session.close({ kind: 'error', error: new Error('done'), notify: false })
  await expectClosed(pair)
})

test('an unknown frame kind ends the session', async () => {
  const pair = await connected()
  pair.acceptor.session.receive(pair.opener.seal(new Uint8Array([9])))
  expect(await outcome(pair.acceptor.session.transport.read())).toEqual(failure('invalid'))
  pair.opener.session.close({ kind: 'error', error: new Error('done'), notify: false })
  await expectClosed(pair)
})

test('a value that is not JSON ends the session with its error', async () => {
  const pair = await connected()
  expect(await outcome(pair.opener.session.transport.write(1n))).toMatchObject({
    reason: 'TUNNEL_VALUE_INVALID',
  })
  expect(await outcome(pair.acceptor.session.transport.read())).toEqual(failure('peer'))
  await expectClosed(pair)
})

test('the opener repeats frame 0 until the acceptor is ready, and not behind other frames', async () => {
  const pair = await createTunnelPair(handles, { serve: false })
  await pair.opener.session.confirm()
  const first = sent(pair, pair.opener)[0]?.payload
  await wait(1999)
  expect(sent(pair, pair.opener)).toHaveLength(1)
  await wait(1)
  expect(sent(pair, pair.opener).map((params) => params.payload)).toEqual([first, first])
  const gate = Promise.withResolvers<void>()
  pair.hub.beforePublish = () => gate.promise
  void outcome(pair.opener.session.transport.write('one'))
  await wait(4000)
  expect(sent(pair, pair.opener)).toHaveLength(3)
  gate.resolve()
  await settle()
  await pair.acceptor.session.confirm()
  await settle()
  await wait(4000)
  expect(sent(pair, pair.opener)).toHaveLength(3)
  await pair.opener.session.transport.dispose()
  await expectClosed(pair)
})

test('an acceptor that never gets ready ends the opener after 10 s', async () => {
  const pair = await createTunnelPair(handles, { serve: false })
  await pair.opener.session.confirm()
  await wait(9999)
  expect(pair.opener.state.end).toBeUndefined()
  await wait(1)
  expect(await outcome(pair.opener.session.transport.read())).toEqual(failure('peer'))
  expect(await outcome(pair.acceptor.session.transport.read())).toEqual(failure('peer'))
  await expectClosed(pair)
})

test('a lost frame 0 of the acceptor is sent again with the same bytes', async () => {
  const pair = await createTunnelPair(handles)
  pair.hub.route = (message) => (message.senderDID === pair.acceptor.did ? [] : [message])
  await pair.opener.session.confirm()
  await settle()
  const [first] = pair.opener.frames
  expect(first).toBeUndefined()
  pair.hub.route = (message) => [message]
  const zero = sent(pair, pair.opener)[0]?.payload
  if (zero == null) throw new Error('Missing frame')
  pair.acceptor.session.receive(zero)
  await wait(999)
  pair.acceptor.session.receive(zero)
  expect(sent(pair, pair.acceptor)).toHaveLength(1)
  await wait(1)
  pair.acceptor.session.receive(zero)
  pair.acceptor.session.receive(zero)
  await settle()
  const replies = sent(pair, pair.acceptor).map((params) => params.payload)
  expect(replies).toHaveLength(2)
  expect(replies[1]).toEqual(replies[0])
  await wait(10_000)
  expect(pair.opener.state.end).toBeUndefined()
  await pair.opener.session.transport.dispose()
  await expectClosed(pair)
})

test('writes before confirm wait behind frame 0', async () => {
  const pair = await createTunnelPair(handles, { serve: false })
  await pair.opener.session.confirm()
  const write = pair.acceptor.session.transport.write('early')
  await settle()
  expect(sent(pair, pair.acceptor)).toHaveLength(0)
  await pair.acceptor.session.confirm()
  await write
  expect(await read(pair.opener, 1)).toEqual(['early'])
  await pair.opener.session.transport.dispose()
  await expectClosed(pair)
})

test('an end with an error reaches both sides at once and drops unsent writes', async () => {
  const pair = await connected()
  const gate = Promise.withResolvers<void>()
  pair.hub.beforePublish = () => gate.promise
  const writes = [1, 2, 3].map((value) => outcome(pair.opener.session.transport.write(value)))
  await settle()
  const error = new Error('stop')
  pair.opener.session.close({ kind: 'error', error, notify: true })
  pair.opener.session.close({ kind: 'clean' })
  pair.opener.session.close({ kind: 'error', error: new Error('late'), notify: true })
  expect(await Promise.all(writes)).toEqual([error, error, error])
  expect(await outcome(pair.opener.session.transport.read())).toBe(error)
  expect(await outcome(pair.opener.session.transport.write(4))).toBe(error)
  expect(pair.opener.state.closed).toBe(false)
  gate.resolve()
  await settle()
  expect(await outcome(read(pair.acceptor, 2))).toEqual(failure('peer'))
  await expectClosed(pair)
})

test('an end with an error waits at most 2 s for the hub', async () => {
  const pair = await connected()
  pair.hub.beforePublish = () => new Promise(() => {})
  void outcome(pair.opener.session.transport.write(1))
  await settle()
  pair.opener.session.close({ kind: 'error', error: new Error('stop'), notify: true })
  await wait(1999)
  expect(pair.opener.state.closed).toBe(false)
  await wait(1)
  expect(pair.opener.state.closed).toBe(true)
  pair.acceptor.session.close({ kind: 'error', error: new Error('done'), notify: false })
  await expectClosed(pair)
})

test('an end with an error sends nothing without a connection or when told not to', async () => {
  const pair = await connected({ opener: { isConnected: () => false } })
  const count = pair.hub.published.length
  pair.opener.session.close({ kind: 'error', error: new Error('stop'), notify: true })
  pair.acceptor.session.close({ kind: 'error', error: new Error('stop'), notify: false })
  await expectClosed(pair)
  expect(pair.hub.published).toHaveLength(count)
})

test('a clean end sends the accepted writes first and refuses new ones', async () => {
  const pair = await connected()
  const gate = Promise.withResolvers<void>()
  pair.hub.beforePublish = () => gate.promise
  const { transport } = pair.opener.session
  const writes = [1, 2, 3].map((value) => outcome(transport.write(value)))
  await settle()
  const disposed = transport.dispose()
  await settle()
  const late = outcome(transport.write(4))
  gate.resolve()
  await disposed
  expect(await Promise.all(writes)).toEqual(['done', 'done', 'done'])
  expect(await late).toEqual(failure('ended'))
  expect(await read(pair.acceptor, 3)).toEqual([1, 2, 3])
  expect((await pair.acceptor.session.transport.read()).done).toBe(true)
  await expectClosed(pair)
})

test('a clean end that takes longer than 5 s becomes an error', async () => {
  const pair = await connected()
  pair.hub.beforePublish = () => new Promise(() => {})
  const write = outcome(pair.opener.session.transport.write(1))
  await settle()
  const disposed = pair.opener.session.transport.dispose()
  await wait(4999)
  expect(pair.opener.state.closed).toBe(false)
  await wait(1)
  expect(await write).toEqual(failure('hub'))
  await wait(2000)
  await disposed
  pair.acceptor.session.close({ kind: 'error', error: new Error('done'), notify: false })
  await expectClosed(pair)
})

test('writes that wait when the other side ends reject, and unread messages stay readable', async () => {
  const pair = await connected()
  await pair.opener.session.transport.write('one')
  await pair.opener.session.transport.write('two')
  const gate = Promise.withResolvers<void>()
  pair.hub.beforePublish = (params) =>
    params.senderDID === pair.acceptor.did ? gate.promise : Promise.resolve()
  const writes = [1, 2].map((value) => outcome(pair.acceptor.session.transport.write(value)))
  await settle()
  await pair.opener.session.transport.dispose()
  expect(await Promise.all(writes)).toEqual([failure('ended'), failure('ended')])
  await wait(120_000)
  await pair.acceptor.session.transport.dispose()
  expect(await read(pair.acceptor, 2)).toEqual(['one', 'two'])
  expect((await pair.acceptor.session.transport.read()).done).toBe(true)
  gate.resolve()
  await expectClosed(pair)
})

test('a transport that was never used ends the session when it is disposed of', async () => {
  const pair = await connected()
  await pair.opener.session.transport.dispose()
  await settle()
  expect(pair.acceptor.state.end).toBe('remote')
  await pair.acceptor.session.transport.dispose()
  await expectClosed(pair)
})

test('a session can end before it is confirmed', async () => {
  const pair = await createTunnelPair(handles, { serve: false })
  await pair.opener.session.confirm()
  void outcome(pair.acceptor.session.transport.write('answer'))
  await settle()
  await pair.acceptor.session.transport.dispose()
  await pair.acceptor.session.confirm()
  expect(await read(pair.opener, 1)).toEqual(['answer'])
  expect((await pair.opener.session.transport.read()).done).toBe(true)
  await expectClosed(pair)
})

test('an error before confirm is told to the other side', async () => {
  const pair = await createTunnelPair(handles, { serve: false })
  await pair.opener.session.confirm()
  const error = new Error('serve failed')
  pair.acceptor.session.close({ kind: 'error', error, notify: true })
  await expect(pair.acceptor.session.confirm()).rejects.toBe(error)
  expect(await outcome(pair.opener.session.transport.read())).toEqual(failure('peer'))
  await expectClosed(pair)
})

test('a session releases its topic once', async () => {
  const pair = await connected()
  await pair.opener.session.transport.dispose()
  await pair.opener.session.transport.dispose()
  pair.opener.session.close({
    kind: 'error',
    error: new TunnelClosedError('stopped'),
    notify: true,
  })
  await expectClosed(pair)
  expect(pair.opener.release).toHaveBeenCalledOnce()
  expect(pair.acceptor.release).toHaveBeenCalledOnce()
})
