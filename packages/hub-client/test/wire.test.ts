import { createTransportStream } from '@enkaku/http-fetch'
import { createUnsignedToken } from '@kokuin/token'
import type { HubProtocol } from '@kumiai/hub-protocol'
import { fromUTF } from '@sozai/codec'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { HubClient } from '../src/client.js'
import { createHubFetch } from '../src/fetch.js'

afterEach(() => vi.restoreAllMocks())

function sourceByteResponse(params: { chunks: Array<Uint8Array>; headers?: HeadersInit }) {
  let reads = 0
  let cancelled = false
  const response = new Response(
    new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          const chunk = params.chunks[reads++]
          if (chunk == null) controller.close()
          else controller.enqueue(chunk)
        },
        cancel() {
          cancelled = true
        },
      },
      { highWaterMark: 0 },
    ),
    { headers: params.headers },
  )
  const fetch: typeof globalThis.fetch = async () => response
  return { fetch, reads: () => reads, cancelled: () => cancelled }
}

function sourceResponse(params: { chunks: Array<string>; headers?: HeadersInit }) {
  return {
    ...sourceByteResponse({ ...params, chunks: params.chunks.map((chunk) => fromUTF(chunk)) }),
    text: params.chunks.join(''),
  }
}

describe('hub HTTP response decoding', () => {
  test.each(['json', 'text'] as const)(
    'native %s enforces the byte budget without an instance override',
    async (method) => {
      const source = sourceResponse({ chunks: ['"', 'x'.repeat(65), '"'] })
      const fetch = createHubFetch({ fetch: source.fetch, maxResponseBytes: 64 })
      const response = await fetch('https://hub.example/rpc')
      expect(Object.hasOwn(response, method)).toBe(false)
      expect(response[method]).toBe(Response.prototype[method])
      await expect(response[method]()).rejects.toThrow('Hub response exceeds byte limit')
      expect(source.cancelled()).toBe(true)
    },
  )

  test.each([Uint8Array.of(34, 0xc3, 10, 34), Uint8Array.of(34, 0xc3)])(
    'refuses malformed or truncated HTTP UTF-8 (%j)',
    async (bytes) => {
      const source = sourceByteResponse({ chunks: [bytes] })
      const fetch = createHubFetch({ fetch: source.fetch })
      await expect((await fetch('https://hub.example/rpc')).text()).rejects.toBeInstanceOf(
        TypeError,
      )
    },
  )

  test.each([undefined, '1'])(
    'refuses chunked bytes before parsing (content-length: %s)',
    async (length) => {
      const source = sourceResponse({
        chunks: ['["', 'x'.repeat(63), '"]'],
        headers: length == null ? undefined : { 'content-length': length },
      })
      const parse = vi.spyOn(JSON, 'parse')
      const fetch = createHubFetch({ fetch: source.fetch, maxResponseBytes: 64 })
      const response = await fetch('https://hub.example/rpc')
      await expect(response.json()).rejects.toThrow('Hub response exceeds byte limit')
      expect(parse.mock.calls.map(([text]) => text)).not.toContain(source.text)
      expect(source.reads()).toBe(2)
      expect(source.cancelled()).toBe(true)
    },
  )

  test('refuses an oversized declared body before reading it', async () => {
    const source = sourceResponse({ chunks: ['{}'], headers: { 'content-length': '65' } })
    const fetch = createHubFetch({ fetch: source.fetch, maxResponseBytes: 64 })
    const response = await fetch('https://hub.example/rpc')
    await expect(response.json()).rejects.toThrow('Hub response exceeds byte limit')
    expect(source.reads()).toBe(0)
    expect(source.cancelled()).toBe(true)
  })

  test('counts UTF-8 bytes rather than characters', async () => {
    const source = sourceResponse({ chunks: ['"éé"'] })
    const fetch = createHubFetch({ fetch: source.fetch, maxResponseBytes: 5 })
    await expect((await fetch('https://hub.example/rpc')).json()).rejects.toThrow(
      'Hub response exceeds byte limit',
    )
  })

  test('refuses an excessive collection before parsing or reading the tail', async () => {
    const source = sourceResponse({ chunks: ['{"messages":[', '0,'.repeat(500), '0', ']}'] })
    const parse = vi.spyOn(JSON, 'parse')
    const fetch = createHubFetch({ fetch: source.fetch })
    await expect((await fetch('https://hub.example/rpc')).json()).rejects.toThrow(
      'Hub response exceeds collection limit',
    )
    expect(parse.mock.calls.map(([text]) => text)).not.toContain(source.text)
    expect(source.reads()).toBe(3)
    expect(source.cancelled()).toBe(true)
  })

  test('bounds object members as well as array entries', async () => {
    const source = sourceResponse({
      chunks: [`{${Array.from({ length: 501 }, (_, n) => `"k${n}":0`).join(',')}}`],
    })
    const parse = vi.spyOn(JSON, 'parse')
    const fetch = createHubFetch({ fetch: source.fetch })
    await expect((await fetch('https://hub.example/rpc')).json()).rejects.toThrow(
      'Hub response exceeds collection limit',
    )
    expect(parse.mock.calls.map(([text]) => text)).not.toContain(source.text)
  })

  test('bounds nesting before parsing', async () => {
    const source = sourceResponse({ chunks: ['['.repeat(17), '0', ']'.repeat(17)] })
    const parse = vi.spyOn(JSON, 'parse')
    const fetch = createHubFetch({ fetch: source.fetch })
    await expect((await fetch('https://hub.example/rpc')).json()).rejects.toThrow(
      'Hub response exceeds nesting limit',
    )
    expect(parse.mock.calls.map(([text]) => text)).not.toContain(source.text)
    expect(source.cancelled()).toBe(true)
  })

  test('accepts a maximum-count page with escaped strings and split UTF-8', async () => {
    const page = {
      messages: Array.from({ length: 500 }, (_, n) => ({
        sequenceID: String(n).padStart(20, '0'),
        senderDID: 'did:key:z6MkhNrxDsT3NSm8HjhiHFMv8wYfLGkQhWKn6JTn1BRxZD4a',
        topicID: 'A'.repeat(43),
        payload: 'AQID',
      })),
      head: '00000000000000000499',
      oldest: '00000000000000000000',
      gap: false,
    }
    const text = JSON.stringify({ payload: { val: page }, note: 'é,{}[]"\\' })
    const bytes = fromUTF(text)
    const response = new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          const split = bytes.indexOf(0xc3) + 1
          controller.enqueue(bytes.subarray(0, split))
          controller.enqueue(bytes.subarray(split))
          controller.close()
        },
      }),
    )
    const fetch = createHubFetch({
      fetch: async () => response,
      maxResponseBytes: bytes.byteLength,
    })
    expect(await (await fetch('https://hub.example/rpc')).json()).toEqual(JSON.parse(text))
  })
})

