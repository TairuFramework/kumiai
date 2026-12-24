import type { ProtocolDefinition } from '@enkaku/protocol'
import { EnkakuErrors } from '@enkaku/protocol'
import type { HubFrameMessageBody } from '@kumiai/hub-tunnel'
import * as hubTunnel from '@kumiai/hub-tunnel'
import { FakeHub } from '@kumiai/rpc-testing'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import {
  createDirectedClient,
  createInboxAcceptor,
  type InboundPath,
  type OpenedInbound,
} from '../src/directed.js'
import { createHubMux } from '../src/hub-mux.js'

const calls = [
  { typ: 'request', rid: 'request-1', prc: 'ping', prm: { n: 1 } },
  { typ: 'stream', rid: 'stream-1', prc: 'ping', prm: { n: 2 } },
  { typ: 'channel', rid: 'channel-1', prc: 'ping', prm: { n: 3 } },
  { typ: 'event', prc: 'notice', data: { n: 4 } },
  { typ: 'send', rid: 'channel-1', prc: 'ping', val: { n: 5 } },
  { typ: 'abort', rid: 'request-1', rsn: 'cancelled' },
]
const replies = [
  { typ: 'result', rid: 'request-2', val: { n: 6 } },
  { typ: 'receive', rid: 'channel-2', val: { n: 7 } },
  { typ: 'error', rid: 'request-3', ...EnkakuErrors.params('INVALID_MESSAGE'), msg: 'rejected' },
]
const protocol = {
  ping: { type: 'request', param: { type: 'object' }, result: { type: 'object' } },
  notice: { type: 'event', data: { type: 'object' } },
} as const satisfies ProtocolDefinition

afterEach(() => vi.restoreAllMocks())

