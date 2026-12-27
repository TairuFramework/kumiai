import type { ProtocolDefinition } from '@enkaku/protocol'
import { decodeFrame } from '@kumiai/hub-tunnel'
import { FakeHub } from '@kumiai/rpc-testing'
import { defer } from '@sozai/async'
import { afterEach, expect, test, vi } from 'vitest'

import {
  createDirectedClient,
  createInboxAcceptor,
  type InboundPath,
  type OpenedInbound,
} from '../src/directed.js'
import { decodeDirectedPayload } from '../src/directed-tag.js'
import { createHubMux } from '../src/hub-mux.js'

const protocol = {
  double: { type: 'request', param: { type: 'object' }, result: { type: 'object' } },
  feed: {
    type: 'stream',
    param: { type: 'object' },
    receive: { type: 'object' },
    result: { type: 'object' },
  },
} as const satisfies ProtocolDefinition

afterEach(() => {
  vi.useRealTimers()
})

function fixture() {
  const sealing = defer<void>()
  const sealed = defer<void>()
  const sent: Array<string> = []
  const handled: Array<unknown> = []
  const listeners = new Map<string, (message: OpenedInbound) => void>()
  const inbound =
    (topicID: string): InboundPath =>
    (listener) => {
      listeners.set(topicID, listener)
      return () => listeners.delete(topicID)
    }
  const mux = createHubMux({ hub: new FakeHub(), localDID: 'alice' })
  vi.spyOn(mux.mailbox, 'publish').mockImplementation(async ({ senderDID, topicID, payload }) => {
    const { frame } = decodeDirectedPayload(payload)
    const decoded = decodeFrame(frame)
    if (senderDID === 'alice') {
      sent.push(decoded.kind === 'message' ? decoded.body.payload.typ : decoded.kind)
    }
    const sequenceID = String(sent.length)
    listeners.get(topicID)?.({ sequenceID, senderDID, topicID, protocol: 'room', payload: frame })
    return { sequenceID }
  })
  const wrap = vi.fn(async ({ bytes }: { bytes: Uint8Array }) => {
    sealing.resolve()
    await sealed.promise
    return bytes
  })
  const directed = createDirectedClient<typeof protocol>({
    mux,
    localDID: 'alice',
    memberDID: 'bob',
    sendTopicID: 'bob-inbox',
    receiveTopicID: 'alice-inbox',
    inbound: inbound('alice-inbox'),
    wrap,
    protocol: 'room',
  })
  const acceptor = createInboxAcceptor({
    mux,
    localDID: 'bob',
    selfInboxTopic: 'bob-inbox',
    inbound: inbound('bob-inbox'),
    resolveSendTopic: () => 'alice-inbox',
    protocol,
    protocolName: 'room',
    handlers: {
      double: ({ param }) => {
        handled.push(param)
        return { doubled: true }
      },
      feed: async ({ param, signal }) => {
        handled.push(param)
        await new Promise<void>((resolve) => {
          signal.addEventListener('abort', () => resolve(), { once: true })
        })
        return {}
      },
    },
    wrap: async ({ bytes }) => bytes,
  })
  return {
    client: directed.client,
    wrap,
    sent,
    handled,
    sealing: sealing.promise,
    sealed,
    dispose: async () => {
      sealed.resolve()
      await directed.dispose()
      await acceptor.dispose()
      await mux.dispose()
    },
  }
}

test.each(['abort', 'timeout', 'dispose'] as const)(
  'a direct request ended by %s while it is encrypted is not sent',
  async (end) => {
    vi.useFakeTimers()
    const f = fixture()
    const controller = new AbortController()
    const request = f.client.request('double', {
      param: {},
      signal: controller.signal,
      timeout: 1000,
    })
    const ended = expect(request).rejects.toBeDefined()
    await f.sealing
    if (end === 'abort') controller.abort(new Error('Request aborted'))
    else if (end === 'timeout') await vi.advanceTimersByTimeAsync(1000)
    else void f.client.dispose()
    await ended
    f.sealed.resolve()
    await vi.advanceTimersByTimeAsync(0)
    await f.dispose()
    expect(f.sent.filter((kind) => kind !== 'session-end')).toEqual([])
    expect(f.handled).toEqual([])
  },
)

test('a direct stream aborted while it is encrypted is not opened', async () => {
  const f = fixture()
  try {
    const stream = f.client.createStream('feed', { param: {} })
    const ended = expect(stream).rejects.toBeDefined()
    await f.sealing
    stream.abort('Aborted')
    await ended
    f.sealed.resolve()
    expect(await f.client.request('double', { param: { n: 1 } })).toEqual({ doubled: true })
    expect(f.sent).toEqual(['request'])
    expect(f.handled).toEqual([{ n: 1 }])
  } finally {
    await f.dispose()
  }
})

test('a direct request ended behind an earlier one is not encrypted and later ones are answered', async () => {
  const f = fixture()
  const controller = new AbortController()
  try {
    const earlier = f.client.request('double', { param: { n: 1 } })
    await f.sealing
    const cancelled = f.client.request('double', { param: { n: 2 }, signal: controller.signal })
    const ended = expect(cancelled).rejects.toThrow('Request aborted')
    await new Promise<void>((resolve) => setImmediate(resolve))
    controller.abort(new Error('Request aborted'))
    await ended
    f.sealed.resolve()
    expect(await earlier).toEqual({ doubled: true })
    expect(await f.client.request('double', { param: { n: 3 } })).toEqual({ doubled: true })
    expect(f.sent).toEqual(['request', 'request'])
    expect(f.wrap).toHaveBeenCalledTimes(2)
    expect(f.handled).toEqual([{ n: 1 }, { n: 3 }])
  } finally {
    await f.dispose()
  }
})

test('a direct request ended after it was sent still sends its abort', async () => {
  const f = fixture()
  const controller = new AbortController()
  try {
    f.sealed.resolve()
    const stream = f.client.createStream('feed', { param: {}, signal: controller.signal })
    const ended = stream.catch(() => {})
    await f.sealing
    await vi.waitFor(() => expect(f.sent).toEqual(['stream']))
    controller.abort(new Error('Request aborted'))
    await ended
    await vi.waitFor(() => expect(f.sent).toEqual(['stream', 'abort']))
  } finally {
    await f.dispose()
  }
})

test.each(['after the first one ended', 'at once'] as const)(
  'an aborted direct request is not sent when a new one takes its ID %s',
  async (moment) => {
    const f = fixture()
    const controller = new AbortController()
    try {
      const first = f.client.request('double', {
        id: 'same',
        param: { n: 1 },
        signal: controller.signal,
      })
      const ended = expect(first).rejects.toThrow('Request aborted')
      await f.sealing
      controller.abort(new Error('Request aborted'))
      if (moment !== 'at once') await ended
      const second = f.client.request('double', { id: 'same', param: { n: 2 } })
      await ended
      f.sealed.resolve()
      expect(await second).toEqual({ doubled: true })
      expect(f.handled).toEqual([{ n: 2 }])
      expect(f.sent).toEqual(['request'])
    } finally {
      await f.dispose()
    }
  },
)