describe('HubClient over HTTP', () => {
  test.each([500, 501])('bounds a page of %s messages at the decoder boundary', async (count) => {
    const page = {
      messages: Array.from({ length: count }, (_, index) => ({
        sequenceID: String(index).padStart(20, '0'),
        senderDID: 'did:key:z6MkhNrxDsT3NSm8HjhiHFMv8wYfLGkQhWKn6JTn1BRxZD4a',
        topicID: 'A'.repeat(43),
        payload: 'AQID',
      })),
      head: String(count - 1).padStart(20, '0'),
      oldest: '00000000000000000000',
      gap: false,
    }
    let wire: string | undefined
    const parse = vi.spyOn(JSON, 'parse')
    const client = new HubClient({
      url: 'https://hub.example/rpc',
      fetch: async (_input, init) => {
        const request = JSON.parse(String(init?.body)) as { payload: { rid: string } }
        wire = JSON.stringify({ payload: { typ: 'result', rid: request.payload.rid, val: page } })
        return new Response(wire)
      },
    })
    try {
      const call = client.fetchTopic({ topicID: 'A'.repeat(43), limit: 500 })
      expect(call.id).toEqual(expect.any(String))
      expect(call.procedure).toBe('hub/v1/topic/fetch')
      if (count === 500) {
        expect(await call).toEqual(page)
      } else {
        await expect(call).rejects.toBeInstanceOf(Error)
        expect(parse.mock.calls.map(([text]) => text)).not.toContain(wire)
      }
    } finally {
      await client.dispose()
    }
  })

  test('cancels an oversized HTTP response and rejects the pending call', async () => {
    let source: ReturnType<typeof sourceResponse> | undefined
    const client = new HubClient({
      url: 'https://hub.example/rpc',
      maxResponseBytes: 128,
      fetch: async (_input, init) => {
        const request = JSON.parse(String(init?.body)) as { payload: { rid: string } }
        source = sourceResponse({
          chunks: [
            `{"payload":{"typ":"result","rid":"${request.payload.rid}","val":`,
            ' '.repeat(129),
            '{"messages":[],"head":null,"oldest":null,"gap":false}}}',
          ],
        })
        return source.fetch('https://hub.example/rpc')
      },
    })
    try {
      await expect(client.fetchTopic({ topicID: 'A'.repeat(43) })).rejects.toBeInstanceOf(Error)
      expect(source?.cancelled()).toBe(true)
      expect(source?.reads()).toBe(2)
    } finally {
      await client.dispose()
    }
  })
})