test.each(['client', 'acceptor'] as const)(
  '%s receives only payloads travelling in its direction',
  async (side) => {
    const seen: Record<'client' | 'acceptor', Array<HubFrameMessageBody['payload']>> = {
      client: [],
      acceptor: [],
    }
    const createTunnel = hubTunnel.createHubTunnelTransport
    const spy = vi.spyOn(hubTunnel, 'createHubTunnelTransport').mockImplementation((params) => {
      const transport = createTunnel(params)
      const read = transport.read.bind(transport)
      const destination = typeof params.sessionID === 'string' ? 'client' : 'acceptor'
      vi.spyOn(transport, 'read').mockImplementation(async () => {
        const message = await read()
        if (!message.done) {
          seen[destination].push((message.value as HubFrameMessageBody).payload)
        }
        return message
      })
      return transport
    })
    const listeners = new Set<(message: OpenedInbound) => void>()
    const inbound: InboundPath = (listener) => {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
    const mux = createHubMux({ hub: new FakeHub(), localDID: 'alice' })
    mux.start()
    const directed = createDirectedClient<typeof protocol>({
      mux,
      localDID: 'alice',
      memberDID: 'bob',
      sendTopicID: 'bob-inbox',
      receiveTopicID: 'alice-inbox',
      inbound,
      wrap: async ({ bytes }) => bytes,
      protocol: 'rpc',
      runtime: createRuntime({ getRandomID: () => 'client-session' }),
    })
    const acceptor = createInboxAcceptor({
      mux,
      localDID: 'alice',
      selfInboxTopic: 'alice-inbox',
      inbound,
      resolveSendTopic: () => 'bob-inbox',
      protocol,
      protocolName: 'rpc',
      handlers: { ping: () => ({}), notice: () => {} },
      wrap: async ({ bytes }) => bytes,
    })
    let seq = 0
    const deliver = (params: { sessionID: string; payload: HubFrameMessageBody['payload'] }) => {
      const message: OpenedInbound = {
        sequenceID: String(seq),
        senderDID: 'bob',
        topicID: 'alice-inbox',
        protocol: 'rpc',
        payload: hubTunnel.encodeFrame({
          v: 1,
          sessionID: params.sessionID,
          seq: seq++,
          kind: 'message',
          body: { header: { typ: 'JWT', alg: 'none' }, payload: params.payload },
        }),
      }
      for (const listener of listeners) listener(message)
    }
    try {
      for (const payload of calls) deliver({ sessionID: 'client-session', payload })
      for (const payload of replies) deliver({ sessionID: 'client-session', payload })
      deliver({
        sessionID: 'another-client-session',
        payload: { typ: 'result', rid: 'foreign-request', val: { n: 99 } },
      })
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(seen[side]).toEqual(side === 'client' ? replies : calls)
    } finally {
      await directed.dispose()
      await acceptor.dispose()
      await mux.dispose()
      spy.mockRestore()
    }
  },
)

test.each([true, false])(
  'drops delayed calls while end is held (handler pending=%s)',
  async (pending) => {
    const hub = new FakeHub()
    const mux = createHubMux({ hub, localDID: 'alice' })
    mux.start()
    const end = Promise.withResolvers<{ sequenceID: string }>()
    const started = Promise.withResolvers<void>()
    const handler = Promise.withResolvers<void>()
    let runs = 0
    let deliver!: (message: OpenedInbound) => void
    const acceptor = createInboxAcceptor({
      mux,
      localDID: 'alice',
      selfInboxTopic: 'in',
      inbound: (listener) => {
        deliver = listener
        return () => {}
      },
      resolveSendTopic: () => 'out',
      protocol,
      protocolName: 'rpc',
      handlers: {
        ping: async () => {
          if (++runs === 1 && pending) await handler.promise
          return {}
        },
        notice: () => {},
      },
      wrap: async ({ bytes }) => bytes,
    })
    vi.spyOn(hub, 'publish')
      .mockRejectedValueOnce(new Error('offline'))
      .mockImplementation(() => {
        started.resolve()
        return end.promise
      })
    const { encodeFrame } = hubTunnel
    const send = (seq: number, senderDID = 'bob') => {
      const payload = encodeFrame({
        v: 1,
        sessionID: 'old',
        seq,
        kind: 'message',
        body: {
          header: { typ: 'JWT', alg: 'none' },
          payload: { typ: 'request', rid: String(seq), prc: 'ping', prm: {} },
        },
      })
      deliver({
        sequenceID: String(seq),
        senderDID,
        topicID: 'in',
        protocol: 'rpc',
        payload,
      })
    }
    try {
      if (pending) send(0)
      send(1)
      await started.promise
      await new Promise<void>((resolve) => setImmediate(resolve))
      const stamp = vi.spyOn(hubTunnel, 'encodeFrame')
      send(2)
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(runs).toBe(pending ? 2 : 1)
      expect(stamp).not.toHaveBeenCalled()
      send(0, 'carol')
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(runs).toBe(pending ? 3 : 2)
    } finally {
      handler.resolve()
      end.resolve({ sequenceID: 'end' })
      await acceptor.dispose()
      await mux.dispose()
    }
  },
)

function directedFixture() {
  const closed = Promise.withResolvers<void>()
  const hub = new FakeHub()
  const mux = createHubMux({ hub, localDID: 'alice' })
  mux.start()
  let deliver!: (message: OpenedInbound) => void
  const directed = createDirectedClient<typeof protocol>({
    mux,
    localDID: 'alice',
    memberDID: 'bob',
    sendTopicID: 'out',
    receiveTopicID: 'in',
    inbound: (listener) => {
      deliver = listener
      return () => closed.resolve()
    },
    wrap: async ({ bytes }) => bytes,
    protocol: 'rpc',
    runtime: createRuntime({ getRandomID: () => 'session' }),
  })
  return {
    hub,
    closed: closed.promise,
    directed,
    client: directed.client,
    send(frame: hubTunnel.HubFrame) {
      deliver({
        senderDID: 'bob',
        topicID: 'in',
        protocol: 'rpc',
        sequenceID: String(frame.seq),
        payload: hubTunnel.encodeFrame(frame),
      })
    },
    async dispose() {
      await directed.dispose()
      await mux.dispose()
    },
  }
}

test('a failed publish rejects the writer and reports the cause to earlier callers', async () => {
  const { client, hub, dispose } = directedFixture()
  try {
    const errors: Array<Error> = []
    client.events.on('transportError', ({ error }) => {
      errors.push(error)
    })

    const offline = new Error('offline')
    const publish = hub.publish.bind(hub)
    vi.spyOn(hub, 'publish').mockImplementationOnce(publish).mockRejectedValueOnce(offline)
    const results = await Promise.allSettled([
      client.request('ping', { param: {} }),
      client.request('ping', { param: {} }),
    ])
    await client.disposed
    expect(errors).toHaveLength(1)
    const failure = errors[0]?.cause
    expect(failure instanceof Error && failure.cause).toBe(offline)
    expect(results[0]).toMatchObject({ status: 'rejected', reason: { reason: 'CONNECTION_LOST' } })
    expect(results[0].status === 'rejected' && results[0].reason.cause).toBe(errors[0])
    expect(results[1]).toMatchObject({ status: 'rejected', reason: { reason: 'CONNECTION_LOST' } })
    expect(results[1].status === 'rejected' && results[1].reason.cause).toBe(offline)
  } finally {
    await dispose()
  }
})

test('drains a burst of replies before session end', async () => {
  const { client, send, dispose, closed, directed } = directedFixture()
  try {
    const values = Array.from({ length: 8 }, (_, n) => ({ n }))
    const pending = Promise.all(
      values.map((param, n) => client.request('ping', { id: String(n), param })),
    )
    await new Promise<void>((resolve) => setImmediate(resolve))
    for (const [seq, val] of values.entries()) {
      send({
        v: 1,
        sessionID: 'session',
        seq,
        kind: 'message',
        body: {
          header: { typ: 'JWT', alg: 'none' },
          payload: { typ: 'result', rid: String(seq), val },
        },
      })
    }
    send({ v: 1, sessionID: 'session', seq: values.length, kind: 'session-end' })
    await closed
    expect(directed.closed).toBe(true)
    expect(client.signal.aborted).toBe(false)
    expect(await pending).toEqual(values)
  } finally {
    await dispose()
  }
})
