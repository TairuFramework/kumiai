import { Client } from '@enkaku/client'
import { ClientTransport } from '@enkaku/http-fetch'
import { decodeMessage } from '@enkaku/transport'
import { randomIdentity } from '@kokuin/token'
import type { HubProtocol } from '@kumiai/hub-protocol'
import { fromUTF, toB64U, toUTF } from '@sozai/codec'
import { createRuntime } from '@sozai/runtime'
import { expect, onTestFinished, test } from 'vitest'

import { HubClient } from '../src/client.js'
import { HubProtocolError } from '../src/errors.js'
import { createHubLike } from '../src/hub-like.js'
import { startTestRelay, type TestRelay } from './support/relay.js'

const topicID = toB64U(new Uint8Array(32).fill(7))
const secret = 'text-of-the-reply'

type WireMessage = { payload: { typ?: string; prc?: string; val?: unknown } }
type Rewrite = (value: unknown) => unknown

function rewriteEvents(rewrite: Rewrite): TransformStream<string, string> {
  let pending = ''
  return new TransformStream({
    transform(chunk, controller) {
      const events = `${pending}${chunk}`.split('\n\n')
      pending = events.pop() ?? ''
      for (const event of events) {
        const lines = event.split('\n').map((line) => {
          if (!line.startsWith('data:')) return line
          const message = decodeMessage<WireMessage>(JSON.parse(line.slice(5)))
          if (message.payload.typ !== 'receive') return line
          const payload = { ...message.payload, val: rewrite(message.payload.val) }
          return `data: ${JSON.stringify({ payload })}`
        })
        controller.enqueue(`${lines.join('\n')}\n\n`)
      }
    },
  })
}

function createDevice(relay: TestRelay, identity = randomIdentity()): HubClient {
  const client = new HubClient({
    identity,
    serverID: relay.identity.id,
    verifyReply: false,
    url: relay.url,
    fetch: async (input, init) => relay.fetch(new Request(input, init)),
  })
  onTestFinished(() => client.dispose())
  return client
}

async function connect() {
  const relay = await startTestRelay({ authorize: () => true, listen: false })
  const identity = randomIdentity()
  const rewrites = new Map<string, Rewrite>()
  const called = new Set<string>()
  const hub = createHubLike({
    runtime: createRuntime(),
    localDID: identity.id,
    backoffBaseMs: 1,
    backoffMaxMs: 1,
    backoffJitter: 0,
    createClient: () =>
      new Client<HubProtocol>({
        identity,
        serverID: relay.identity.id,
        verifyReply: false,
        transport: new ClientTransport<HubProtocol>({
          url: relay.url,
          fetch: async (input, init) => {
            const request = new Request(input, init)
            const sent =
              request.method === 'POST'
                ? decodeMessage<WireMessage>(await request.clone().json())
                : undefined
            if (sent?.payload.prc != null) called.add(sent.payload.prc)
            const response = await relay.fetch(request)
            const rewrite = rewrites.get(sent?.payload.prc ?? '')
            if (rewrite == null) return response
            if (response.headers.get('content-type')?.startsWith('text/event-stream')) {
              const body = response.body
                ?.pipeThrough(new TextDecoderStream())
                .pipeThrough(rewriteEvents(rewrite))
                .pipeThrough(new TextEncoderStream())
              return new Response(body, response)
            }
            const reply = decodeMessage<WireMessage>(await response.json())
            const payload = { ...reply.payload, val: rewrite(reply.payload.val) }
            return new Response(JSON.stringify({ payload }), response)
          },
        }),
      }),
  })
  onTestFinished(async () => {
    await hub.dispose()
    await relay.close()
  })
  const publish = (text: string) =>
    hub.publish({ senderDID: identity.id, topicID, payload: fromUTF(text), retain: 'log' })
  return { called, hub, publish, relay, rewrites, subscriberDID: identity.id }
}

async function captureError(call: () => unknown): Promise<unknown> {
  try {
    await call()
  } catch (error) {
    return error
  }
}

function expectRefusal(error: unknown, procedure: string): void {
  expect(error).toBeInstanceOf(HubProtocolError)
  if (!(error instanceof HubProtocolError)) throw error
  expect(error.procedure).toBe(procedure)
  expect(JSON.stringify([error.message, error.issues])).not.toContain(secret)
}