describe('hub SSE response decoding', () => {
  test.each(['bytes', 'collections'])(
    'guards %s in SSE before releasing an event',
    async (bound) => {
      const data =
        bound === 'bytes' ? JSON.stringify('x'.repeat(129)) : JSON.stringify(Array(501).fill(0))
      const source = sourceResponse({ chunks: [`data: ${data}\n\n`] })
      const fetch = createHubFetch({
        fetch: source.fetch,
        maxResponseBytes: bound === 'bytes' ? 128 : 2048,
      })
      const response = await fetch('https://hub.example/rpc', {
        headers: { accept: 'text/event-stream' },
      })
      await expect(response.text()).rejects.toThrow(
        `Hub response exceeds ${bound === 'bytes' ? 'byte' : 'collection'} limit`,
      )
    },
  )

  test('accepts many bounded SSE events with split escapes, BOM and CRLF', async () => {
    const event = 'data: {"a":\r\ndata: ["\\",[]",1]}\r\n\r\n'
    const chunks = Array.from(`\ufeff${event.repeat(20)}`)
    const source = sourceResponse({ chunks })
    const fetch = createHubFetch({ fetch: source.fetch, maxResponseBytes: 64 })
    const response = await fetch('https://hub.example/rpc', {
      headers: { accept: 'text/event-stream' },
    })
    expect(await response.text()).toBe(event.repeat(20))
  })

  test.each(['bytes', 'collections'])(
    'refuses a fetch result smuggled through receive SSE (%s)',
    async (bound) => {
      let stream: ReadableStreamDefaultController<Uint8Array> | undefined
      let cancelled = false
      let wire: string | undefined
      const parse = vi.spyOn(JSON, 'parse')
      const frame = {
        sequenceID: '00000000000000000001',
        senderDID: 'did:key:sender',
        topicID: 'A'.repeat(43),
        payload: 'AQID',
      }
      const client = new HubClient({
        url: 'https://hub.example/rpc',
        maxResponseBytes: bound === 'bytes' ? 512 : 1024 * 1024,
        fetch: async (_input, init) => {
          const request = JSON.parse(String(init?.body)) as {
            payload: { typ: string; rid: string }
          }
          if (request.payload.typ === 'channel') {
            return new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  stream = controller
                  controller.enqueue(
                    fromUTF(
                      `data: ${JSON.stringify({ payload: { typ: 'receive', rid: request.payload.rid, val: frame } })}\n\n`,
                    ),
                  )
                },
                cancel() {
                  cancelled = true
                  stream = undefined
                },
              }),
              { headers: { 'enkaku-session-id': 'hub-test-session' } },
            )
          }
          if (request.payload.typ === 'request') {
            const page = {
              messages:
                bound === 'bytes'
                  ? [{ ...frame, payload: 'x'.repeat(1024) }]
                  : Array(501).fill(frame),
              head: frame.sequenceID,
              oldest: frame.sequenceID,
              gap: false,
            }
            wire = JSON.stringify({
              payload: { typ: 'result', rid: request.payload.rid, val: page },
            })
            stream?.enqueue(fromUTF(`data: ${wire}\n\n`))
          }
          return new Response(null, { status: 204 })
        },
      })
      const channel = client.receive()
      void channel.catch(() => {})
      const reader = channel.readable.getReader()
      try {
        expect((await reader.read()).value).toEqual(frame)
        await expect(client.fetchTopic({ topicID: frame.topicID })).rejects.toBeInstanceOf(Error)
        expect(parse.mock.calls.map(([text]) => text)).not.toContain(wire)
      } finally {
        reader.releaseLock()
        await client.dispose()
        stream?.close()
        expect(cancelled).toBe(true)
      }
    },
  )
})

