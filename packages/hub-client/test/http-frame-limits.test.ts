import { setTimeout } from 'node:timers/promises'
import { Client } from '@enkaku/client'
import { ClientTransport } from '@enkaku/http-fetch'
import { randomIdentity } from '@kokuin/token'
import { createHubServer } from '@kumiai/hub-http'
import {
  type HubProtocol,
  MAX_KEY_PACKAGE_LENGTH,
  MAX_KEY_PACKAGES_PER_UPLOAD,
  MAX_PAYLOAD_LENGTH,
} from '@kumiai/hub-protocol'
import type { AuthorizeHook } from '@kumiai/hub-server'
import { afterEach, expect, test } from 'vitest'

const TOPIC = 'A'.repeat(43)
const PAYLOAD = 'A'.repeat(MAX_PAYLOAD_LENGTH)
const cleanups: Array<() => Promise<unknown>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function start(
  options: {
    authorize?: AuthorizeHook
    transport?: {
      maxRequestBodySize?: number
      maxSessionBufferBytes?: number
      requestHeadroom?: boolean
    }
    slow?: boolean
  } = {},
) {
  const { requestHeadroom, ...serverTransportOptions } = options.transport ?? {}
  const identity = randomIdentity()
  const sessions: Array<string> = []
  const sizes: Array<{ kind: string; bytes: number }> = []
  const server = await createHubServer({
    authorize: options.authorize,
    db: ':memory:',
    identity,
    signReply: true,
    port: 0,
    hostname: '127.0.0.1',
    transport: {
      ...serverTransportOptions,
      onFrameWritten: ({ kind, bytes }) => {
        sizes.push({ kind, bytes })
      },
    },
  })
  cleanups.push(() => server.dispose())
  await server.listen()
  const connect = () => {
    const transport = new ClientTransport<HubProtocol>({
      url: `${server.url}/hub`,
      fetch: async (input, init) => {
        const requestInit =
          requestHeadroom && typeof init?.body === 'string'
            ? {
                ...init,
                body: init.body.padEnd(Math.ceil(Buffer.byteLength(init.body) * 1.25), ' '),
              }
            : init
        if (typeof requestInit?.body === 'string') {
          sizes.push({ kind: 'request', bytes: Buffer.byteLength(requestInit.body) })
        }
        const response = await fetch(input, requestInit)
        if (!response.headers.get('content-type')?.includes('text/event-stream')) {
          sizes.push({ kind: 'response', bytes: (await response.clone().arrayBuffer()).byteLength })
        }
        const sessionID = response.headers.get('enkaku-session-id')
        if (sessionID != null) sessions.push(sessionID)
        if (options.slow && response.body != null && sessionID != null) {
          return new Response(
            response.body.pipeThrough(
              new TransformStream<Uint8Array, Uint8Array>({
                async transform(chunk, controller) {
                  await setTimeout(10)
                  controller.enqueue(chunk)
                },
              }),
            ),
            { status: response.status, headers: response.headers },
          )
        }
        return response
      },
    })
    const caller = randomIdentity()
    const client = new Client<HubProtocol>({
      identity: caller,
      transport,
      serverID: identity.id,
    })
    cleanups.push(async () => {
      await client.dispose()
      await transport.dispose()
    })
    return { client, identity: caller }
  }
  return { connect, sessions, sizes }
}

test('publishes, pushes and fetches a maximum payload with signed HTTP messages', async () => {
  const { connect, sessions, sizes } = await start({ authorize: () => true })
  const { client: receiver } = connect()
  const { client: publisher, identity: publisherIdentity } = connect()
  await receiver.request('hub/v1/subscribe', { param: { topicID: TOPIC } })
  const channel = receiver.createChannel('hub/v1/receive', { param: {} })
  void channel.catch(() => {})
  const reader = channel.readable.getReader()
  const published = await publisher.request('hub/v1/publish', {
    param: { topicID: TOPIC, payload: PAYLOAD, retain: 'log' },
  })
  expect((await reader.read()).value).toMatchObject({
    payload: PAYLOAD,
    sequenceID: published.sequenceID,
  })
  const page = await receiver.request('hub/v1/topic/fetch', { param: { topicID: TOPIC } })
  expect(page.messages).toEqual([
    {
      topicID: TOPIC,
      senderDID: publisherIdentity.id,
      payload: PAYLOAD,
      sequenceID: published.sequenceID,
    },
  ])
  expect(sessions).toHaveLength(1)
  sizes.push({ kind: 'decoded page', bytes: Buffer.byteLength(JSON.stringify(page)) })
  console.info('maximum publish and push', sizes)
}, 20_000)

test.each(['A'])(
  'uploads a full maximum KeyPackage batch containing %j',
  async (character) => {
    const { connect, sizes } = await start()
    const { client } = connect()
    const keyPackages = Array.from({ length: MAX_KEY_PACKAGES_PER_UPLOAD }, (_, index) => {
      const prefix = String(index)
      return prefix + character.repeat(MAX_KEY_PACKAGE_LENGTH - prefix.length)
    })
    await expect(
      client.request('hub/v1/keypackage/upload', { param: { keyPackages } }),
    ).resolves.toEqual({ stored: MAX_KEY_PACKAGES_PER_UPLOAD })
    console.info('maximum KeyPackage upload', sizes)
  },
  20_000,
)

