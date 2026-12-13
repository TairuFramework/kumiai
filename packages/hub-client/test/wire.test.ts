import { describe, expect, test } from 'vitest'

import { HubClient, HubProtocolError } from '../src/index.js'

const topicID = 'A'.repeat(43)
const message = {
  sequenceID: '1',
  senderDID: 'did:key:sender',
  topicID,
  payload: 'AQID',
}

function reply(init: RequestInit | undefined, value: unknown): string {
  const request = JSON.parse(String(init?.body)) as { payload: { rid: string } }
  return JSON.stringify({ payload: { typ: 'result', rid: request.payload.rid, val: value } })
}

describe('HubClient topic fetch requests', () => {
  test.each([{ topicID, liveHead: true as const }, { topicID }, { topicID, node: 'P'.repeat(43) }])(
    'serialises topic fetch options %j',
    async (params) => {
      const page = { messages: [], head: '1', oldest: null, gap: false }
      let requestParams: unknown
      const client = new HubClient({
        url: 'https://hub.example/rpc',
        fetch: async (_input, init) => {
          const request = JSON.parse(String(init?.body)) as { payload: { prm: unknown } }
          requestParams = request.payload.prm
          return new Response(reply(init, page))
        },
      })
      try {
        await expect(client.fetchTopic(params)).resolves.toEqual(page)
        expect(requestParams).toEqual(params)
      } finally {
        await client.dispose()
      }
    },
  )
})

describe('HubClient HTTP response validation', () => {
  test.each([500, 501])('validates a topic page with %s messages', async (count) => {
    const page = { messages: Array(count).fill(message), head: '1', oldest: '1', gap: false }
    const client = new HubClient({
      url: 'https://hub.example/rpc',
      fetch: async (_input, init) => new Response(reply(init, page)),
    })
    try {
      const call = client.fetchTopic({ topicID, limit: 500 })
      expect(call.id).toEqual(expect.any(String))
      expect(call.procedure).toBe('hub/v1/topic/fetch')
      expect(call.abort).toEqual(expect.any(Function))
      expect(call.signal).toBeInstanceOf(AbortSignal)
      if (count === 500) await expect(call).resolves.toEqual(page)
      else await expect(call).rejects.toThrow('Invalid topic fetch response')
    } finally {
      await client.dispose()
    }
  })

  test.each([10, 11])('validates a response with %s key packages', async (count) => {
    const value = { keyPackages: Array(count).fill('package') }
    const client = new HubClient({
      url: 'https://hub.example/rpc',
      fetch: async (_input, init) => new Response(reply(init, value)),
    })
    try {
      const call = client.fetchKeyPackages({ did: message.senderDID, count: 10 })
      expect(call.procedure).toBe('hub/v1/keypackage/fetch')
      if (count === 10) await expect(call).resolves.toEqual(value)
      else await expect(call).rejects.toThrow('Invalid key package fetch response')
    } finally {
      await client.dispose()
    }
  })

  test.each([128, 4096])(
    'passes maxResponseBytes=%s to the transport',
    async (maxResponseBytes) => {
      const page = {
        messages: [{ ...message, payload: 'A'.repeat(512) }],
        head: '1',
        oldest: '1',
        gap: false,
      }
      const client = new HubClient({
        url: 'https://hub.example/rpc',
        maxResponseBytes,
        fetch: async (_input, init) => new Response(reply(init, page)),
      })
      try {
        const call = client.fetchTopic({ topicID })
        if (maxResponseBytes === 128) await expect(call).rejects.toThrow()
        else await expect(call).resolves.toEqual(page)
      } finally {
        await client.dispose()
      }
    },
  )

  test.each([128, 4096])('passes maxEventBytes=%s to the transport', async (maxEventBytes) => {
    const frame = { ...message, payload: 'A'.repeat(512) }
    const client = new HubClient({
      url: 'https://hub.example/rpc',
      maxEventBytes,
      fetch: async (_input, init) => {
        const request = JSON.parse(String(init?.body)) as { payload: { rid: string } }
        const event = { payload: { typ: 'receive', rid: request.payload.rid, val: frame } }
        return new Response(`data: ${JSON.stringify(event)}\n\n`, {
          headers: { 'enkaku-session-id': 'hub-test-session' },
        })
      },
    })
    const channel = client.receive()
    void channel.catch(() => {})
    const reader = channel.readable.getReader()
    try {
      if (maxEventBytes === 128) {
        await expect(channel).rejects.toThrow('Transport read failed')
        expect(await reader.read()).toEqual({ done: true, value: undefined })
      } else {
        expect((await reader.read()).value).toEqual(frame)
      }
    } finally {
      reader.releaseLock()
      await client.dispose()
    }
  })
})

const requestCases = [
  [
    'publish',
    (client: HubClient) => client.publish({ topicID, payload: new Uint8Array() }),
    { sequenceID: '1' },
  ],
  [
    'subscribe',
    (client: HubClient) => client.subscribe({ topicID }),
    { subscribed: true, generation: '1' },
  ],
  ['unsubscribe', (client: HubClient) => client.unsubscribe({ topicID }), { unsubscribed: true }],
  [
    'upload',
    (client: HubClient) => client.uploadKeyPackages({ keyPackages: ['kp'] }),
    { stored: 1 },
  ],
  [
    'last resort upload',
    (client: HubClient) => client.uploadLastResortKeyPackage({ keyPackage: 'kp' }),
    { stored: 1 },
  ],
  ['status', (client: HubClient) => client.keyPackageStatus(), { count: 1, lastResort: null }],
  [
    'register wake',
    (client: HubClient) =>
      client.registerWake({
        kind: 'expo',
        endpoint: 'endpoint',
        publicKey: 'key',
        authSecret: 'secret',
      }),
    { registered: true },
  ],
  ['unregister wake', (client: HubClient) => client.unregisterWake(), { unregistered: true }],
] as const