test('counts collections across split escapes without counting quoted delimiters', async () => {
  const value = { 'escaped"key': Array.from({ length: 500 }, () => ['é,[]{}"\\,']) }
  const text = JSON.stringify(value)
  const source = sourceResponse({ chunks: Array.from(text) })
  const fetch = createHubFetch({ fetch: source.fetch })
  expect(await (await fetch('https://hub.example/rpc')).json()).toEqual(value)
})

test.each(['\r', '\n', '\r\n'])('counts SSE event bytes across %j delimiters', async (ending) => {
  const event = `: comment [ignored]${ending}other: []${ending}data: [0]${ending}${ending}`
  const source = sourceResponse({ chunks: Array.from(event.repeat(3)) })
  const fetch = createHubFetch({ fetch: source.fetch, maxResponseBytes: fromUTF(event).byteLength })
  expect(
    await (
      await fetch('https://hub.example/rpc', { headers: { accept: 'text/event-stream' } })
    ).text(),
  ).toBe(event.repeat(3))
})

test('enforces the default HTTP byte budget', async () => {
  const source = sourceResponse({ chunks: ['"', 'x'.repeat(16 * 1024 * 1024), '"'] })
  const fetch = createHubFetch({ fetch: source.fetch })
  await expect((await fetch('https://hub.example/rpc')).json()).rejects.toThrow(
    'Hub response exceeds byte limit',
  )
  expect(source.cancelled()).toBe(true)
})

test.each([0, -1, 1.5, Number.POSITIVE_INFINITY, Number.NaN])(
  'refuses an invalid byte budget (%s)',
  (maxResponseBytes) => {
    expect(() => createHubFetch({ maxResponseBytes })).toThrow(
      'Hub response byte limit must be a positive safe integer',
    )
  },
)

test.each(['\ufeff\ufeff', '\u00ef\u00bb\u00bf'])(
  'guards the first SSE event after prefix %j',
  async (prefix) => {
    const client = new HubClient({
      url: 'https://hub.example/rpc',
      fetch: async (_input, init) => {
        const request = JSON.parse(String(init?.body)) as { payload: { rid: string } }
        const data = JSON.stringify({
          payload: { typ: 'result', rid: request.payload.rid, val: Array(501).fill(0) },
        })
        return new Response(`${prefix}data: ${data}\n\n`, {
          headers: { 'enkaku-session-id': 'hub-test-session' },
        })
      },
    })
    try {
      await expect(client.receive()).rejects.toBeInstanceOf(Error)
    } finally {
      await client.dispose()
    }
  },
)

test('guards SSE selected through Request headers', async () => {
  const source = sourceResponse({ chunks: [`data: ${JSON.stringify(Array(501).fill(0))}\n\n`] })
  const fetch = createHubFetch({ fetch: source.fetch })
  const request = new Request('https://hub.example/rpc', {
    headers: { accept: 'text/event-stream' },
  })
  await expect((await fetch(request)).text()).rejects.toThrow(
    'Hub response exceeds collection limit',
  )
})

test('composes fetch guards while preserving the smaller byte budget', async () => {
  const source = sourceResponse({ chunks: ['"', 'x'.repeat(129), '"'] })
  const inner = createHubFetch({ fetch: source.fetch, maxResponseBytes: 128 })
  const outer = createHubFetch({ fetch: inner, maxResponseBytes: 1024 })
  const response = await outer('https://hub.example/rpc')
  await expect(response.json()).rejects.toThrow('Hub response exceeds byte limit')
})

test.each(['request', 'response'])(
  'recognises the SSE media type in %s headers',
  async (location) => {
    const source = sourceResponse({
      chunks: [`data: ${JSON.stringify(Array(501).fill(0))}\n\n`],
      headers:
        location === 'response'
          ? { 'content-type': 'TEXT/EVENT-STREAM; charset=utf-8' }
          : undefined,
    })
    const fetch = createHubFetch({ fetch: source.fetch })
    const response = await fetch(
      'https://hub.example/rpc',
      location === 'request' ? { headers: { accept: 'TEXT/EVENT-STREAM' } } : undefined,
    )
    await expect(response.text()).rejects.toThrow('Hub response exceeds collection limit')
  },
)