test('accepts what a hub answers to every procedure it calls', async () => {
  const { called, hub, publish, relay, subscriberDID } = await connect()
  const messages = hub.receive({ subscriberDID })[Symbol.asyncIterator]()
  await hub.subscribe({ subscriberDID, topicID })
  const { sequenceID } = await publish('hello')
  const page = await hub.fetchTopic({ subscriberDID, topicID })
  expect(page).toMatchObject({ messages: [{ sequenceID }], head: sequenceID, gap: false })
  const received = await createDevice(relay).publish({ topicID, payload: fromUTF('hello back') })
  expect((await messages.next()).value).toMatchObject(received)
  await hub.unsubscribe?.({ subscriberDID, topicID })
  expect([...called].sort()).toEqual([
    'hub/v1/publish',
    'hub/v1/receive',
    'hub/v1/subscribe',
    'hub/v1/topic/fetch',
    'hub/v1/unsubscribe',
  ])
})

test('refuses a wrong result of a publication', async () => {
  const { publish, rewrites } = await connect()
  rewrites.set('hub/v1/publish', () => ({ sequenceID: [secret] }))
  expectRefusal(await captureError(() => publish('hello')), 'hub/v1/publish')
  rewrites.clear()
  await expect(publish('hello again')).resolves.toEqual({ sequenceID: expect.any(String) })
})

test('refuses a wrong page of a topic', async () => {
  const { hub, publish, rewrites, subscriberDID } = await connect()
  await hub.subscribe({ subscriberDID, topicID })
  await publish('hello')
  rewrites.set('hub/v1/topic/fetch', (page) => ({ ...Object(page), head: [secret] }))
  const failure = await captureError(() => hub.fetchTopic({ subscriberDID, topicID }))
  expectRefusal(failure, 'hub/v1/topic/fetch')
})

test('refuses a wrong result of a subscription, and keeps the topic for a later attempt', async () => {
  const { hub, rewrites, subscriberDID } = await connect()
  await hub.subscribe({ subscriberDID, topicID: toB64U(new Uint8Array(32).fill(8)) })
  rewrites.set('hub/v1/subscribe', () => ({ subscribed: true, generation: [secret] }))
  const failure = await captureError(() => hub.subscribe({ subscriberDID, topicID }))
  expectRefusal(failure, 'hub/v1/subscribe')
  rewrites.clear()
  await expect(hub.subscribe({ subscriberDID, topicID })).resolves.toBeUndefined()
})

test('refuses a wrong result of the end of a subscription', async () => {
  const { hub, rewrites, subscriberDID } = await connect()
  await hub.subscribe({ subscriberDID, topicID })
  rewrites.set('hub/v1/unsubscribe', () => ({ unsubscribed: secret }))
  const failure = await captureError(() => hub.unsubscribe?.({ subscriberDID, topicID }))
  expectRefusal(failure, 'hub/v1/unsubscribe')
})

test('does not deliver a wrong frame, and reads the message again on the next connection', async () => {
  const { hub, relay, rewrites, subscriberDID } = await connect()
  const seen: Array<unknown> = []
  rewrites.set('hub/v1/receive', (frame) => {
    seen.push(frame)
    return seen.length === 1 ? { ...Object(frame), senderDID: [secret] } : frame
  })
  const messages = hub.receive({ subscriberDID })[Symbol.asyncIterator]()
  await hub.subscribe({ subscriberDID, topicID })
  const other = createDevice(relay)
  const { sequenceID } = await other.publish({ topicID, payload: fromUTF('hello') })
  const { value } = await messages.next()
  expect(value).toMatchObject({ sequenceID })
  expect(toUTF(value.payload)).toBe('hello')
  expect(seen).toHaveLength(2)
})

test('a receive channel that another connection of the device replaces ends with its result', async () => {
  const relay = await startTestRelay({ authorize: () => true, listen: false })
  onTestFinished(() => relay.close())
  const identity = randomIdentity()
  const first = createDevice(relay, identity)
  await first.subscribe({ topicID })
  const replaced = first.receive()
  await createDevice(relay).publish({ topicID, payload: fromUTF('hello') })
  await replaced.readable.getReader().read()
  createDevice(relay, identity)
    .receive()
    .catch(() => {})
  await expect(replaced).resolves.toEqual({})
})