test('keeps a single session during a maximum payload burst read slowly', async () => {
  const { connect, sessions } = await start({ authorize: () => true, slow: true })
  const { client: receiver } = connect()
  const { client: publisher } = connect()
  await receiver.request('hub/v1/subscribe', { param: { topicID: TOPIC } })
  const channel = receiver.createChannel('hub/v1/receive', { param: {} })
  void channel.catch(() => {})
  const reader = channel.readable.getReader()
  const published = await Promise.all(
    Array.from({ length: 5 }, () => {
      return publisher.request('hub/v1/publish', {
        param: { topicID: TOPIC, payload: PAYLOAD, retain: 'log' },
      })
    }),
  )
  const received: Array<string> = []
  for (let index = 0; index < published.length; index++) {
    await setTimeout(50)
    const message = (await reader.read()).value
    expect(message?.payload).toBe(PAYLOAD)
    if (message == null) throw new Error('Receive stream ended during the burst')
    received.push(message.sequenceID)
    await channel.send({ ack: [message.sequenceID] })
  }
  expect(received).toEqual(published.map((message) => message.sequenceID).sort())
  const following = await publisher.request('hub/v1/publish', {
    param: { topicID: TOPIC, payload: 'AQID', retain: 'log' },
  })
  expect((await reader.read()).value).toMatchObject({
    sequenceID: following.sequenceID,
    payload: 'AQID',
  })
  expect(sessions).toHaveLength(1)
}, 20_000)

test('honours a caller request body limit', async () => {
  const { connect } = await start({ transport: { maxRequestBodySize: 1024 } })
  const { client } = connect()
  await expect(
    client.request('hub/v1/publish', { param: { topicID: TOPIC, payload: PAYLOAD } }),
  ).rejects.toThrow()
}, 20_000)

test('buffers a signed maximum frame before the receive body starts draining', async () => {
  const opened = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const written = Promise.withResolvers<void>()
  const dropped = Promise.withResolvers<void>()
  const drops: Array<string> = []
  let frames = 0
  const identity = randomIdentity()
  const server = await createHubServer({
    authorize: () => true,
    db: ':memory:',
    identity,
    signReply: true,
    transport: {
      onFrameWritten: (event) => {
        if (event.kind === 'sse' && event.bytes >= MAX_PAYLOAD_LENGTH && ++frames === 1) {
          written.resolve()
        }
      },
      onSessionDrop: (event) => {
        drops.push(event.reason)
        dropped.resolve()
      },
    },
  })
  cleanups.push(() => server.dispose())
  const connect = (hold: boolean) => {
    const transport = new ClientTransport<HubProtocol>({
      url: 'http://localhost/hub',
      fetch: async (input, init) => {
        const response = await server.app.fetch(new Request(input, init))
        if (hold && response.headers.has('enkaku-session-id')) {
          opened.resolve()
          await release.promise
        }
        return response
      },
    })
    const client = new Client<HubProtocol>({
      identity: randomIdentity(),
      serverID: identity.id,
      transport,
    })
    cleanups.push(async () => {
      await client.dispose()
      await transport.dispose()
    })
    return client
  }
  const receiver = connect(true)
  const publisher = connect(false)
  try {
    await receiver.request('hub/v1/subscribe', { param: { topicID: TOPIC } })
    const channel = receiver.createChannel('hub/v1/receive', { param: {} })
    void channel.catch(() => {})
    await opened.promise
    const published = await publisher.request('hub/v1/publish', {
      param: { topicID: TOPIC, payload: PAYLOAD, retain: 'log' },
    })
    await Promise.race([written.promise, dropped.promise])
    expect(drops).toEqual([])
    release.resolve()
    const reader = channel.readable.getReader()
    expect((await reader.read()).value).toMatchObject({
      sequenceID: published.sequenceID,
      payload: PAYLOAD,
    })
    await channel.send({ ack: [published.sequenceID] })
    expect(drops).toEqual([])
  } finally {
    release.resolve()
  }
}, 20_000)

test('reads twenty maximum frames completely in order at default HTTP limits', async () => {
  const { connect, sizes } = await start({ authorize: () => true })
  const { client } = connect()
  await client.request('hub/v1/subscribe', { param: { topicID: TOPIC } })
  const expected: Array<string> = []
  for (let index = 0; index < 20; index++) {
    const published = await client.request('hub/v1/publish', {
      param: { topicID: TOPIC, payload: PAYLOAD, retain: 'log' },
    })
    expected.push(published.sequenceID)
  }
  const received: Array<string> = []
  let after: string | undefined
  while (true) {
    const page = await client.request('hub/v1/topic/fetch', { param: { topicID: TOPIC, after } })
    if (after == null) {
      expect(page.messages.length).toBeGreaterThanOrEqual(1)
      const bytes = sizes.at(-1)?.bytes
      expect(bytes).toBeDefined()
      expect(bytes).toBeLessThanOrEqual(16 * 1024 * 1024)
      console.info('maximum frame page', { responseBytes: bytes, clientLimit: 16 * 1024 * 1024 })
    }
    for (const message of page.messages) {
      expect(message.payload).toBe(PAYLOAD)
      received.push(message.sequenceID)
    }
    after = page.messages.at(-1)?.sequenceID
    if (after == null || after === page.head) break
  }
  expect(received).toEqual(expected)
}, 90_000)

test('a maximum publish has twenty-five percent HTTP request headroom', async () => {
  const { connect } = await start({ authorize: () => true, transport: { requestHeadroom: true } })
  const { client } = connect()
  await expect(
    client.request('hub/v1/publish', {
      param: { topicID: TOPIC, payload: PAYLOAD, retain: 'log' },
    }),
  ).resolves.toHaveProperty('sequenceID')
})