describe.each(['whole', 'split', 'bytewise'])('raw SSE UTF-8 (%s chunks)', (chunking) => {
  function chunks(bytes: Uint8Array): Array<Uint8Array> {
    if (chunking === 'whole') return [bytes]
    if (chunking === 'bytewise') return Array.from(bytes, (byte) => Uint8Array.of(byte))
    const split = bytes.indexOf(0xc3) + 1
    return [bytes.subarray(0, split), bytes.subarray(split)]
  }

  test.each(['\n', '\r', '\r\n'])(
    'refuses malformed UTF-8 before forwarding %j',
    async (ending) => {
      const source = sourceByteResponse({
        chunks: chunks(Uint8Array.of(0xc3, ...fromUTF(ending), 0xa9)),
      })
      const fetch = createHubFetch({ fetch: source.fetch })
      const response = await fetch('https://hub.example/rpc', {
        headers: { accept: 'text/event-stream' },
      })
      if (response.body == null) throw new Error('Missing SSE response body')
      const reader = response.body.getReader()
      try {
        // Even an incomplete lead byte must stay behind the decoder boundary.
        await expect(reader.read()).rejects.toBeInstanceOf(TypeError)
        await vi.waitFor(() => expect(source.cancelled()).toBe(true))
      } finally {
        reader.releaseLock()
      }
    },
  )

  test('refuses truncated UTF-8 at EOF before forwarding it', async () => {
    const source = sourceByteResponse({ chunks: chunks(Uint8Array.of(0xc3)) })
    const fetch = createHubFetch({ fetch: source.fetch })
    const response = await fetch('https://hub.example/rpc', {
      headers: { accept: 'text/event-stream' },
    })
    if (response.body == null) throw new Error('Missing SSE response body')
    const reader = response.body.getReader()
    try {
      await expect(reader.read()).rejects.toBeInstanceOf(TypeError)
    } finally {
      reader.releaseLock()
    }
  })

  test.each(['bytes', 'collections'])(
    'refuses raw-byte %s bypasses before Enkaku parses them',
    async (bound) => {
      const count = bound === 'bytes' ? 4 : 501
      const entry = bound === 'bytes' ? JSON.stringify('x'.repeat(96)) : '0'
      const lines = [
        'data: {"payload":{"typ":"result","rid":"raw-response","val":[',
        ...Array.from({ length: count }, (_, index) => {
          return `data: ${entry}${index === count - 1 ? ']}}' : ','}`
        }),
      ]
      const wire = lines.map((line) => line.slice(6)).join('\n')
      const parts = lines.flatMap((line) => [fromUTF(`${line}\n`), Uint8Array.of(0xc3, 10)])
      parts.push(fromUTF('\n'))
      const bytes = Uint8Array.from(parts.flatMap((part) => Array.from(part)))
      const source = sourceByteResponse({
        chunks: chunks(bytes),
        headers: { 'enkaku-session-id': 'raw-byte-session' },
      })
      const parse = vi.spyOn(JSON, 'parse')
      const stream = createTransportStream<HubProtocol>({
        url: 'https://hub.example/rpc',
        fetch: createHubFetch({
          fetch: source.fetch,
          maxResponseBytes: bound === 'bytes' ? 256 : 64 * 1024,
        }),
      })
      const reader = stream.readable.getReader()
      const writer = stream.writable.getWriter()
      try {
        await writer.write(
          createUnsignedToken({
            payload: { typ: 'channel', prc: 'hub/v1/receive', rid: 'raw-channel', prm: {} },
          }),
        )
        await expect(reader.read()).rejects.toThrow('SSE session disconnected')
        expect(parse.mock.calls.map(([text]) => text)).not.toContain(wire)
        await vi.waitFor(() => expect(source.cancelled()).toBe(true))
      } finally {
        reader.releaseLock()
        await writer.close()
      }
    },
  )

  test('accepts split multibyte UTF-8 and preserves delimiters', async () => {
    const text = 'data: {"value":"é😀"}\r\n\r\ndata: [1]\n\n'
    const source = sourceByteResponse({ chunks: chunks(fromUTF(text)) })
    const fetch = createHubFetch({ fetch: source.fetch, maxResponseBytes: 64 })
    const response = await fetch('https://hub.example/rpc', {
      headers: { accept: 'text/event-stream' },
    })
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(fromUTF(text))
  })
})