test.each(requestCases)('validates every %s result', async (_name, invoke, valid) => {
  for (const value of [valid, { unexpected: [['array']] }]) {
    const client = new HubClient({
      url: 'https://hub.example/rpc',
      fetch: async (_input, init) => new Response(reply(init, value)),
    })
    try {
      const call = invoke(client)
      expect(call.id).toEqual(expect.any(String))
      expect(call.abort).toEqual(expect.any(Function))
      expect(call.signal).toBeInstanceOf(AbortSignal)
      if (value === valid) await expect(call).resolves.toEqual(valid)
      else await expect(call).rejects.toBeInstanceOf(HubProtocolError)
    } finally {
      await client.dispose()
    }
  }
})

test.each([
  { payload: [['unexpected']] },
  { ...message, payload: [['secret-payload-bytes']] },
  { ...message, unexpected: [] },
])('invalid SSE frame rejects a pending read promptly: %j', async (frame) => {
  let emitFrame: (() => void) | undefined
  let ready: (() => void) | undefined
  const connected = new Promise<void>((resolve) => {
    ready = resolve
  })
  const client = new HubClient({
    url: 'https://hub.example/rpc',
    fetch: async (_input, init) => {
      const request = JSON.parse(String(init?.body)) as { payload: { rid: string } }
      return new Response(
        new ReadableStream({
          start(controller) {
            emitFrame = () =>
              controller.enqueue(
                new TextEncoder().encode(
                  `data: ${JSON.stringify({ payload: { typ: 'receive', rid: request.payload.rid, val: frame } })}\n\n`,
                ),
              )
            ready?.()
          },
        }),
        { headers: { 'enkaku-session-id': 'hub-test-session' } },
      )
    },
  })
  const channel = client.receive()
  void channel.catch(() => {})
  const reader = channel.readable.getReader()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const pendingRead = reader.read()
    await connected
    emitFrame?.()
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Pending read timed out')), 500)
    })
    const error = await Promise.race([pendingRead, timeout]).catch((error: unknown) => error)
    expect(error).toBeInstanceOf(HubProtocolError)
    if (!(error instanceof HubProtocolError)) throw error
    expect(error.procedure).toBe('hub/v1/receive')
    expect(error.issues.length).toBeGreaterThan(0)
    expect(error.issues[0]).toEqual({ message: expect.any(String), path: expect.any(Array) })
    expect(error).not.toHaveProperty('cause')
    expect(error).not.toHaveProperty('value')
    expect(JSON.stringify(error)).not.toContain('secret-payload-bytes')
    await expect(reader.closed).rejects.toBe(error)
  } finally {
    if (timer != null) clearTimeout(timer)
    reader.releaseLock()
    await client.dispose()
  }
})

test.each([{}, { unexpected: [] }])('validates the receive channel result %j', async (value) => {
  const client = new HubClient({
    url: 'https://hub.example/rpc',
    fetch: async (_input, init) =>
      new Response(`data: ${reply(init, value)}\n\n`, {
        headers: { 'enkaku-session-id': 'hub-test-session' },
      }),
  })
  try {
    const channel = client.receive()
    if ('unexpected' in value) await expect(channel).rejects.toBeInstanceOf(HubProtocolError)
    else await expect(channel).resolves.toEqual({})
  } finally {
    await client.dispose()
  }
})

test('HubClient forwards caller nodes on publication and accepts tagged frames', async () => {
  const node = 'P'.repeat(43)
  const frame = { ...message, node }
  const page = { messages: [frame], head: '1', oldest: '1', gap: false }
  const requests: Array<{ prc: string; prm: { node?: string } }> = []
  const client = new HubClient({
    url: 'https://hub.example/rpc',
    fetch: async (_input, init) => {
      const request = JSON.parse(String(init?.body)) as {
        payload: { prc: string; prm: { node?: string }; rid: string }
      }
      requests.push(request.payload)
      if (request.payload.prc === 'hub/v1/receive') {
        return new Response(
          `data: ${JSON.stringify({ payload: { typ: 'receive', rid: request.payload.rid, val: frame } })}\n\n`,
          { headers: { 'enkaku-session-id': 'node-session' } },
        )
      }
      return new Response(
        reply(init, request.payload.prc === 'hub/v1/publish' ? { sequenceID: '1' } : page),
      )
    },
  })
  try {
    await client.publish({ topicID, payload: new Uint8Array([1]), node })
    expect(requests[0]?.prm.node).toBe(node)
    expect((await client.fetchTopic({ topicID, node })).messages[0]).toEqual(frame)
    expect(requests[1]?.prm.node).toBe(node)
    const channel = client.receive()
    void channel.catch(() => {})
    const reader = channel.readable.getReader()
    expect((await reader.read()).value).toEqual(frame)
    reader.releaseLock()
  } finally {
    await client.dispose()
  }
})
