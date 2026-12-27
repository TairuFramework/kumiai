import { createHash } from 'node:crypto'
import { Client, RequestError, ServerAuthenticationError } from '@enkaku/client'
import { ClientTransport } from '@enkaku/http-fetch'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { EnkakuErrors } from '@enkaku/protocol'
import { DirectTransports, decodeMessage, encodeMessage } from '@enkaku/transport'
import { createUnsignedToken, type OwnIdentity, randomIdentity } from '@kokuin/token'
import {
  AuthorizationDeniedError,
  HubErrors,
  type HubProtocol,
  RateLimitedError,
  type StoredMessage,
} from '@kumiai/hub-protocol'
import { DEFAULT_RATE_LIMITS } from '@kumiai/hub-server'
import {
  createSharedHub,
  type HubBaseSubscribeParams,
  type MailboxHubEvent,
} from '@kumiai/hub-tunnel'
import { defer, sleep } from '@sozai/async'
import { equalBytes } from '@sozai/bytes'
import { toB64 } from '@sozai/codec'
import { getErrorDetails } from '@sozai/error'
import { getLogger, reset, setup } from '@sozai/log'
import { createRuntime as createClockRuntime, type Fetch } from '@sozai/runtime'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { createBufferedPeerHubView } from '../src/buffered-peer-hub-view.js'
import {
  type CreateHubLikeParams,
  createHubLike,
  type HubLikeEvent,
  isAccessDenied,
} from '../src/hub-like.js'
import { createPeerScopedHubView } from '../src/peer-scoped-hub-view.js'
import { createRequestPacer, HUB_REQUEST_PACE, type RequestPacer } from '../src/request-pacer.js'
import { TopicSubscriptions } from '../src/topic-subscriptions.js'
import { createCall } from './support/calls.js'
import { startTestRelay, type TestRelay } from './support/relay.js'

function req<T>(value: T | undefined): T {
  if (value == null) throw new Error('expected value to be defined')
  return value
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function wireTopic(seed: string): string {
  return createHash('sha256').update(seed).digest('base64url')
}

function collectMessages(iterable: AsyncIterable<StoredMessage>): {
  messages: Array<StoredMessage>
  stop: () => void
} {
  const messages: Array<StoredMessage> = []
  let stopped = false
  const iterator = iterable[Symbol.asyncIterator]()
  void (async () => {
    while (!stopped) {
      const result = await iterator.next()
      if (result.done) break
      messages.push(result.value)
    }
  })()
  return {
    messages,
    stop: () => {
      stopped = true
      void iterator.return?.(undefined)
    },
  }
}

type PollUntilParams = {
  predicate: () => boolean
  timeoutMs: number
  what?: string
}

async function pollUntil({ predicate, timeoutMs, what }: PollUntilParams): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await delay(10)
  }
  throw new Error(what == null ? 'pollUntil timed out' : `timed out waiting for ${what}`)
}

type FrameWithPayloadParams = {
  messages: Array<StoredMessage>
  text: string
  what: string
}

async function frameWithPayload({
  messages,
  text,
  what,
}: FrameWithPayloadParams): Promise<StoredMessage> {
  const decoder = new TextDecoder()
  const find = (): StoredMessage | undefined =>
    messages.find((message) => decoder.decode(message.payload) === text)
  await pollUntil({ predicate: () => find() != null, timeoutMs: 5000, what })
  const found = find()
  if (found == null) {
    throw new Error(`no frame carrying ${text} arrived`)
  }
  return found
}

describe('createHubLike — round-trip against a real relay', () => {
  let hub: TestRelay | undefined

  afterEach(async () => {
    if (hub != null) {
      await hub.close()
      hub = undefined
    }
  })

  test('publish fans out to a subscriber; ack stops redelivery; empty topic drops', async () => {
    const hubIdentity = await randomIdentity()
    hub = await startTestRelay({ authorize: () => true, identity: hubIdentity })

    const alice = await randomIdentity()
    const bob = await randomIdentity()

    const makeClientFor = (identity: OwnIdentity) => () => {
      return new Client<HubProtocol>({
        transport: new ClientTransport<HubProtocol>({ url: (hub as TestRelay).url }),
        identity,
        serverID: hubIdentity.id,
      })
    }

    const hubAlice = createHubLike({
      runtime: createClockRuntime(),
      createClient: makeClientFor(alice),
      localDID: alice.id,
      ackFlushMs: 20,
      ackFlushMax: 1,
    })
    const hubBob = createHubLike({
      runtime: createClockRuntime(),
      createClient: makeClientFor(bob),
      localDID: bob.id,
      ackFlushMs: 20,
      ackFlushMax: 1,
    })

    const topicID = wireTopic('group-topic')
    const emptyTopicID = wireTopic('nobody-here')

    const bobSub = hubBob.receive({ subscriberDID: bob.id })
    const bobStream = collectMessages(bobSub)
    await hubBob.subscribe({ subscriberDID: bob.id, topicID })
    const probePayload = new TextEncoder().encode('receive probe')
    await vi.waitFor(
      async () => {
        await hubAlice.publish({
          senderDID: alice.id,
          topicID,
          payload: probePayload,
          publishID: 'hub-like-receive-probe',
        })
        expect(
          bobStream.messages.some((message) => equalBytes(message.payload, probePayload)),
        ).toBe(true)
      },
      { timeout: 5000 },
    )
    const probe = req(
      bobStream.messages.find((message) => equalBytes(message.payload, probePayload)),
    )
    bobSub.ack?.(probe.sequenceID)
    await vi.waitFor(
      async () => {
        const pending = await req(hub).store.fetch({ recipientDID: bob.id })
        expect(pending.messages).toEqual([])
      },
      { timeout: 5000 },
    )

    await hubAlice.publish({
      senderDID: alice.id,
      topicID: emptyTopicID,
      payload: new TextEncoder().encode('into the void'),
    })

    const payload = new TextEncoder().encode('hello bob')
    const { sequenceID } = await hubAlice.publish({ senderDID: alice.id, topicID, payload })
    expect(typeof sequenceID).toBe('string')

    await pollUntil({
      predicate: () => bobStream.messages.some((message) => message.sequenceID === sequenceID),
      timeoutMs: 5000,
    })
    const received = req(bobStream.messages.find((message) => message.sequenceID === sequenceID))
    expect(received.topicID).toBe(topicID)
    expect(received.senderDID).toBe(alice.id)
    expect(equalBytes(received.payload, payload)).toBe(true)

    bobSub.ack?.(received.sequenceID)
    await delay(200)

    expect(bobStream.messages.filter((message) => message.sequenceID === sequenceID)).toHaveLength(
      1,
    )

    bobStream.stop()
    await hubBob.dispose()

    const hubBob2 = createHubLike({
      runtime: createClockRuntime(),
      createClient: makeClientFor(bob),
      localDID: bob.id,
      ackFlushMs: 20,
      ackFlushMax: 1,
    })
    const bobStream2 = collectMessages(hubBob2.receive({ subscriberDID: bob.id }))
    await delay(300)
    expect(bobStream2.messages).toHaveLength(0)

    bobStream2.stop()
    await hubBob2.dispose()
    await hubAlice.dispose()
  }, 20000)

  test('a transport failure on a publish is followed by a fresh client, and later publishes land', async () => {
    const hubIdentity = await randomIdentity()
    hub = await startTestRelay({ authorize: () => true, identity: hubIdentity })
    const alice = await randomIdentity()
    const bob = await randomIdentity()

    let failPublish = false
    const aliceFetch: Fetch = async (input, init) => {
      if (failPublish && typeof init?.body === 'string') {
        const message = decodeMessage<{ payload?: { prc?: string } }>(JSON.parse(init.body))
        if (message.payload?.prc === 'hub/v1/publish') {
          failPublish = false
          throw new TypeError('fetch failed')
        }
      }
      return await fetch(input, init)
    }
    const aliceClients: Array<Client<HubProtocol>> = []
    const hubAlice = createHubLike({
      runtime: createClockRuntime(),
      createClient: () => {
        const client = new Client<HubProtocol>({
          transport: new ClientTransport<HubProtocol>({
            url: (hub as TestRelay).url,
            fetch: aliceFetch,
          }),
          identity: alice,
          serverID: hubIdentity.id,
        })
        aliceClients.push(client)
        return client
      },
      localDID: alice.id,
      backoffBaseMs: 5,
      backoffMaxMs: 20,
      backoffJitter: 0,
    })
    const hubBob = createHubLike({
      runtime: createClockRuntime(),
      createClient: () =>
        new Client<HubProtocol>({
          transport: new ClientTransport<HubProtocol>({ url: (hub as TestRelay).url }),
          identity: bob,
          serverID: hubIdentity.id,
        }),
      localDID: bob.id,
    })
    const topicID = wireTopic('transport-failure')
    const bobStream = collectMessages(hubBob.receive({ subscriberDID: bob.id }))
    await hubBob.subscribe({ subscriberDID: bob.id, topicID })
    collectMessages(hubAlice.receive({ subscriberDID: alice.id }))
    await hubAlice.subscribe({ subscriberDID: alice.id, topicID: wireTopic('alice-own') })
    const encoder = new TextEncoder()

    try {
      await hubAlice.publish({ senderDID: alice.id, topicID, payload: encoder.encode('before') })
      await frameWithPayload({
        messages: bobStream.messages,
        text: 'before',
        what: 'the frame published before the failure',
      })
      expect(aliceClients).toHaveLength(1)

      failPublish = true
      await expect(
        hubAlice.publish({ senderDID: alice.id, topicID, payload: encoder.encode('lost') }),
      ).rejects.toThrow()
      expect(req(aliceClients[0]).signal.aborted).toBe(true)

      await pollUntil({
        predicate: () => aliceClients.length >= 2,
        timeoutMs: 5000,
        what: 'a fresh hub client',
      })
      await hubAlice.publish({ senderDID: alice.id, topicID, payload: encoder.encode('after') })
      await frameWithPayload({
        messages: bobStream.messages,
        text: 'after',
        what: 'the frame published after it',
      })
      expect(req(aliceClients.at(-1)).signal.aborted).toBe(false)
    } finally {
      bobStream.stop()
      await hubAlice.dispose()
      await hubBob.dispose()
    }
  }, 20000)

  test('a pushed log frame carries its log position across the wire, on the channel-open drain and the live push', async () => {
    const hubIdentity = await randomIdentity()
    hub = await startTestRelay({ authorize: () => true, identity: hubIdentity })
    const hubURL = hub.url

    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const makeClient = (identity: OwnIdentity): Client<HubProtocol> =>
      new Client<HubProtocol>({
        transport: new ClientTransport<HubProtocol>({ url: hubURL }),
        identity,
        serverID: hubIdentity.id,
      })

    const topicID = wireTopic('wire-log-position')
    const encoder = new TextEncoder()

    const bobSubscriber = makeClient(bob)
    await bobSubscriber.request('hub/v1/subscribe', { param: { topicID } })
    await bobSubscriber.dispose()

    const hubAlice = createHubLike({
      runtime: createClockRuntime(),
      createClient: () => makeClient(alice),
      localDID: alice.id,
    })
    const queued = await hubAlice.publish({
      senderDID: alice.id,
      topicID,
      payload: encoder.encode('queued'),
      retain: 'log',
    })

    const hubBob = createHubLike({
      runtime: createClockRuntime(),
      createClient: () => makeClient(bob),
      localDID: bob.id,
      ackFlushMs: 20,
      ackFlushMax: 1,
    })
    const bobStream = collectMessages(hubBob.receive({ subscriberDID: bob.id }))

    const drained = await frameWithPayload({
      messages: bobStream.messages,
      text: 'queued',
      what: 'the queued log frame to reach the client when its receive channel opened',
    })
    if (drained.logPosition == null) {
      throw new Error(
        'the queued log frame crossed the wire without a log position: it arrived, so the ' +
          "channel-open drain dropped the field rather than the frame — a consumer's durable " +
          'log cursor has nothing to move to',
      )
    }
    expect(drained.logPosition).toBe(queued.sequenceID)

    const pushed = await hubAlice.publish({
      senderDID: alice.id,
      topicID,
      payload: encoder.encode('pushed'),
      retain: 'log',
    })
    const live = await frameWithPayload({
      messages: bobStream.messages,
      text: 'pushed',
      what: 'the live-pushed log frame to reach the client',
    })
    if (live.logPosition == null) {
      throw new Error(
        'the live-pushed log frame crossed the wire without a log position: it arrived, so the ' +
          'live push path dropped the field rather than the frame',
      )
    }
    expect(live.logPosition).toBe(pushed.sequenceID)

    await hubAlice.publish({
      senderDID: alice.id,
      topicID,
      payload: encoder.encode('mailbox'),
    })
    const mailbox = await frameWithPayload({
      messages: bobStream.messages,
      text: 'mailbox',
      what: 'the live-pushed mailbox frame to reach the client',
    })
    expect('logPosition' in mailbox).toBe(false)

    const log = await hubBob.fetchTopic({ subscriberDID: bob.id, topicID })
    expect(log.messages.map((message) => message.logPosition)).toEqual([
      queued.sequenceID,
      pushed.sequenceID,
    ])
    expect(log.head).toBe(pushed.sequenceID)

    bobStream.stop()
    await hubBob.dispose()
    await hubAlice.dispose()
  }, 20000)
})

type FakeRequest = { procedure: string; param: { topicID: string } | undefined }

type FakeClient = {
  client: Client<HubProtocol>
  sends: Array<{ ack: Array<string> }>
  requests: Array<FakeRequest>
  pushMessage: (message: {
    sequenceID: string
    senderDID: string
    topicID: string
    payload: string
  }) => void
  endChannel: () => void
  endReadable: () => void
  refuseChannel: (error: unknown) => void
}

type FakeClientOptions = {
  publishError?: (n: number) => unknown
  subscribeError?: (topicID: string) => unknown
  subscribeGate?: Promise<void>
  heldRejectDelayMs?: number
  heldSubscribesSurviveDispose?: boolean
  beforeSend?: () => void | Promise<void>
  onCreateChannel?: () => void
  closeKeepsCallPending?: boolean
}

function createFakeClient(options: FakeClientOptions = {}): FakeClient {
  const sends: Array<{ ack: Array<string> }> = []
  const requests: Array<FakeRequest> = []
  const heldSubscribes = new Set<(reason: unknown) => void>()
  let seq = 0
  let publishes = 0
  let generation = 0

  let controller!: ReadableStreamDefaultController<{
    sequenceID: string
    senderDID: string
    topicID: string
    payload: string
  }>
  const readable = new ReadableStream<{
    sequenceID: string
    senderDID: string
    topicID: string
    payload: string
  }>({
    start(c) {
      controller = c
    },
  })

  let resolveDisposed: () => void = () => {}
  const disposed = new Promise<void>((resolve) => {
    resolveDisposed = resolve
  })

  let settleCall: (error?: unknown) => void = () => {}
  const call = createCall(
    'hub/v1/receive',
    new Promise<Record<string, never>>((resolve, reject) => {
      settleCall = (error) => (error === undefined ? resolve({}) : reject(error))
    }),
  )
  call.catch(() => {})
  const closeReadable = (): void => {
    try {
      controller.close()
    } catch {}
  }

  const channel = Object.assign(call, {
    readable,
    send: async (value: { ack: Array<string> }) => {
      await options.beforeSend?.()
      sends.push(value)
    },
    close: () => {
      closeReadable()
      if (!options.closeKeepsCallPending) settleCall()
    },
  })

  const answer = async (procedure: string, config?: { param?: { topicID: string } }) => {
    requests.push({ procedure, param: config?.param })
    if (procedure === 'hub/v1/publish') {
      const error = options.publishError?.(publishes++)
      if (error != null) throw error
      return { sequenceID: `seq-${seq++}` }
    }
    if (procedure === 'hub/v1/subscribe') {
      const param = config?.param
      const error = param == null ? undefined : await options.subscribeError?.(param.topicID)
      if (error != null) throw error
      const gate = options.subscribeGate
      if (gate != null) {
        await new Promise<void>((resolve, reject) => {
          heldSubscribes.add(reject)
          void gate.then(() => {
            heldSubscribes.delete(reject)
            resolve()
          })
        })
      }
      return { subscribed: true, generation: String(++generation) }
    }
    if (procedure === 'hub/v1/topic/fetch')
      return { messages: [], head: null, oldest: null, gap: false }
    if (procedure === 'hub/v1/unsubscribe') return { unsubscribed: true }
    return {}
  }

  const client = {
    createChannel: () => {
      options.onCreateChannel?.()
      return channel
    },
    request: (procedure: string, config?: { param?: { topicID: string } }) =>
      createCall(procedure, answer(procedure, config)),
    disposed,
    dispose: async () => {
      const held = [...heldSubscribes]
      heldSubscribes.clear()
      if (options.heldSubscribesSurviveDispose === true) {
        resolveDisposed()
        return
      }
      const rejectHeld = (): void => {
        for (const reject of held) {
          reject(undefined)
        }
      }
      if (options.heldRejectDelayMs == null) {
        rejectHeld()
      } else {
        setTimeout(rejectHeld, options.heldRejectDelayMs)
      }
      resolveDisposed()
    },
  }

  return {
    client: client as unknown as Client<HubProtocol>,
    sends,
    requests,
    pushMessage: (message) => {
      controller.enqueue(message)
    },
    endReadable: closeReadable,
    endChannel: () => {
      closeReadable()
      settleCall()
    },
    refuseChannel: (error) => {
      settleCall(error)
      closeReadable()
    },
  }
}

function createUnreachableClient(): Client<HubProtocol> {
  let resolveDisposed: () => void = () => {}
  const disposed = new Promise<void>((resolve) => {
    resolveDisposed = resolve
  })
  let controller!: ReadableStreamDefaultController<never>
  const readable = new ReadableStream<never>({
    start(c) {
      controller = c
    },
  })
  const endChannel = (): void => {
    try {
      controller.close()
    } catch {}
  }

  const client = {
    createChannel: () => {
      setTimeout(endChannel, 1)
      return Object.assign(createCall('hub/v1/receive', Promise.resolve({})), {
        readable,
        send: async () => {
          throw new Error('Transport write failed')
        },
        close: endChannel,
      })
    },
    request: (procedure: string) =>
      createCall(procedure, Promise.reject(new Error('Transport write failed'))),
    disposed,
    dispose: async () => {
      endChannel()
      resolveDisposed()
    },
  }
  return client as unknown as Client<HubProtocol>
}

describe('createHubLike — ack batching', () => {
  test('acks within the flush window coalesce into a single send', async () => {
    const fake = createFakeClient()
    const adapter = createHubLike({
      runtime: createClockRuntime(),
      createClient: () => fake.client,
      localDID: 'did:test:device',
      ackFlushMs: 50,
      ackFlushMax: 100,
    })

    const sub = adapter.receive({ subscriberDID: 'did:test:device' })
    const iterator = sub[Symbol.asyncIterator]()

    const ids = ['s1', 's2', 's3']
    for (const id of ids) {
      fake.pushMessage({
        sequenceID: id,
        senderDID: 'did:test:peer',
        topicID: wireTopic('t'),
        payload: toB64(new Uint8Array([1])),
      })
    }
    for (let i = 0; i < ids.length; i++) {
      const result = await iterator.next()
      expect(result.done).toBe(false)
      sub.ack?.(result.value.sequenceID)
    }

    expect(fake.sends).toHaveLength(0)

    await delay(120)
    expect(fake.sends).toHaveLength(1)
    expect(req(fake.sends[0]).ack.sort()).toEqual(ids)

    await adapter.dispose()
  })

  test('dispose sends the pending acks before it aborts the client', async () => {
    let signal: AbortSignal | undefined
    const fake = createFakeClient({
      beforeSend: () => {
        if (signal?.aborted) throw new Error('Client aborted')
      },
    })
    const adapter = createHubLike({
      runtime: createClockRuntime(),
      createClient: (clientSignal) => {
        signal = clientSignal
        return fake.client
      },
      localDID: 'did:test:device',
      ackFlushMs: 10000,
      ackFlushMax: 100,
    })

    const sub = adapter.receive({ subscriberDID: 'did:test:device' })
    const iterator = sub[Symbol.asyncIterator]()
    fake.pushMessage({
      sequenceID: 's1',
      senderDID: 'did:test:peer',
      topicID: wireTopic('t'),
      payload: toB64(new Uint8Array([1])),
    })
    const result = await iterator.next()
    expect(result.done).toBe(false)
    sub.ack?.(result.value.sequenceID)
    expect(fake.sends).toHaveLength(0)

    await adapter.dispose()

    expect(fake.sends.map((send) => req(send).ack)).toEqual([['s1']])
  })

  test('dispose waits for an in-flight ack to reach the hub before aborting', async () => {
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let signal: AbortSignal | undefined
    const fake = createFakeClient({
      beforeSend: async () => {
        entered.resolve()
        await release.promise
        signal?.throwIfAborted()
      },
    })
    const adapter = createHubLike({
      runtime: createClockRuntime(),
      createClient: (clientSignal) => {
        signal = clientSignal
        return fake.client
      },
      localDID: 'did:test:device',
      ackFlushMs: 10000,
      ackFlushMax: 1,
    })
    const sub = adapter.receive({ subscriberDID: 'did:test:device' })
    await adapter.subscribe({ subscriberDID: 'did:test:device', topicID: 't' })
    sub.ack?.('s1')
    await entered.promise

    let disposed = false
    const disposing = adapter.dispose().then(() => {
      disposed = true
    })
    try {
      await delay(0)
      expect(disposed).toBe(false)
      expect(req(signal).aborted).toBe(false)
      expect(fake.sends).toEqual([])
      release.resolve()
      await disposing
      expect(fake.sends.flatMap((send) => send.ack)).toEqual(['s1'])
    } finally {
      release.resolve()
      await disposing
    }
  })

  test('dispose retries acks whose earlier send failed', async () => {
    let attempts = 0
    let signal: AbortSignal | undefined
    const fake = createFakeClient({
      beforeSend: () => {
        signal?.throwIfAborted()
        if (attempts++ === 0) throw new Error('Temporary send failure')
      },
    })
    const adapter = createHubLike({
      runtime: createClockRuntime(),
      createClient: (clientSignal) => {
        signal = clientSignal
        return fake.client
      },
      localDID: 'did:test:device',
      ackFlushMs: 10000,
      ackFlushMax: 2,
    })
    const sub = adapter.receive({ subscriberDID: 'did:test:device' })
    try {
      await adapter.subscribe({ subscriberDID: 'did:test:device', topicID: 't' })
      sub.ack?.('s1')
      sub.ack?.('s2')
      await delay(0)
      expect(fake.sends).toEqual([])

      await adapter.dispose()

      expect(fake.sends.flatMap((send) => send.ack)).toEqual(['s1', 's2'])
    } finally {
      await adapter.dispose()
    }
  })

  test('acks pending when the channel ends are sent on the replacement connection at once', async () => {
    const fakes: Array<FakeClient> = []
    const events: Array<MailboxHubEvent> = []
    const adapter = createHubLike({
      runtime: createClockRuntime(),
      createClient: () => {
        const fake = createFakeClient()
        fakes.push(fake)
        return fake.client
      },
      localDID: 'did:test:device',
      ackFlushMs: 10000,
      ackFlushMax: 100,
      backoffBaseMs: 5,
      backoffMaxMs: 20,
      backoffJitter: 0,
    })
    adapter.events?.on('status', (event) => {
      events.push(event)
    })

    const sub = adapter.receive({ subscriberDID: 'did:test:device' })
    const iterator = sub[Symbol.asyncIterator]()
    for (const id of ['s1', 's2']) {
      req(fakes[0]).pushMessage({
        sequenceID: id,
        senderDID: 'did:test:peer',
        topicID: wireTopic('t'),
        payload: toB64(new Uint8Array([1])),
      })
      const result = await iterator.next()
      sub.ack?.(result.value.sequenceID)
    }
    expect(req(fakes[0]).sends).toHaveLength(0)

    req(fakes[0]).endChannel()
    await pollUntil({
      predicate: () => events.filter((e) => e.type === 'connected').length >= 2,
      timeoutMs: 2000,
    })
    await pollUntil({ predicate: () => (fakes[1]?.sends.length ?? 0) > 0, timeoutMs: 1000 })
    expect(req(fakes[1]).sends.map((send) => req(send).ack.sort())).toEqual([['s1', 's2']])

    await adapter.dispose()
  }, 10000)

  test('reaching flushMax flushes immediately as one send', async () => {
    const fake = createFakeClient()
    const adapter = createHubLike({
      runtime: createClockRuntime(),
      createClient: () => fake.client,
      localDID: 'did:test:device',
      ackFlushMs: 10000,
      ackFlushMax: 3,
    })

    const sub = adapter.receive({ subscriberDID: 'did:test:device' })
    await delay(20)

    sub.ack?.('a')
    sub.ack?.('b')
    expect(fake.sends).toHaveLength(0)
    sub.ack?.('c')

    await delay(10)
    expect(fake.sends).toHaveLength(1)
    expect(req(fake.sends[0]).ack.sort()).toEqual(['a', 'b', 'c'])

    await adapter.dispose()
  })
})

describe('createHubLike — topic refcount', () => {
  test('a shared topic reaches the hub as unsubscribed only from its last holder', async () => {
    const fakes: Array<FakeClient> = []
    const createClient = () => {
      const fake = createFakeClient()
      fakes.push(fake)
      return fake.client
    }

    const adapter = createHubLike({
      runtime: createClockRuntime(),
      createClient,
      localDID: 'did:test:device',
      backoffBaseMs: 5,
      backoffMaxMs: 20,
      backoffJitter: 0,
    })

    collectMessages(adapter.receive({ subscriberDID: 'did:test:device' }))
    await adapter.subscribe({ subscriberDID: 'did:test:device', topicID: 'topic-shared' })
    await adapter.subscribe({ subscriberDID: 'did:test:device', topicID: 'topic-shared' })
    await pollUntil({ predicate: () => fakes.length >= 1, timeoutMs: 2000 })

    await adapter.unsubscribe?.({ subscriberDID: 'did:test:device', topicID: 'topic-shared' })
    expect(req(fakes[0]).requests.filter((r) => r.procedure === 'hub/v1/unsubscribe')).toEqual([])

    req(fakes[0]).endChannel()
    await pollUntil({ predicate: () => fakes.length >= 2, timeoutMs: 2000 })
    await pollUntil({
      predicate: () => req(fakes[1]).requests.some((r) => r.procedure === 'hub/v1/subscribe'),
      timeoutMs: 2000,
      what: 'the reconnect to re-issue the still-held topic',
    })

    await adapter.unsubscribe?.({ subscriberDID: 'did:test:device', topicID: 'topic-shared' })
    expect(
      req(fakes[1])
        .requests.filter((r) => r.procedure === 'hub/v1/unsubscribe')
        .map((r) => r.param),
    ).toEqual([{ topicID: 'topic-shared', expectedGeneration: '1' }])

    await adapter.dispose()
  }, 10000)

  test('a transiently failed subscribe leaves no holder behind when it is retried', async () => {
    let refuse = true
    const fake = createFakeClient({
      subscribeError: () =>
        refuse
          ? new RequestError(EnkakuErrors.params('HANDLER_LIMIT', { message: 'hub is busy' }))
          : undefined,
    })
    const adapter = createHubLike({
      runtime: createClockRuntime(),
      createClient: () => fake.client,
      localDID: 'did:test:device',
      backoffBaseMs: 5,
      backoffMaxMs: 20,
      backoffJitter: 0,
    })

    collectMessages(adapter.receive({ subscriberDID: 'did:test:device' }))
    await expect(
      adapter.subscribe({ subscriberDID: 'did:test:device', topicID: 'topic-retried' }),
    ).rejects.toThrow('hub is busy')
    refuse = false
    await adapter.subscribe({ subscriberDID: 'did:test:device', topicID: 'topic-retried' })

    await adapter.unsubscribe?.({ subscriberDID: 'did:test:device', topicID: 'topic-retried' })
    expect(
      fake.requests.filter((r) => r.procedure === 'hub/v1/unsubscribe').map((r) => r.param),
    ).toEqual([{ topicID: 'topic-retried', expectedGeneration: '1' }])

    await adapter.dispose()
  }, 10000)

  test('a release while the next holder is still subscribing leaves the hub subscribed', async () => {
    const options: FakeClientOptions = {}
    const fake = createFakeClient(options)
    const adapter = createHubLike({
      runtime: createClockRuntime(),
      createClient: () => fake.client,
      localDID: 'did:test:device',
      backoffBaseMs: 5,
      backoffMaxMs: 20,
      backoffJitter: 0,
    })
    const unsubscribes = () =>
      fake.requests.filter((r) => r.procedure === 'hub/v1/unsubscribe').map((r) => r.param)

    collectMessages(adapter.receive({ subscriberDID: 'did:test:device' }))
    await adapter.subscribe({ subscriberDID: 'did:test:device', topicID: 'topic-handover' })
    let answer = () => {}
    options.subscribeGate = new Promise<void>((resolve) => {
      answer = resolve
    })
    const next = adapter.subscribe({ subscriberDID: 'did:test:device', topicID: 'topic-handover' })
    await pollUntil({
      predicate: () => fake.requests.filter((r) => r.procedure === 'hub/v1/subscribe').length === 2,
      timeoutMs: 2000,
      what: 'the second subscribe to reach the hub',
    })
    await adapter.unsubscribe?.({ subscriberDID: 'did:test:device', topicID: 'topic-handover' })
    answer()
    await next
    expect(unsubscribes()).toEqual([])

    await adapter.unsubscribe?.({ subscriberDID: 'did:test:device', topicID: 'topic-handover' })
    expect(unsubscribes()).toEqual([{ topicID: 'topic-handover', expectedGeneration: '2' }])

    await adapter.dispose()
  }, 10000)
})

describe('createHubLike — reconnect, re-subscribe, lifecycle', () => {
  test('channel end triggers disconnected → reconnecting → connected and re-subscribes', async () => {
    const fakes: Array<FakeClient> = []
    const createClient = () => {
      const fake = createFakeClient()
      fakes.push(fake)
      return fake.client
    }

    const events: Array<MailboxHubEvent> = []
    const adapter = createHubLike({
      runtime: createClockRuntime(),
      createClient,
      localDID: 'did:test:device',
      backoffBaseMs: 5,
      backoffMaxMs: 20,
      backoffJitter: 0,
    })
    adapter.events?.on('status', (event) => {
      events.push(event)
    })

    collectMessages(adapter.receive({ subscriberDID: 'did:test:device' }))
    await adapter.subscribe({ subscriberDID: 'did:test:device', topicID: 'topic-a' })
    await adapter.subscribe({ subscriberDID: 'did:test:device', topicID: 'topic-b' })

    await pollUntil({
      predicate: () => events.some((e) => e.type === 'connected'),
      timeoutMs: 2000,
    })
    expect(fakes).toHaveLength(1)

    req(fakes[0]).endChannel()

    await pollUntil({ predicate: () => fakes.length >= 2, timeoutMs: 2000 })
    await pollUntil({
      predicate: () => events.filter((e) => e.type === 'connected').length >= 2,
      timeoutMs: 2000,
    })

    const types = events.map((e) => e.type)
    const disconnectedIdx = types.indexOf('disconnected')
    const reconnectingIdx = types.indexOf('reconnecting')
    const secondConnectedIdx = types.lastIndexOf('connected')
    expect(disconnectedIdx).toBeGreaterThanOrEqual(0)
    expect(reconnectingIdx).toBeGreaterThan(disconnectedIdx)
    expect(secondConnectedIdx).toBeGreaterThan(reconnectingIdx)

    const resubscribed = req(fakes[1])
      .requests.filter((r) => r.procedure === 'hub/v1/subscribe')
      .map((r) => (r.param as { topicID: string }).topicID)
      .sort()
    expect(resubscribed).toEqual(['topic-a', 'topic-b'])

    await adapter.dispose()
  }, 10000)

  test('a permanently refused subscribe is not re-issued on reconnect, a transiently failed one is', async () => {
    const fakes: Array<FakeClient> = []
    const createClient = () => {
      const fake = createFakeClient({
        subscribeError: (topicID) => {
          if (topicID === 'topic-refused') {
            return new RequestError(
              HubErrors.params('RETENTION_EXCEEDED', {
                message: 'retention 999999 exceeds the maximum 3600',
              }),
            )
          }
          if (topicID === 'topic-dropped' && fakes.length === 1) {
            return new Error('socket closed')
          }
          return undefined
        },
      })
      fakes.push(fake)
      return fake.client
    }

    const adapter = createHubLike({
      runtime: createClockRuntime(),
      createClient,
      localDID: 'did:test:device',
      backoffBaseMs: 5,
      backoffMaxMs: 20,
      backoffJitter: 0,
    })

    collectMessages(adapter.receive({ subscriberDID: 'did:test:device' }))
    await adapter.subscribe({ subscriberDID: 'did:test:device', topicID: 'topic-ok' })
    await expect(
      adapter.subscribe({ subscriberDID: 'did:test:device', topicID: 'topic-refused' }),
    ).rejects.toMatchObject({
      name: 'RequestError',
      code: 'KM02',
      data: { reason: 'RETENTION_EXCEEDED' },
    })
    const subscribing = adapter.subscribe({
      subscriberDID: 'did:test:device',
      topicID: 'topic-dropped',
    })
    await pollUntil({
      predicate: () =>
        req(fakes[0]).requests.some(
          (r) =>
            r.procedure === 'hub/v1/subscribe' &&
            (r.param as { topicID: string }).topicID === 'topic-dropped',
        ),
      timeoutMs: 2000,
    })
    await pollUntil({ predicate: () => fakes.length >= 1, timeoutMs: 2000 })

    req(fakes[0]).endChannel()
    await pollUntil({ predicate: () => fakes.length >= 2, timeoutMs: 2000 })
    await pollUntil({
      predicate: () =>
        req(fakes[1]).requests.filter((request) => request.procedure === 'hub/v1/subscribe')
          .length >= 2,
      timeoutMs: 2000,
      what: 'the reconnect to re-issue both registered subscribes',
    })

    await expect(subscribing).resolves.toBeUndefined()
    const reissued = req(fakes[1])
      .requests.filter((request) => request.procedure === 'hub/v1/subscribe')
      .map((request) => (request.param as { topicID: string }).topicID)
      .sort()
    expect(reissued).toEqual(['topic-dropped', 'topic-dropped', 'topic-ok'])

    await adapter.dispose()
  }, 10000)

  test('the same receive() iterable keeps yielding across a reconnect', async () => {
    const fakes: Array<FakeClient> = []
    const createClient = () => {
      const fake = createFakeClient()
      fakes.push(fake)
      return fake.client
    }

    const adapter = createHubLike({
      runtime: createClockRuntime(),
      createClient,
      localDID: 'did:test:device',
      backoffBaseMs: 5,
      backoffMaxMs: 20,
      backoffJitter: 0,
    })

    const stream = collectMessages(adapter.receive({ subscriberDID: 'did:test:device' }))
    await adapter.subscribe({ subscriberDID: 'did:test:device', topicID: 'topic-a' })
    await pollUntil({ predicate: () => fakes.length >= 1, timeoutMs: 2000 })

    req(fakes[0]).pushMessage({
      sequenceID: 'm1',
      senderDID: 'did:test:peer',
      topicID: wireTopic('topic-a'),
      payload: toB64(new TextEncoder().encode('before')),
    })
    await pollUntil({ predicate: () => stream.messages.length >= 1, timeoutMs: 2000 })

    req(fakes[0]).endChannel()
    await pollUntil({ predicate: () => fakes.length >= 2, timeoutMs: 2000 })

    req(fakes[1]).pushMessage({
      sequenceID: 'm2',
      senderDID: 'did:test:peer',
      topicID: wireTopic('topic-a'),
      payload: toB64(new TextEncoder().encode('after')),
    })
    await pollUntil({ predicate: () => stream.messages.length >= 2, timeoutMs: 2000 })

    expect(stream.messages.map((m) => m.sequenceID)).toEqual(['m1', 'm2'])
    expect(new TextDecoder().decode(req(stream.messages[1]).payload)).toBe('after')

    stream.stop()
    await adapter.dispose()
  }, 10000)

  test('re-subscribes that fail on a fresh connection are retried on that connection', async () => {
    const fakes: Array<FakeClient> = []
    const refusedOnce = new Set<string>()
    const createClient = () => {
      const index = fakes.length
      const fake = createFakeClient({
        subscribeError: (topicID) => {
          if (index !== 1 || topicID !== 'topic-a' || refusedOnce.has(topicID)) {
            return undefined
          }
          refusedOnce.add(topicID)
          return new Error('aborted')
        },
      })
      fakes.push(fake)
      return fake.client
    }

    const events: Array<MailboxHubEvent> = []
    const adapter = createHubLike({
      runtime: createClockRuntime(),
      createClient,
      localDID: 'did:test:device',
      backoffBaseMs: 5,
      backoffMaxMs: 20,
      backoffJitter: 0,
    })
    adapter.events?.on('status', (event) => {
      events.push(event)
    })

    collectMessages(adapter.receive({ subscriberDID: 'did:test:device' }))
    await adapter.subscribe({ subscriberDID: 'did:test:device', topicID: 'topic-a' })
    await adapter.subscribe({ subscriberDID: 'did:test:device', topicID: 'topic-b' })
    await pollUntil({
      predicate: () => events.some((e) => e.type === 'connected'),
      timeoutMs: 2000,
    })

    req(fakes[0]).endChannel()
    await pollUntil({
      predicate: () => fakes.length >= 2,
      timeoutMs: 2000,
      what: 'the reconnect to build a client',
    })

    await pollUntil({
      predicate: () =>
        req(fakes[1]).requests.filter((request) => request.procedure === 'hub/v1/subscribe')
          .length >= 3,
      timeoutMs: 2000,
      what: 'the refused topic to be re-issued on the same connection',
    })
    expect(refusedOnce).toEqual(new Set(['topic-a']))
    expect(fakes).toHaveLength(2)

    await adapter.dispose()
  }, 10000)

  test('a subscribe interrupted by a reconnect is carried by the connection that replaces it', async () => {
    const fakes: Array<FakeClient> = []
    const createClient = () => {
      const index = fakes.length
      const fake = createFakeClient(
        index === 0 ? { subscribeGate: new Promise<void>(() => {}), heldRejectDelayMs: 30 } : {},
      )
      fakes.push(fake)
      return fake.client
    }

    const events: Array<MailboxHubEvent> = []
    const subscribedAtOpen: Array<Array<string>> = []
    const adapter = createHubLike({
      runtime: createClockRuntime(),
      createClient,
      localDID: 'did:test:device',
      backoffBaseMs: 5,
      backoffMaxMs: 20,
      backoffJitter: 0,
    })
    adapter.events?.on('status', (event) => {
      events.push(event)
      if (event.type === 'connected') {
        subscribedAtOpen.push(
          (fakes.at(-1)?.requests ?? [])
            .filter((r) => r.procedure === 'hub/v1/subscribe')
            .map((r) => (r.param as { topicID: string }).topicID)
            .sort(),
        )
      }
    })

    collectMessages(adapter.receive({ subscriberDID: 'did:test:device' }))
    await pollUntil({
      predicate: () => events.some((e) => e.type === 'connected'),
      timeoutMs: 2000,
    })
    const subscribed = adapter.subscribe({
      subscriberDID: 'did:test:device',
      topicID: 'topic-late',
    })
    await pollUntil({
      predicate: () => req(fakes[0]).requests.some((r) => r.procedure === 'hub/v1/subscribe'),
      timeoutMs: 2000,
      what: 'the subscribe to reach the first connection',
    })

    req(fakes[0]).endChannel()
    await pollUntil({
      predicate: () => events.filter((e) => e.type === 'connected').length >= 2,
      timeoutMs: 2000,
      what: 'the replacement connection to open',
    })
    await expect(subscribed).resolves.toBeUndefined()
    expect(subscribedAtOpen[1]).toEqual(['topic-late'])
    expect(fakes).toHaveLength(2)

    await adapter.dispose()
  }, 10000)

  test('a subscribe registered while the replacement connection re-subscribes is carried by it', async () => {
    const fakes: Array<FakeClient> = []
    let releaseSubscribes: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      releaseSubscribes = resolve
    })
    const createClient = () => {
      const index = fakes.length
      const fake = createFakeClient(index === 1 ? { subscribeGate: gate } : {})
      fakes.push(fake)
      return fake.client
    }

    const events: Array<MailboxHubEvent> = []
    const subscribedAtOpen: Array<Array<string>> = []
    const adapter = createHubLike({
      runtime: createClockRuntime(),
      createClient,
      localDID: 'did:test:device',
      backoffBaseMs: 5,
      backoffMaxMs: 20,
      backoffJitter: 0,
    })
    adapter.events?.on('status', (event) => {
      events.push(event)
      if (event.type === 'connected') {
        subscribedAtOpen.push(
          (fakes.at(-1)?.requests ?? [])
            .filter((r) => r.procedure === 'hub/v1/subscribe')
            .map((r) => (r.param as { topicID: string }).topicID)
            .sort(),
        )
      }
    })

    collectMessages(adapter.receive({ subscriberDID: 'did:test:device' }))
    await adapter.subscribe({ subscriberDID: 'did:test:device', topicID: 'topic-a' })
    await pollUntil({
      predicate: () => events.some((e) => e.type === 'connected'),
      timeoutMs: 2000,
    })

    req(fakes[0]).endChannel()
    await pollUntil({
      predicate: () => (fakes[1]?.requests ?? []).some((r) => r.procedure === 'hub/v1/subscribe'),
      timeoutMs: 2000,
      what: 'the replacement connection to re-issue its registered topics',
    })
    await adapter.subscribe({ subscriberDID: 'did:test:device', topicID: 'topic-late' })

    releaseSubscribes()
    await pollUntil({
      predicate: () => events.filter((e) => e.type === 'connected').length >= 2,
      timeoutMs: 2000,
      what: 'the replacement connection to open',
    })
    expect(subscribedAtOpen[1]).toEqual(['topic-a', 'topic-late'])
    expect(fakes).toHaveLength(2)

    await adapter.dispose()
  }, 10000)

  test.each([
    EnkakuErrors.params('ACCESS_DENIED'),
    EnkakuErrors.params('TOKEN_EXPIRED'),
    HubErrors.params('AUTHORIZATION_DENIED'),
  ])('%s closes the adapter and surfaces the denial without redialling', async (params) => {
    vi.useFakeTimers()
    const fake = createFakeClient()
    const createClient = vi.fn(() => fake.client)
    const onAccessDenied = vi.fn(async () => {
      if (params.data.reason === 'TOKEN_EXPIRED') throw new Error('Access-denied handler failed')
      return false
    })
    const adapter = createHubLike({
      runtime: createClockRuntime(),
      createClient,
      localDID: 'did:test:device',
      onAccessDenied,
      backoffBaseMs: 20,
      backoffMaxMs: 100,
      backoffJitter: 0,
    })
    const events: Array<MailboxHubEvent> = []
    const errors: Array<unknown> = []
    adapter.events?.on('status', (event) => {
      events.push(event)
      if (event.type === 'disconnected' && event.error != null) errors.push(event.error)
    })
    try {
      const subscription = adapter.receive({ subscriberDID: 'did:test:device' })
      await vi.advanceTimersByTimeAsync(0)
      expect(events).toContainEqual({ type: 'connected' })
      const denial = new RequestError({ ...params, message: 'Hub access denied' })
      fake.refuseChannel(denial)
      await vi.advanceTimersByTimeAsync(2000)
      expect.soft(createClient).toHaveBeenCalledTimes(1)
      expect(vi.getTimerCount()).toBe(0)
      expect.soft(events).toContainEqual({ type: 'disconnected', error: denial })
      expect.soft(onAccessDenied).toHaveBeenCalledTimes(1)
      expect(errors).toEqual([denial])
      await expect(subscription[Symbol.asyncIterator]().next()).resolves.toMatchObject({
        done: true,
      })
      await expect(adapter.retryNow()).rejects.toBe(denial)
      await expect(
        adapter.publish({
          senderDID: 'did:test:device',
          topicID: 't',
          payload: new Uint8Array([1]),
        }),
      ).rejects.toBe(denial)
      expect(() => adapter.receive({ subscriberDID: 'did:test:device' })).toThrow(denial)
      await vi.advanceTimersByTimeAsync(2000)
      expect(createClient).toHaveBeenCalledTimes(1)
    } finally {
      await adapter.dispose()
      vi.useRealTimers()
    }
  })

  test.each([false, true])(
    'a denial while opening is terminal (reconnecting: %s)',
    async (reconnecting) => {
      vi.useFakeTimers()
      const denial = new RequestError(
        EnkakuErrors.params('ACCESS_DENIED', { message: 'Invalid audience' }),
      )
      const createClient = vi.fn(() => {
        throw denial
      })
      if (reconnecting)
        createClient.mockImplementationOnce(() => {
          throw new Error('Network unavailable')
        })
      const adapter = createHubLike({
        runtime: createClockRuntime(),
        createClient,
        localDID: 'did:test:device',
        backoffBaseMs: 20,
        backoffMaxMs: 100,
        backoffJitter: 0,
      })
      const events: Array<MailboxHubEvent> = []
      adapter.events?.on('status', (event) => {
        events.push(event)
      })
      try {
        adapter.receive({ subscriberDID: 'did:test:device' })
        await vi.advanceTimersByTimeAsync(2000)
        expect.soft(createClient).toHaveBeenCalledTimes(reconnecting ? 2 : 1)
        expect(events).toContainEqual({ type: 'disconnected', error: denial })
        await expect(adapter.retryNow()).rejects.toBe(denial)
        expect(vi.getTimerCount()).toBe(0)
      } finally {
        await adapter.dispose()
        vi.useRealTimers()
      }
    },
  )

  test.each([false, true])(
    'denied topic recovery closes the connection (after transient refusal: %s)',
    async (transient) => {
      vi.useFakeTimers()
      const denial = new RequestError(
        EnkakuErrors.params('ACCESS_DENIED', { message: 'Device revoked' }),
      )
      let subscribes = 0
      const first = createFakeClient()
      const second = createFakeClient({
        subscribeError: () =>
          transient && subscribes++ === 0
            ? new RequestError(EnkakuErrors.params('HANDLER_LIMIT', { message: 'Hub busy' }))
            : denial,
      })
      const createClient = vi.fn(() => second.client).mockImplementationOnce(() => first.client)
      const adapter = createHubLike({
        runtime: createClockRuntime(),
        createClient,
        localDID: 'did:test:device',
        pacer: { acquire: async () => {} },
        backoffBaseMs: 20,
        backoffMaxMs: 100,
        backoffJitter: 0,
      })
      const events: Array<MailboxHubEvent> = []
      adapter.events?.on('status', (event) => {
        events.push(event)
      })
      try {
        await adapter.subscribe({ subscriberDID: 'did:test:device', topicID: 'topic-a' })
        first.endChannel()
        await vi.advanceTimersByTimeAsync(2000)
        expect.soft(createClient).toHaveBeenCalledTimes(2)
        expect(events).toContainEqual({ type: 'disconnected', error: denial })
        expect(
          second.requests.filter((request) => request.procedure === 'hub/v1/subscribe'),
        ).toHaveLength(transient ? 2 : 1)
        expect(vi.getTimerCount()).toBe(0)
      } finally {
        await adapter.dispose()
        vi.useRealTimers()
      }
    },
  )

  test('the exported denial predicate distinguishes terminal codes from transient failures', () => {
    for (const params of [
      EnkakuErrors.params('ACCESS_DENIED'),
      EnkakuErrors.params('TOKEN_EXPIRED'),
      HubErrors.params('AUTHORIZATION_DENIED'),
    ]) {
      expect(isAccessDenied(new RequestError({ ...params, message: 'Denied' }))).toBe(true)
      expect(isAccessDenied({ ...params, message: 'Denied' })).toBe(true)
    }
    expect(isAccessDenied(new AuthorizationDeniedError('Device revoked'))).toBe(true)
    for (const error of [
      null,
      undefined,
      'FORBIDDEN',
      new Error('FORBIDDEN'),
      {
        code: 'EK09',
        data: { reason: 'HANDLER_TIMEOUT' },
      },
      {
        code: 'EK07',
        data: { reason: 'HANDLER_LIMIT' },
      },
      {
        code: 'EK01',
        data: { reason: 'HANDLER_FAILED' },
      },
    ]) {
      expect(isAccessDenied(error)).toBe(false)
    }
  })

  test('a transient receive failure still reconnects with backoff', async () => {
    vi.useFakeTimers()
    const first = createFakeClient()
    const second = createFakeClient()
    const createClient = vi.fn(() => second.client).mockImplementationOnce(() => first.client)
    const adapter = createHubLike({
      runtime: createClockRuntime(),
      createClient,
      localDID: 'did:test:device',
      backoffBaseMs: 20,
      backoffMaxMs: 100,
      backoffJitter: 0,
    })
    const events: Array<MailboxHubEvent> = []
    adapter.events?.on('status', (event) => {
      events.push(event)
    })
    try {
      adapter.receive({ subscriberDID: 'did:test:device' })
      await vi.advanceTimersByTimeAsync(0)
      first.refuseChannel(
        new RequestError(EnkakuErrors.params('HANDLER_TIMEOUT', { message: 'Timed out' })),
      )
      await vi.advanceTimersByTimeAsync(19)
      expect(createClient).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(createClient).toHaveBeenCalledTimes(2)
      expect(events.map((event) => event.type)).toEqual([
        'connected',
        'disconnected',
        'reconnecting',
        'connected',
      ])
    } finally {
      await adapter.dispose()
      vi.useRealTimers()
    }
  })

  test('a subscribe its client never aborts does not stall the reconnect', async () => {
    const fakes: Array<FakeClient> = []
    const createClient = () => {
      const index = fakes.length
      const fake = createFakeClient(
        index === 0
          ? { subscribeGate: new Promise<void>(() => {}), heldSubscribesSurviveDispose: true }
          : {},
      )
      fakes.push(fake)
      return fake.client
    }

    const events: Array<MailboxHubEvent> = []
    const adapter = createHubLike({
      runtime: createClockRuntime(),
      createClient,
      localDID: 'did:test:device',
      backoffBaseMs: 5,
      backoffMaxMs: 20,
      backoffJitter: 0,
    })
    adapter.events?.on('status', (event) => {
      events.push(event)
    })

    collectMessages(adapter.receive({ subscriberDID: 'did:test:device' }))
    await pollUntil({
      predicate: () => events.some((e) => e.type === 'connected'),
      timeoutMs: 2000,
    })
    void adapter.subscribe({ subscriberDID: 'did:test:device', topicID: 'topic-stuck' })
    await pollUntil({
      predicate: () => req(fakes[0]).requests.some((r) => r.procedure === 'hub/v1/subscribe'),
      timeoutMs: 2000,
      what: 'the subscribe to reach the first connection',
    })

    req(fakes[0]).endChannel()
    await pollUntil({
      predicate: () => events.filter((e) => e.type === 'connected').length >= 2,
      timeoutMs: 4000,
      what: 'the replacement connection to open',
    })
    expect(fakes).toHaveLength(2)

    await adapter.dispose()
  }, 10000)

  test('a channel that ends mid-open is retried once, not raced by a second connect', async () => {
    const fakes: Array<FakeClient> = []
    let releaseSubscribes: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      releaseSubscribes = resolve
    })
    const createClient = () => {
      const index = fakes.length
      const fake = createFakeClient(index === 1 ? { subscribeGate: gate } : {})
      fakes.push(fake)
      return fake.client
    }

    const events: Array<MailboxHubEvent> = []
    const adapter = createHubLike({
      runtime: createClockRuntime(),
      createClient,
      localDID: 'did:test:device',
      backoffBaseMs: 5,
      backoffMaxMs: 20,
      backoffJitter: 0,
    })
    adapter.events?.on('status', (event) => {
      events.push(event)
    })

    collectMessages(adapter.receive({ subscriberDID: 'did:test:device' }))
    await adapter.subscribe({ subscriberDID: 'did:test:device', topicID: 'topic-a' })
    await adapter.subscribe({ subscriberDID: 'did:test:device', topicID: 'topic-b' })
    await pollUntil({
      predicate: () => events.some((e) => e.type === 'connected'),
      timeoutMs: 2000,
    })

    req(fakes[0]).endChannel()
    await pollUntil({
      predicate: () => fakes.length >= 2,
      timeoutMs: 2000,
      what: 'the reconnect to build a client',
    })
    req(fakes[1]).endChannel()
    await delay(60)
    expect(fakes).toHaveLength(2)

    releaseSubscribes()
    await pollUntil({
      predicate: () => fakes.length >= 3,
      timeoutMs: 2000,
      what: 'the dead connection to be retried',
    })
    await pollUntil({
      predicate: () => events.filter((e) => e.type === 'connected').length >= 2,
      timeoutMs: 2000,
    })

    await adapter.dispose()
  }, 10000)
})

describe('createHubLike — fan-out to multiple subscribers', () => {
  test('two receive() subscriptions both yield the same pushed message', async () => {
    const fake = createFakeClient()
    const adapter = createHubLike({
      runtime: createClockRuntime(),
      createClient: () => fake.client,
      localDID: 'did:test:device',
      ackFlushMs: 50,
      ackFlushMax: 100,
    })

    const subA = adapter.receive({ subscriberDID: 'did:test:device' })
    const subB = adapter.receive({ subscriberDID: 'did:test:device' })
    const itA = subA[Symbol.asyncIterator]()
    const itB = subB[Symbol.asyncIterator]()
    await delay(20)

    fake.pushMessage({
      sequenceID: 's1',
      senderDID: 'did:test:peer',
      topicID: wireTopic('t'),
      payload: toB64(new TextEncoder().encode('shared')),
    })

    const a = await itA.next()
    const b = await itB.next()
    expect(a.done).toBe(false)
    expect(b.done).toBe(false)
    expect(a.value.sequenceID).toBe('s1')
    expect(b.value.sequenceID).toBe('s1')
    expect(new TextDecoder().decode(a.value.payload)).toBe('shared')
    expect(new TextDecoder().decode(b.value.payload)).toBe('shared')

    await adapter.dispose()
  })

  test('a sequenceID acked on two subscriptions is sent to the hub once', async () => {
    const fake = createFakeClient()
    const adapter = createHubLike({
      runtime: createClockRuntime(),
      createClient: () => fake.client,
      localDID: 'did:test:device',
      ackFlushMs: 50,
      ackFlushMax: 100,
    })

    const subA = adapter.receive({ subscriberDID: 'did:test:device' })
    const subB = adapter.receive({ subscriberDID: 'did:test:device' })
    const itA = subA[Symbol.asyncIterator]()
    const itB = subB[Symbol.asyncIterator]()
    await delay(20)

    fake.pushMessage({
      sequenceID: 's1',
      senderDID: 'did:test:peer',
      topicID: wireTopic('t'),
      payload: toB64(new Uint8Array([1])),
    })

    const a = await itA.next()
    const b = await itB.next()
    subA.ack?.(a.value.sequenceID)
    subB.ack?.(b.value.sequenceID)

    expect(fake.sends).toHaveLength(0)
    await delay(120)
    expect(fake.sends).toHaveLength(1)
    expect(req(fake.sends[0]).ack).toEqual(['s1'])

    await adapter.dispose()
  })

  test('return() on one subscription keeps the drain alive for the others', async () => {
    const fake = createFakeClient()
    const adapter = createHubLike({
      runtime: createClockRuntime(),
      createClient: () => fake.client,
      localDID: 'did:test:device',
      ackFlushMs: 50,
      ackFlushMax: 100,
    })

    const subA = adapter.receive({ subscriberDID: 'did:test:device' })
    const subB = adapter.receive({ subscriberDID: 'did:test:device' })
    const itB = subB[Symbol.asyncIterator]()
    await delay(20)

    subA.return?.()

    fake.pushMessage({
      sequenceID: 's2',
      senderDID: 'did:test:peer',
      topicID: wireTopic('t'),
      payload: toB64(new Uint8Array([2])),
    })

    const b = await itB.next()
    expect(b.done).toBe(false)
    expect(b.value.sequenceID).toBe('s2')

    subB.ack?.(b.value.sequenceID)
    await delay(120)
    expect(fake.sends).toHaveLength(1)
    expect(req(fake.sends[0]).ack).toEqual(['s2'])

    await adapter.dispose()
  })

  test('a late receive() subscriber gets messages published after it registers', async () => {
    const fake = createFakeClient()
    const adapter = createHubLike({
      runtime: createClockRuntime(),
      createClient: () => fake.client,
      localDID: 'did:test:device',
      ackFlushMs: 50,
      ackFlushMax: 100,
    })

    const subA = adapter.receive({ subscriberDID: 'did:test:device' })
    const itA = subA[Symbol.asyncIterator]()
    await delay(20)

    fake.pushMessage({
      sequenceID: 'm1',
      senderDID: 'did:test:peer',
      topicID: wireTopic('t'),
      payload: toB64(new TextEncoder().encode('first')),
    })
    const a1 = await itA.next()
    expect(a1.value.sequenceID).toBe('m1')

    const subB = adapter.receive({ subscriberDID: 'did:test:device' })
    const itB = subB[Symbol.asyncIterator]()

    fake.pushMessage({
      sequenceID: 'm2',
      senderDID: 'did:test:peer',
      topicID: wireTopic('t'),
      payload: toB64(new TextEncoder().encode('second')),
    })

    const b = await itB.next()
    expect(b.done).toBe(false)
    expect(b.value.sequenceID).toBe('m2')

    const a2 = await itA.next()
    expect(a2.value.sequenceID).toBe('m2')

    await adapter.dispose()
  })
})

describe('createHubLike — first connect', () => {
  test('a first connect that fails is retried with no further call from the caller', async () => {
    let attempts = 0
    let fake: FakeClient | undefined
    const createClient = () => {
      attempts++
      if (attempts === 1) {
        throw new Error('hub unreachable')
      }
      fake = createFakeClient()
      return fake.client
    }

    const adapter = createHubLike({
      runtime: createClockRuntime(),
      createClient,
      localDID: 'did:test:device',
      backoffBaseMs: 5,
      backoffMaxMs: 20,
      backoffJitter: 0,
    })

    const sub = adapter.receive({ subscriberDID: 'did:test:device' })
    const iterator = sub[Symbol.asyncIterator]()

    const deadline = Date.now() + 3000
    while (fake == null && Date.now() < deadline) {
      await delay(10)
    }
    expect(attempts).toBeGreaterThan(1)

    fake?.pushMessage({
      sequenceID: 'after-retry',
      senderDID: 'did:test:peer',
      topicID: wireTopic('t'),
      payload: toB64(new TextEncoder().encode('hello')),
    })
    const received = await iterator.next()
    expect(received.done).toBe(false)
    expect(received.value.sequenceID).toBe('after-retry')

    await adapter.dispose()
  })

  test('publishing at a dead hub does not dial it once per publish', async () => {
    let attempts = 0
    const createClient = () => {
      attempts++
      throw new Error('hub unreachable')
    }

    const adapter = createHubLike({
      runtime: createClockRuntime(),
      createClient,
      localDID: 'did:test:device',
      backoffBaseMs: 200,
      backoffMaxMs: 200,
      backoffJitter: 0,
    })

    const settled: Array<string> = []
    for (let attempt = 0; attempt < 10; attempt++) {
      void adapter
        .publish({ senderDID: 'did:test:device', topicID: 'topic-a', payload: new Uint8Array([1]) })
        .then(
          () => settled.push('resolved'),
          () => settled.push('rejected'),
        )
      await delay(15)
    }

    expect(settled).toHaveLength(10)
    expect(settled.every((outcome) => outcome === 'rejected')).toBe(true)
    expect(attempts).toBeLessThanOrEqual(2)

    await adapter.dispose()
  }, 10000)

  test('retryNow cuts the backoff short and reports the attempt outcome', async () => {
    let reachable = false
    let attempts = 0
    let fake: FakeClient | undefined
    const createClient = () => {
      attempts++
      if (!reachable) {
        throw new Error('hub unreachable')
      }
      fake = createFakeClient()
      return fake.client
    }

    const adapter = createHubLike({
      runtime: createClockRuntime(),
      createClient,
      localDID: 'did:test:device',
      backoffBaseMs: 60_000,
      backoffMaxMs: 60_000,
      backoffJitter: 0,
    })

    collectMessages(adapter.receive({ subscriberDID: 'did:test:device' }))
    await pollUntil({
      predicate: () => attempts >= 1,
      timeoutMs: 2000,
      what: 'the first connect to fail',
    })

    expect(await adapter.retryNow()).toBe(false)

    reachable = true
    expect(await adapter.retryNow()).toBe(true)
    expect(fake).toBeDefined()

    await adapter.publish({
      senderDID: 'did:test:device',
      topicID: 'topic-a',
      payload: new Uint8Array([1]),
    })
    expect(fake?.requests.some((request) => request.procedure === 'hub/v1/publish')).toBe(true)

    await adapter.dispose()
  }, 20000)

  test('retryNow during a first open keeps the connection that succeeds', async () => {
    const opening = defer<Client<HubProtocol>>()
    const healthy = createFakeClient()
    const createClient = vi.fn(() => opening.promise)
    const adapter = createHubLike({
      runtime: createClockRuntime(),
      createClient,
      localDID: 'device',
      backoffBaseMs: 10,
      backoffMaxMs: 10,
      backoffJitter: 0,
    })
    const events: Array<string> = []
    adapter.events?.on('status', (event) => {
      events.push(event.type)
    })
    try {
      adapter.receive({ subscriberDID: 'device' })
      await pollUntil({
        predicate: () => createClient.mock.calls.length === 1,
        timeoutMs: 2000,
        what: 'the first open',
      })
      const retried = adapter.retryNow()
      opening.resolve(healthy.client)
      await expect(retried).resolves.toBe(true)
      await sleep(100)
      expect(createClient).toHaveBeenCalledTimes(1)
      expect(events).toEqual(['connected'])
    } finally {
      await adapter.dispose()
    }
  }, 10_000)

  test('retryNow during a failing first open skips the next backoff', async () => {
    const opening = defer<Client<HubProtocol>>()
    const healthy = createFakeClient()
    const createClient = vi.fn(
      () => healthy.client as Client<HubProtocol> | Promise<Client<HubProtocol>>,
    )
    createClient.mockImplementationOnce(() => opening.promise)
    const adapter = createHubLike({
      runtime: createClockRuntime(),
      createClient,
      localDID: 'device',
      backoffBaseMs: 60_000,
      backoffMaxMs: 60_000,
      backoffJitter: 0,
    })
    try {
      adapter.receive({ subscriberDID: 'device' })
      await pollUntil({
        predicate: () => createClient.mock.calls.length === 1,
        timeoutMs: 2000,
        what: 'the first open',
      })
      const retried = adapter.retryNow()
      opening.reject(new Error('hub unreachable'))
      await expect(retried).resolves.toBe(true)
      expect(createClient).toHaveBeenCalledTimes(2)
    } finally {
      await adapter.dispose()
    }
  }, 10_000)

  test('a hub that answers nothing is never reported connected', async () => {
    let dials = 0
    const createClient = () => {
      dials++
      return createUnreachableClient()
    }

    const events: Array<MailboxHubEvent> = []
    const warnings: Array<string> = []
    const adapter = createHubLike({
      runtime: createClockRuntime(),
      createClient,
      localDID: 'did:test:device',
      backoffBaseMs: 20,
      backoffMaxMs: 1000,
      backoffJitter: 0,
      logger: {
        warn: (message: string) => {
          warnings.push(message)
        },
        debug: () => {},
      } as unknown as CreateHubLikeParams['logger'],
    })
    adapter.events?.on('status', (event) => {
      events.push(event)
    })

    collectMessages(adapter.receive({ subscriberDID: 'did:test:device' }))
    const subscribing = Promise.resolve(
      adapter.subscribe({ subscriberDID: 'did:test:device', topicID: 'topic-a' }),
    ).catch((error: unknown) => error)
    await pollUntil({
      predicate: () => dials >= 2,
      timeoutMs: 2000,
      what: 'the connect to be retried',
    })
    await delay(500)

    expect(events.filter((event) => event.type === 'connected').length).toBeLessThanOrEqual(1)
    expect(dials).toBeLessThanOrEqual(6)
    expect(warnings.filter((message) => message.includes('reconnect attempt failed'))).toHaveLength(
      1,
    )
    expect(warnings.filter((message) => message.includes('re-subscribe failed'))).toHaveLength(0)

    await adapter.dispose()
    await subscribing
  }, 20000)
})

describe('createHubLike — request pacing', () => {
  test('paces below the hub per-DID limit by default', () => {
    expect(HUB_REQUEST_PACE.rate).toBeLessThan(DEFAULT_RATE_LIMITS.perDID.rate)
    expect(HUB_REQUEST_PACE.burst).toBeLessThan(DEFAULT_RATE_LIMITS.perDID.burst)
  })

  test('every publish, subscribe and unsubscribe waits for a token, re-subscribes too', async () => {
    const grants: Array<() => void> = []
    const pacer: RequestPacer = {
      acquire: () => new Promise<void>((resolve) => grants.push(resolve)),
    }
    const grant = async (procedure: string, fake: () => FakeClient | undefined) => {
      await pollUntil({
        predicate: () => grants.length === 1,
        timeoutMs: 2000,
        what: `${procedure} to ask for a token`,
      })
      const before = fake()?.requests.filter((r) => r.procedure === procedure).length ?? 0
      await delay(20)
      expect(fake()?.requests.filter((r) => r.procedure === procedure).length ?? 0).toBe(before)
      grants.shift()?.()
      await pollUntil({
        predicate: () =>
          (fake()?.requests.filter((r) => r.procedure === procedure).length ?? 0) > before,
        timeoutMs: 2000,
        what: `${procedure} to be sent once granted`,
      })
    }
    const fakes: Array<FakeClient> = []
    const adapter = createHubLike({
      runtime: createClockRuntime(),
      createClient: () => {
        const fake = createFakeClient()
        fakes.push(fake)
        return fake.client
      },
      localDID: 'did:test:device',
      pacer,
      backoffBaseMs: 5,
      backoffMaxMs: 20,
      backoffJitter: 0,
    })
    collectMessages(adapter.receive({ subscriberDID: 'did:test:device' }))

    const subscribed = adapter.subscribe({
      subscriberDID: 'did:test:device',
      topicID: 'topic-paced',
    })
    await grant('hub/v1/subscribe', () => fakes[0])
    await subscribed

    const published = adapter.publish({
      senderDID: 'did:test:device',
      topicID: 'topic-paced',
      payload: new Uint8Array([1]),
    })
    await grant('hub/v1/publish', () => fakes[0])
    await published

    req(fakes[0]).endChannel()
    await pollUntil({ predicate: () => fakes.length >= 2, timeoutMs: 2000, what: 'the reconnect' })
    await grant('hub/v1/subscribe', () => fakes[1])

    const unsubscribed = adapter.unsubscribe?.({
      subscriberDID: 'did:test:device',
      topicID: 'topic-paced',
    })
    await grant('hub/v1/unsubscribe', () => fakes[1])
    await unsubscribed

    expect(grants).toHaveLength(0)
    await adapter.dispose()
  }, 10000)

  test('a rate-limited request is sent again, a generic refusal is not', async () => {
    const limited = createFakeClient({
      publishError: (n) =>
        n === 0
          ? new RequestError(HubErrors.params('RATE_LIMITED', { message: 'slow down' }))
          : undefined,
    })
    const adapter = createHubLike({
      runtime: createClockRuntime(),
      createClient: () => limited.client,
      localDID: 'did:test:device',
    })
    collectMessages(adapter.receive({ subscriberDID: 'did:test:device' }))
    const params = {
      senderDID: 'did:test:device',
      topicID: 'topic-limited',
      payload: new Uint8Array([1]),
    }
    await expect(adapter.publish(params)).resolves.toEqual({ sequenceID: 'seq-0' })
    expect(limited.requests.filter((r) => r.procedure === 'hub/v1/publish')).toHaveLength(2)
    await adapter.dispose()

    const refusing = createFakeClient({
      publishError: () =>
        new RequestError(
          EnkakuErrors.params('HANDLER_FAILED', { message: 'Handler execution failed' }),
        ),
    })
    const other = createHubLike({
      runtime: createClockRuntime(),
      createClient: () => refusing.client,
      localDID: 'did:test:device',
    })
    collectMessages(other.receive({ subscriberDID: 'did:test:device' }))
    await expect(other.publish(params)).rejects.toMatchObject({
      code: 'EK01',
      data: { reason: 'HANDLER_FAILED' },
    })
    expect(refusing.requests.filter((r) => r.procedure === 'hub/v1/publish')).toHaveLength(1)
    await other.dispose()
  }, 10000)

  test('a request still rate-limited after three retries fails with the refusal', async () => {
    const fake = createFakeClient({
      publishError: () =>
        new RequestError(HubErrors.params('RATE_LIMITED', { message: 'slow down' })),
    })
    const adapter = createHubLike({
      runtime: createClockRuntime(),
      createClient: () => fake.client,
      localDID: 'did:test:device',
    })
    collectMessages(adapter.receive({ subscriberDID: 'did:test:device' }))
    await expect(
      adapter.publish({
        senderDID: 'did:test:device',
        topicID: 'topic-limited',
        payload: new Uint8Array([1]),
      }),
    ).rejects.toMatchObject({
      name: 'RequestError',
      code: 'KM07',
      data: { reason: 'RATE_LIMITED' },
    })
    expect(fake.requests.filter((r) => r.procedure === 'hub/v1/publish')).toHaveLength(4)
    await adapter.dispose()
  }, 10000)

  test('a fetch never overtakes a subscribe still waiting for a token', async () => {
    let at = 0
    const wakes: Array<() => void> = []
    const pacer = createRequestPacer({
      rate: 1,
      burst: 1,
      monotonicNow: () => at,
      sleep: (ms) =>
        new Promise<void>((resolve) =>
          wakes.push(() => {
            at += ms
            resolve()
          }),
        ),
    })
    const fake = createFakeClient()
    const adapter = createHubLike({
      runtime: createClockRuntime(),
      createClient: () => fake.client,
      localDID: 'did:test:device',
      pacer,
    })
    collectMessages(adapter.receive({ subscriberDID: 'did:test:device' }))
    await adapter.publish({
      senderDID: 'did:test:device',
      topicID: 'topic-ordered',
      payload: new Uint8Array([1]),
    })

    const subscribed = adapter.subscribe({
      subscriberDID: 'did:test:device',
      topicID: 'topic-ordered',
    })
    await pollUntil({
      predicate: () => wakes.length === 1,
      timeoutMs: 2000,
      what: 'the subscribe to wait for a token',
    })
    const fetched = adapter.fetchTopic?.({
      subscriberDID: 'did:test:device',
      topicID: 'topic-ordered',
    })
    await delay(20)
    expect(fake.requests.map((r) => r.procedure)).toEqual(['hub/v1/publish'])

    wakes.shift()?.()
    await subscribed
    await fetched?.catch(() => {})
    expect(fake.requests.map((r) => r.procedure)).toEqual([
      'hub/v1/publish',
      'hub/v1/subscribe',
      'hub/v1/topic/fetch',
    ])
    await adapter.dispose()
  }, 10000)

  test('dispose settles requests still waiting for a token, logging none as failed', async () => {
    const pacer = createRequestPacer({
      rate: 1,
      burst: 1,
      monotonicNow: () => 0,
      sleep: () => new Promise<void>(() => {}),
    })
    const warnings: Array<string> = []
    const fake = createFakeClient()
    const adapter = createHubLike({
      runtime: createClockRuntime(),
      createClient: () => fake.client,
      localDID: 'did:test:device',
      pacer,
      logger: {
        warn: (message: string) => {
          warnings.push(message)
        },
        debug: () => {},
      } as unknown as CreateHubLikeParams['logger'],
    })
    collectMessages(adapter.receive({ subscriberDID: 'did:test:device' }))
    await adapter.subscribe({ subscriberDID: 'did:test:device', topicID: 'topic-queued' })

    const published = adapter.publish({
      senderDID: 'did:test:device',
      topicID: 'topic-queued',
      payload: new Uint8Array([1]),
    })
    const unsubscribed = req(adapter.unsubscribe)({
      subscriberDID: 'did:test:device',
      topicID: 'topic-queued',
    })
    await delay(20)
    await adapter.dispose()

    await expect(published).rejects.toBeDefined()
    await unsubscribed
    expect(fake.requests.map((r) => r.procedure)).toEqual(['hub/v1/subscribe'])
    expect(warnings).toEqual([])
  }, 10000)
})

describe('createHubLike — reconnect backoff', () => {
  test('rejects backoff settings the delay cannot use at construction', () => {
    const params = {
      runtime: createClockRuntime(),
      createClient: () => createFakeClient().client,
      localDID: 'did:test:device',
    }
    expect(() => createHubLike({ ...params, backoffJitter: 1.5 })).toThrow(RangeError)
    expect(() => createHubLike({ ...params, backoffBaseMs: 0.5 })).toThrow(RangeError)
    expect(() => createHubLike({ ...params, backoffMaxMs: -1 })).toThrow(RangeError)
  })
})

describe('subscription proof factories', () => {
  test.each([
    new Error('signing failed'),
    new RequestError(EnkakuErrors.params('ACCESS_DENIED', { message: 'local signing denied' })),
    new RequestError(HubErrors.params('RATE_LIMITED', { message: 'local signing busy' })),
  ])(
    'subscribe rejects with the factory error while the connection stays healthy (%s)',
    async (error) => {
      const fakes: Array<FakeClient> = []
      let denied = 0
      let calls = 0
      const adapter = createHubLike({
        runtime: createClockRuntime(),
        localDID: 'did:test:device',
        createClient: () => {
          const fake = createFakeClient()
          fakes.push(fake)
          return fake.client
        },
        onAccessDenied: async () => {
          denied++
          return false
        },
        backoffBaseMs: 5,
        backoffMaxMs: 20,
        backoffJitter: 0,
      })
      try {
        await expect(
          adapter.subscribe({
            subscriberDID: 'did:test:device',
            topicID: 'failed',
            proof: async () => {
              calls++
              throw error
            },
          }),
        ).rejects.toBe(error)
        expect(calls).toBe(1)
        await adapter.publish({
          senderDID: 'did:test:device',
          topicID: 'healthy',
          payload: new Uint8Array([1]),
        })
        expect(denied).toBe(0)
        expect(fakes).toHaveLength(1)
        req(fakes[0]).endChannel()
        await pollUntil({ predicate: () => fakes.length === 2, timeoutMs: 2000 })
        await adapter.retryNow()
        expect(calls).toBe(1)
        expect(req(fakes[1]).requests.filter((r) => r.procedure === 'hub/v1/subscribe')).toEqual([])
      } finally {
        await adapter.dispose()
      }
    },
    5000,
  )

  test('a proof subscription queues during an unreachable reconnect without signing', async () => {
    const first = createFakeClient()
    let attempts = 0
    let calls = 0
    let reachable = false
    const fakes = [first]
    const adapter = createHubLike({
      runtime: createClockRuntime(),
      localDID: 'did:test:device',
      createClient: () => {
        if (attempts++ === 0) return first.client
        if (!reachable) throw new Error('hub unreachable')
        const fake = createFakeClient()
        fakes.push(fake)
        return fake.client
      },
      backoffBaseMs: 5,
      backoffMaxMs: 20,
      backoffJitter: 0,
    })
    try {
      await adapter.subscribe({ subscriberDID: 'did:test:device', topicID: 'healthy' })
      first.endChannel()
      await pollUntil({ predicate: () => attempts > 1, timeoutMs: 500 })
      const outcome = await Promise.race([
        Promise.resolve(
          adapter.subscribe({
            subscriberDID: 'did:test:device',
            topicID: 'queued',
            proof: async () => {
              calls++
              return `proof-${calls}`
            },
          }),
        ).then(() => 'queued'),
        delay(100).then(() => 'blocked'),
      ])
      expect(outcome).toBe('queued')
      expect(calls).toBe(0)
      reachable = true
      await adapter.retryNow()
      expect(calls).toBe(1)
      expect(req(fakes[1]).requests).toContainEqual({
        procedure: 'hub/v1/subscribe',
        param: { topicID: 'queued', retention: undefined, proof: 'proof-1' },
      })
      req(fakes[1]).endChannel()
      await pollUntil({ predicate: () => calls === 2, timeoutMs: 500 })
    } finally {
      await adapter.dispose()
    }
  })

  test.each(['reconnect', 'retryNow', 'all fail'] as const)(
    'a replayed factory failure is isolated and recovers on %s',
    async (recovery) => {
      const fakes: Array<FakeClient> = []
      const events: Array<HubLikeEvent> = []
      const error = new RequestError(
        EnkakuErrors.params('ACCESS_DENIED', { message: 'local signer unavailable' }),
      )
      let fail = false
      let denied = 0
      let calls = 0
      const adapter = createHubLike({
        runtime: createClockRuntime(),
        localDID: 'did:test:device',
        createClient: () => {
          const fake = createFakeClient()
          fakes.push(fake)
          return fake.client
        },
        onAccessDenied: async () => {
          denied++
          return false
        },
        backoffBaseMs: 5,
        backoffMaxMs: 20,
        backoffJitter: 0,
      })
      adapter.events?.on('status', (event) => {
        events.push(event)
      })
      try {
        await adapter.subscribe({
          subscriberDID: 'did:test:device',
          topicID: 'signed',
          proof: async () => {
            calls++
            if (fail) throw error
            return 'fresh-proof'
          },
        })
        if (recovery !== 'all fail') {
          await adapter.subscribe({ subscriberDID: 'did:test:device', topicID: 'healthy' })
        }
        fail = true
        req(fakes[0]).endChannel()
        await pollUntil({
          predicate: () => events.some((event) => event.type === 'subscriptionFailed'),
          timeoutMs: 2000,
        })
        await pollUntil({
          predicate: () => events.filter((event) => event.type === 'connected').length === 2,
          timeoutMs: 2000,
        })
        expect(events.find((event) => event.type === 'subscriptionFailed')).toEqual({
          type: 'subscriptionFailed',
          topicID: 'signed',
          error,
        })
        expect(
          req(fakes[1])
            .requests.filter((r) => r.procedure === 'hub/v1/subscribe')
            .map((r) => r.param),
        ).toEqual(recovery === 'all fail' ? [] : [{ topicID: 'healthy', retention: undefined }])
        await delay(80)
        expect(calls).toBe(2)
        expect(fakes).toHaveLength(2)
        expect(denied).toBe(0)
        await adapter.publish({
          senderDID: 'did:test:device',
          topicID: 'healthy',
          payload: new Uint8Array([1]),
        })
        fail = false
        if (recovery === 'reconnect') req(fakes[1]).endChannel()
        else expect(await adapter.retryNow()).toBe(true)
        await pollUntil({ predicate: () => calls === 3, timeoutMs: 2000 })
        await pollUntil({
          predicate: () => {
            return req(fakes.at(-1)).requests.some((r) => {
              return r.procedure === 'hub/v1/subscribe' && r.param?.topicID === 'signed'
            })
          },
          timeoutMs: 2000,
        })
        await adapter.retryNow()
        expect(calls).toBe(3)
      } finally {
        await adapter.dispose()
      }
    },
    5000,
  )

  test('a queued subscription calls its factory after its turn and pacer admission', async () => {
    const grants: Array<() => void> = []
    const calls: Array<string> = []
    const fake = createFakeClient()
    const adapter = createHubLike({
      runtime: createClockRuntime(),
      localDID: 'did:test:device',
      createClient: () => fake.client,
      pacer: { acquire: () => new Promise<void>((resolve) => grants.push(resolve)) },
    })
    const first = adapter.subscribe({
      subscriberDID: 'did:test:device',
      topicID: 'queued',
      proof: async () => {
        calls.push('first')
        return 'first'
      },
    })
    const second = adapter.subscribe({
      subscriberDID: 'did:test:device',
      topicID: 'queued',
      proof: async () => {
        calls.push('second')
        return 'second'
      },
    })
    void Promise.resolve(second).catch(() => {})
    try {
      await pollUntil({ predicate: () => grants.length === 1, timeoutMs: 2000 })
      expect(calls).toEqual([])
      grants.shift()?.()
      await first
      await pollUntil({ predicate: () => grants.length === 1, timeoutMs: 2000 })
      expect(calls).toEqual(['first'])
      grants.shift()?.()
      await second
      expect(calls).toEqual(['first', 'second'])
      expect(fake.requests.map((r) => r.param)).toEqual([
        { topicID: 'queued', retention: undefined, proof: 'first' },
        { topicID: 'queued', retention: undefined, proof: 'second' },
      ])
    } finally {
      grants.shift()?.()
      await adapter.dispose()
    }
  }, 5000)
})

test('a local proof failure does not hide an interrupted remote replay', async () => {
  const fakes: Array<FakeClient> = []
  const events: Array<HubLikeEvent> = []
  const error = new Error('signer unavailable')
  let interrupted = false
  const adapter = createHubLike({
    runtime: createClockRuntime(),
    localDID: 'did:test:device',
    createClient: () => {
      const fake = createFakeClient({
        subscribeError: () => (interrupted ? new Error('connection lost') : undefined),
      })
      fakes.push(fake)
      return fake.client
    },
    backoffBaseMs: 5,
    backoffMaxMs: 20,
    backoffJitter: 0,
  })
  adapter.events?.on('status', (event) => {
    events.push(event)
  })
  try {
    await adapter.subscribe({
      subscriberDID: 'did:test:device',
      topicID: 'local',
      proof: async () => {
        if (interrupted) throw error
        return 'proof'
      },
    })
    await adapter.subscribe({ subscriberDID: 'did:test:device', topicID: 'remote' })
    interrupted = true
    req(fakes[0]).endChannel()
    await pollUntil({ predicate: () => fakes.length >= 3, timeoutMs: 500 })
    expect(events.filter((event) => event.type === 'connected')).toHaveLength(1)
    const failure = events.find(
      (event) => event.type === 'subscriptionFailed' && event.topicID === 'local',
    )
    expect(failure).toEqual({ type: 'subscriptionFailed', topicID: 'local', error })
    if (failure?.type === 'subscriptionFailed') expect(failure.error).toBe(error)
    interrupted = false
    await pollUntil({
      predicate: () => events.filter((event) => event.type === 'connected').length === 2,
      timeoutMs: 2000,
    })
  } finally {
    await adapter.dispose()
  }
}, 5000)

describe('request proof factory failures', () => {
  describe.each(['publish', 'fetch'] as const)('%s', (operation) => {
    test.each([
      new RateLimitedError('local signer busy'),
      new RequestError(HubErrors.params('RATE_LIMITED', { message: 'local signer busy' })),
    ])('preserves local rate-limit failure %s', async (error) => {
      const fake = createFakeClient()
      let calls = 0
      const adapter = createHubLike({
        runtime: createClockRuntime(),
        localDID: 'did:test:device',
        createClient: () => fake.client,
      })
      const proof = async () => {
        calls++
        if (calls === 1) throw error
        return 'unexpected-retry'
      }
      try {
        const result =
          operation === 'publish'
            ? adapter.publish({
                senderDID: 'did:test:device',
                topicID: 'local-failure',
                payload: new Uint8Array([1]),
                proof,
              })
            : adapter.fetchTopic({
                subscriberDID: 'did:test:device',
                topicID: 'local-failure',
                proof,
                bound: true,
              })
        await expect(result).rejects.toBe(error)
        expect(calls).toBe(1)
        expect(fake.requests).toEqual([])
      } finally {
        await adapter.dispose()
      }
    })
  })
})

test.each(['proof first', 'proof later'] as const)(
  'shared subscribers retain the latest proof factory: %s',
  async (order) => {
    const fakes: Array<FakeClient> = []
    let calls = 0
    const adapter = createHubLike({
      runtime: createClockRuntime(),
      localDID: 'did:test:device',
      createClient: () => {
        const fake = createFakeClient()
        fakes.push(fake)
        return fake.client
      },
      backoffBaseMs: 5,
      backoffMaxMs: 20,
      backoffJitter: 0,
    })
    const shared = createSharedHub({ hub: adapter })
    const first = shared.createView()
    const second = shared.createView()
    const subscription = { subscriberDID: 'did:test:device', topicID: 'shared' }
    const proof = async () => {
      calls++
      return `fresh-${calls}`
    }
    try {
      await first.subscribe({ ...subscription, ...(order === 'proof first' ? { proof } : {}) })
      await second.subscribe({ ...subscription, ...(order === 'proof later' ? { proof } : {}) })
      await shared.createView().subscribe({ ...subscription, proof: async () => 'latest' })
      const before = calls
      req(fakes[0]).endChannel()
      await pollUntil({ predicate: () => fakes.length === 2, timeoutMs: 500 })
      await pollUntil({
        predicate: () => req(fakes[1]).requests.some((r) => r.procedure === 'hub/v1/subscribe'),
        timeoutMs: 500,
      })
      expect(req(fakes[1]).requests).toContainEqual({
        procedure: 'hub/v1/subscribe',
        param: { topicID: 'shared', retention: undefined, proof: 'latest' },
      })
      expect(calls).toBe(before)
    } finally {
      shared.dispose()
      await adapter.dispose()
    }
  },
)

test('mixed replay failures report the network Error instead of the proof sentinel', async () => {
  const networkError = new Error('network unavailable')
  const failures: Array<unknown> = []
  setup({
    sinks: {
      capture: (record) => {
        if (record.message.join('').includes('reconnect attempt failed'))
          failures.push(record.properties.error)
      },
    },
    loggers: [
      { category: ['logtape', 'meta'], lowestLevel: 'error', sinks: [] },
      { category: ['mixed-replay'], lowestLevel: 'debug', sinks: ['capture'] },
    ],
  })
  let interrupted = false
  const fakes: Array<FakeClient> = []
  const adapter = createHubLike({
    runtime: createClockRuntime(),
    localDID: 'did:test:device',
    logger: getLogger(['mixed-replay']),
    createClient: () => {
      const fake = createFakeClient({
        subscribeError: () => (interrupted ? networkError : undefined),
      })
      fakes.push(fake)
      return fake.client
    },
    backoffBaseMs: 5,
    backoffMaxMs: 20,
    backoffJitter: 0,
  })
  try {
    await adapter.subscribe({
      subscriberDID: 'did:test:device',
      topicID: 'local',
      proof: async () => {
        if (interrupted) throw new Error('signer failed')
        return 'proof'
      },
    })
    await adapter.subscribe({ subscriberDID: 'did:test:device', topicID: 'remote' })
    interrupted = true
    req(fakes[0]).endChannel()
    await pollUntil({ predicate: () => failures.length > 0, timeoutMs: 500 })
    expect(failures[0]).toBe(networkError)
    expect(failures[0]).toBeInstanceOf(Error)
  } finally {
    await adapter.dispose()
    reset()
  }
})

test('a reconnect failure listener can await a fetch without holding the reconnect gate', async () => {
  const fakes: Array<FakeClient> = []
  let fail = false
  let fetched = false
  const adapter = createHubLike({
    runtime: createClockRuntime(),
    localDID: 'did:test:device',
    createClient: () => {
      const fake = createFakeClient()
      fakes.push(fake)
      return fake.client
    },
    backoffBaseMs: 5,
    backoffMaxMs: 20,
    backoffJitter: 0,
  })
  adapter.events?.on('status', async (event) => {
    if (event.type !== 'subscriptionFailed') return
    await adapter.fetchTopic({ subscriberDID: 'did:test:device', topicID: 'healthy' })
    fetched = true
  })
  try {
    await adapter.subscribe({ subscriberDID: 'did:test:device', topicID: 'healthy' })
    await adapter.subscribe({
      subscriberDID: 'did:test:device',
      topicID: 'signed',
      proof: async () => {
        if (fail) throw new Error('signer failed')
        return 'proof'
      },
    })
    fail = true
    req(fakes[0]).endChannel()
    await pollUntil({ predicate: () => fetched, timeoutMs: 500 })
  } finally {
    await adapter.dispose()
  }
})

describe('host recovery after access denial', () => {
  test.each(['open', 'reconnect', 'channel', 'topic retry', 'retryNow'] as const)(
    'a repaired audience recovers after denial at %s',
    async (source) => {
      vi.useFakeTimers()
      const denial = new RequestError(
        EnkakuErrors.params('ACCESS_DENIED', { message: 'Invalid audience' }),
      )
      const first = createFakeClient()
      let subscriptions = 0
      const refused = createFakeClient({
        subscribeError: () => {
          if (source === 'topic retry' || source === 'retryNow') {
            if (subscriptions++ === 0)
              return new RequestError(EnkakuErrors.params('HANDLER_LIMIT', { message: 'Busy' }))
          }
          return denial
        },
      })
      const recovered = createFakeClient()
      const createClient = vi.fn(() => recovered.client)
      if (source === 'open')
        createClient.mockImplementationOnce(() => {
          throw denial
        })
      else createClient.mockImplementationOnce(() => first.client)
      if (source !== 'open' && source !== 'channel')
        createClient.mockImplementationOnce(() => refused.client)
      const onAccessDenied = vi.fn(async () => true)
      const adapter = createHubLike({
        runtime: createClockRuntime(),
        createClient,
        onAccessDenied,
        localDID: 'device',
        pacer: { acquire: async () => {} },
        backoffBaseMs: 20,
        backoffMaxMs: 200,
        backoffJitter: 0,
      })
      const events: Array<HubLikeEvent> = []
      adapter.events?.on('status', (event) => {
        events.push(event)
      })
      try {
        const stream = adapter.receive({ subscriberDID: 'device' })
        const next = stream[Symbol.asyncIterator]().next()
        if (source === 'open') {
          await vi.advanceTimersByTimeAsync(0)
        } else {
          await adapter.subscribe({
            subscriberDID: 'device',
            topicID: 'kept',
            retention: 5,
            proof: async () => 'signed',
          })
          if (source === 'channel') first.refuseChannel(denial)
          else first.endChannel()
          await vi.advanceTimersByTimeAsync(20)
          if (source === 'retryNow') await adapter.retryNow()
        }
        await vi.advanceTimersByTimeAsync(500)
        expect(onAccessDenied).toHaveBeenCalledTimes(1)
        expect(createClient).toHaveBeenCalledTimes(
          source === 'open' || source === 'channel' ? 2 : 3,
        )
        expect(events).toContainEqual({ type: 'disconnected' })
        expect(
          events.filter((event) => event.type === 'disconnected' && event.error != null),
        ).toEqual([])
        if (source !== 'open')
          expect(recovered.requests).toContainEqual({
            procedure: 'hub/v1/subscribe',
            param: { topicID: 'kept', retention: 5, proof: 'signed' },
          })
        recovered.pushMessage({
          sequenceID: 'after',
          senderDID: 'sender',
          topicID: wireTopic('kept'),
          payload: 'AQ==',
        })
        await expect(next).resolves.toMatchObject({ done: false, value: { sequenceID: 'after' } })
      } finally {
        await adapter.dispose()
        vi.useRealTimers()
      }
    },
  )

  test('pending host recovery holds traffic and honours topic changes', async () => {
    vi.useFakeTimers()
    const decision = defer<boolean>()
    const first = createFakeClient()
    const second = createFakeClient()
    const createClient = vi.fn(() => second.client).mockImplementationOnce(() => first.client)
    const handler = vi.fn(() => decision.promise)
    const adapter = createHubLike({
      runtime: createClockRuntime(),
      createClient,
      onAccessDenied: handler,
      localDID: 'device',
      pacer: { acquire: async () => {} },
      backoffBaseMs: 20,
      backoffMaxMs: 200,
      backoffJitter: 0,
    })
    try {
      await adapter.subscribe({ subscriberDID: 'device', topicID: 'removed' })
      const stream = adapter.receive({ subscriberDID: 'device' })
      stream.ack?.('before-denial')
      first.refuseChannel(
        new RequestError(EnkakuErrors.params('ACCESS_DENIED', { message: 'Denied' })),
      )
      await vi.advanceTimersByTimeAsync(0)
      const requests = first.requests.length
      let published = false
      const publish = adapter.publish({
        senderDID: 'device',
        topicID: 'queued',
        payload: new Uint8Array([1]),
      })
      void publish.then(() => {
        published = true
      })
      const retry = req(adapter.retryNow)()
      await adapter.subscribe({
        subscriberDID: 'device',
        topicID: 'queued',
        proof: async () => 'new proof',
      })
      await req(adapter.unsubscribe)({ subscriberDID: 'device', topicID: 'removed' })
      stream.ack?.('unacknowledged')
      await vi.advanceTimersByTimeAsync(600)
      expect(published).toBe(false)
      expect(first.requests).toHaveLength(requests)
      expect(first.sends).toEqual([])
      expect(createClient).toHaveBeenCalledTimes(1)
      decision.resolve(true)
      await vi.advanceTimersByTimeAsync(200)
      await expect(retry).resolves.toBe(true)
      await expect(publish).resolves.toHaveProperty('sequenceID')
      expect(second.requests.filter((request) => request.procedure === 'hub/v1/subscribe')).toEqual(
        [
          {
            procedure: 'hub/v1/subscribe',
            param: { topicID: 'queued', retention: undefined, proof: 'new proof' },
          },
        ],
      )
      expect(second.sends).toContainEqual({ ack: ['before-denial', 'unacknowledged'] })
      expect(handler).toHaveBeenCalledTimes(1)
    } finally {
      decision.resolve(false)
      await adapter.dispose()
      vi.useRealTimers()
    }
  })

  test('dispose completes while the host decision is pending', async () => {
    vi.useFakeTimers()
    const decision = defer<boolean>()
    const first = createFakeClient()
    const createClient = vi.fn(() => first.client)
    const adapter = createHubLike({
      runtime: createClockRuntime(),
      createClient,
      localDID: 'device',
      onAccessDenied: () => decision.promise,
    })
    try {
      const stream = adapter.receive({ subscriberDID: 'device' })
      await vi.advanceTimersByTimeAsync(0)
      first.refuseChannel(
        new RequestError(EnkakuErrors.params('ACCESS_DENIED', { message: 'Denied' })),
      )
      await vi.advanceTimersByTimeAsync(0)
      const retries: Array<boolean> = []
      void req(adapter.retryNow)().then((value) => {
        retries.push(value)
      })
      let disposed = false
      void adapter.dispose().then(() => {
        disposed = true
      })
      await vi.advanceTimersByTimeAsync(0)
      expect(disposed).toBe(true)
      expect(retries).toEqual([false])
      decision.resolve(true)
      await vi.advanceTimersByTimeAsync(10000)
      expect(createClient).toHaveBeenCalledTimes(1)
      await expect(stream[Symbol.asyncIterator]().next()).resolves.toMatchObject({ done: true })
    } finally {
      decision.resolve(false)
      await adapter.dispose()
      vi.useRealTimers()
    }
  })

  test('repeated repairs retain growing reconnect backoff', async () => {
    vi.useFakeTimers()
    const createClient = vi.fn(() => {
      throw new RequestError(EnkakuErrors.params('ACCESS_DENIED', { message: 'Denied' }))
    })
    const adapter = createHubLike({
      runtime: createClockRuntime(),
      createClient,
      localDID: 'device',
      onAccessDenied: async () => true,
      backoffBaseMs: 20,
      backoffMaxMs: 200,
      backoffJitter: 0,
    })
    try {
      const opening = adapter.publish({
        senderDID: 'device',
        topicID: 't',
        payload: new Uint8Array([1]),
      })
      await expect(opening).rejects.toMatchObject({
        code: 'EK04',
        data: { reason: 'ACCESS_DENIED' },
      })
      expect(createClient).toHaveBeenCalledTimes(1)
      for (const [delay, count] of [
        [20, 2],
        [40, 3],
        [80, 4],
        [160, 5],
      ]) {
        await vi.advanceTimersByTimeAsync(req(delay) - 1)
        expect(createClient).toHaveBeenCalledTimes(req(count) - 1)
        await vi.advanceTimersByTimeAsync(1)
        expect(createClient).toHaveBeenCalledTimes(req(count))
      }
    } finally {
      await adapter.dispose()
      vi.useRealTimers()
    }
  })
})

describe('denial connection identity', () => {
  test.each([false, true])(
    'a late topic retry denial shares the live decision or leaves its replacement healthy (%s)',
    async (replace) => {
      vi.useFakeTimers()
      const denial = new RequestError(EnkakuErrors.params('ACCESS_DENIED', { message: 'Denied' }))
      const response = defer<unknown>()
      const decision = defer<boolean>()
      const first = createFakeClient()
      let requests = 0
      const second = createFakeClient({
        subscribeError: (topicID) => {
          if (topicID === 'answered') return
          if (requests++ === 0)
            return new RequestError(EnkakuErrors.params('HANDLER_LIMIT', { message: 'Busy' }))
          return response.promise
        },
      })
      const third = createFakeClient()
      const createClient = vi
        .fn(() => third.client)
        .mockImplementationOnce(() => first.client)
        .mockImplementationOnce(() => second.client)
      const handler = vi.fn(() => decision.promise)
      const adapter = createHubLike({
        runtime: createClockRuntime(),
        createClient,
        localDID: 'device',
        onAccessDenied: handler,
        pacer: { acquire: async () => {} },
        backoffBaseMs: 20,
        backoffMaxMs: 200,
        backoffJitter: 0,
      })
      try {
        await adapter.subscribe({ subscriberDID: 'device', topicID: 'kept' })
        await adapter.subscribe({ subscriberDID: 'device', topicID: 'answered' })
        first.endChannel()
        await vi.advanceTimersByTimeAsync(20)
        const retry = req(adapter.retryNow)()
        await vi.advanceTimersByTimeAsync(0)
        expect(second.requests.filter((request) => request.param?.topicID === 'kept')).toHaveLength(
          2,
        )
        if (replace) second.endChannel()
        else second.refuseChannel(denial)
        await vi.advanceTimersByTimeAsync(replace ? 40 : 0)
        if (replace) expect(createClient).toHaveBeenCalledTimes(3)
        response.resolve(denial)
        await vi.advanceTimersByTimeAsync(0)
        expect(handler).toHaveBeenCalledTimes(replace ? 0 : 1)
        decision.resolve(true)
        await vi.advanceTimersByTimeAsync(200)
        await expect(retry).resolves.toBe(false)
        await expect(
          adapter.publish({ senderDID: 'device', topicID: 'kept', payload: new Uint8Array([1]) }),
        ).resolves.toHaveProperty('sequenceID')
        expect(createClient).toHaveBeenCalledTimes(3)
      } finally {
        response.resolve(denial)
        decision.resolve(false)
        await adapter.dispose()
        vi.useRealTimers()
      }
    },
  )

  test.each(['false', 'throw', 'absent', 'undefined'] as const)(
    'a host decision of %s remains terminal',
    async (outcome) => {
      vi.useFakeTimers()
      const first = createFakeClient()
      const denial = new RequestError(EnkakuErrors.params('ACCESS_DENIED', { message: 'Denied' }))
      const createClient = vi.fn(() => first.client)
      const params: CreateHubLikeParams = {
        runtime: createClockRuntime(),
        createClient,
        localDID: 'device',
        onAccessDenied:
          outcome === 'absent'
            ? undefined
            : async () => {
                if (outcome === 'throw') throw new Error('Handler failed')
                if (outcome === 'undefined') return JSON.parse('null') ?? undefined
                return false
              },
      }
      const adapter = createHubLike(params)
      try {
        const stream = adapter.receive({ subscriberDID: 'device' })
        await vi.advanceTimersByTimeAsync(0)
        first.refuseChannel(denial)
        await vi.advanceTimersByTimeAsync(10000)
        await expect(stream[Symbol.asyncIterator]().next()).resolves.toMatchObject({ done: true })
        await expect(
          adapter.publish({ senderDID: 'device', topicID: 't', payload: new Uint8Array([1]) }),
        ).rejects.toBe(denial)
        expect(createClient).toHaveBeenCalledTimes(1)
      } finally {
        await adapter.dispose()
        vi.useRealTimers()
      }
    },
  )
})

test('a receive refusal during first open preserves the denial for its caller', async () => {
  vi.useFakeTimers()
  const denial = new RequestError(EnkakuErrors.params('ACCESS_DENIED', { message: 'Denied' }))
  const first = createFakeClient()
  const second = createFakeClient()
  first.refuseChannel(denial)
  const createClient = vi.fn(() => second.client).mockImplementationOnce(() => first.client)
  const adapter = createHubLike({
    runtime: createClockRuntime(),
    createClient,
    localDID: 'device',
    onAccessDenied: async () => true,
    backoffBaseMs: 20,
    backoffMaxMs: 100,
    backoffJitter: 0,
  })
  try {
    await expect(
      adapter.publish({ senderDID: 'device', topicID: 't', payload: new Uint8Array([1]) }),
    ).rejects.toBe(denial)
    await vi.advanceTimersByTimeAsync(200)
    expect(createClient).toHaveBeenCalledTimes(2)
    await expect(
      adapter.publish({ senderDID: 'device', topicID: 't', payload: new Uint8Array([1]) }),
    ).resolves.toHaveProperty('sequenceID')
  } finally {
    await adapter.dispose()
    vi.useRealTimers()
  }
})

test('a pending denial pauses an already scheduled reconnect', async () => {
  vi.useFakeTimers()
  const response = defer<unknown>()
  const decision = defer<boolean>()
  const first = createFakeClient()
  let requests = 0
  const second = createFakeClient({
    subscribeError: () => {
      if (requests++ === 0)
        return new RequestError(EnkakuErrors.params('HANDLER_LIMIT', { message: 'Busy' }))
      return response.promise
    },
  })
  const third = createFakeClient()
  const createClient = vi
    .fn(() => third.client)
    .mockImplementationOnce(() => first.client)
    .mockImplementationOnce(() => second.client)
  const adapter = createHubLike({
    runtime: createClockRuntime(),
    createClient,
    localDID: 'device',
    onAccessDenied: () => decision.promise,
    pacer: { acquire: async () => {} },
    backoffBaseMs: 20,
    backoffMaxMs: 200,
    backoffJitter: 0,
  })
  try {
    await adapter.subscribe({ subscriberDID: 'device', topicID: 'kept' })
    first.endChannel()
    await vi.advanceTimersByTimeAsync(20)
    const retry = req(adapter.retryNow)()
    await vi.advanceTimersByTimeAsync(0)
    second.endChannel()
    await vi.advanceTimersByTimeAsync(0)
    response.resolve(new RequestError(EnkakuErrors.params('ACCESS_DENIED', { message: 'Denied' })))
    await vi.advanceTimersByTimeAsync(200)
    expect(createClient).toHaveBeenCalledTimes(2)
    decision.resolve(true)
    await vi.advanceTimersByTimeAsync(200)
    await expect(retry).resolves.toBe(false)
    expect(createClient).toHaveBeenCalledTimes(3)
  } finally {
    response.resolve(undefined)
    decision.resolve(false)
    await adapter.dispose()
    vi.useRealTimers()
  }
})

describe('denial and reconnect scheduling', () => {
  test.each([
    { decisionAt: 10, endAt: 0, disposeAt: null },
    { decisionAt: 60, endAt: 0, disposeAt: null },
    { decisionAt: 40, endAt: 0, disposeAt: null },
    { decisionAt: 10, endAt: 15, disposeAt: null },
    { decisionAt: 60, endAt: 0, disposeAt: 30 },
    { decisionAt: 10, endAt: 0, disposeAt: 15 },
  ])('a sleeping attempt has one successor %j', async ({ decisionAt, endAt, disposeAt }) => {
    vi.useFakeTimers()
    const decision = defer<boolean>()
    const first = createFakeClient()
    const refused = createFakeClient({ subscribeError: () => new Error('Offline') })
    const healthy = createFakeClient()
    const createClient = vi
      .fn(() => healthy.client)
      .mockImplementationOnce(() => first.client)
      .mockImplementationOnce(() => refused.client)
    const adapter = createHubLike({
      runtime: createClockRuntime(),
      createClient,
      localDID: 'device',
      onAccessDenied: () => decision.promise,
      pacer: { acquire: async () => {} },
      backoffBaseMs: 20,
      backoffMaxMs: 200,
      backoffJitter: 0,
    })
    try {
      await adapter.subscribe({ subscriberDID: 'device', topicID: 'kept' })
      first.endChannel()
      await vi.advanceTimersByTimeAsync(20)
      expect(createClient).toHaveBeenCalledTimes(2)
      setTimeout(
        () =>
          refused.refuseChannel(
            new RequestError(EnkakuErrors.params('ACCESS_DENIED', { message: 'Denied' })),
          ),
        endAt,
      )
      setTimeout(() => decision.resolve(true), decisionAt)
      let disposal: Promise<void> | undefined
      if (disposeAt != null)
        setTimeout(() => {
          disposal = adapter.dispose()
        }, disposeAt)
      await vi.advanceTimersByTimeAsync(1000)
      await disposal
      expect(createClient).toHaveBeenCalledTimes(disposeAt == null ? 3 : 2)
      if (disposeAt == null) {
        await expect(
          adapter.publish({ senderDID: 'device', topicID: 'kept', payload: new Uint8Array([1]) }),
        ).resolves.toHaveProperty('sequenceID')
        await vi.advanceTimersByTimeAsync(1000)
        expect(createClient).toHaveBeenCalledTimes(3)
      }
    } finally {
      decision.resolve(false)
      await adapter.dispose()
      vi.useRealTimers()
    }
  })

  test.each(['pending', 'repaired'] as const)(
    'retryNow follows the next attempt after a %s reconnect denial',
    async (when) => {
      vi.useFakeTimers()
      const decision = defer<boolean>()
      const first = createFakeClient()
      const refused = createFakeClient({
        subscribeError: () =>
          new RequestError(EnkakuErrors.params('ACCESS_DENIED', { message: 'Denied' })),
      })
      const healthy = createFakeClient()
      const createClient = vi
        .fn(() => healthy.client)
        .mockImplementationOnce(() => first.client)
        .mockImplementationOnce(() => refused.client)
      const adapter = createHubLike({
        runtime: createClockRuntime(),
        createClient,
        localDID: 'device',
        onAccessDenied: () => decision.promise,
        pacer: { acquire: async () => {} },
        backoffBaseMs: 20,
        backoffMaxMs: 200,
        backoffJitter: 0,
      })
      try {
        await adapter.subscribe({ subscriberDID: 'device', topicID: 'kept' })
        first.endChannel()
        await vi.advanceTimersByTimeAsync(20)
        if (when === 'repaired') {
          decision.resolve(true)
          await vi.advanceTimersByTimeAsync(0)
        }
        const results: Array<boolean> = []
        const retry = req(adapter.retryNow)().then((value) => {
          results.push(value)
          return value
        })
        await vi.advanceTimersByTimeAsync(0)
        if (when === 'pending') {
          expect(results).toEqual([])
          expect(createClient).toHaveBeenCalledTimes(2)
          decision.resolve(true)
          await vi.advanceTimersByTimeAsync(0)
          expect(results).toEqual([])
          await vi.advanceTimersByTimeAsync(40)
        }
        expect(createClient).toHaveBeenCalledTimes(3)
        await expect(retry).resolves.toBe(true)
      } finally {
        decision.resolve(false)
        await adapter.dispose()
        vi.useRealTimers()
      }
    },
  )

  test.each([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])(
    'traffic waits for a denial during or just after reconnect opens (%s microtasks)',
    async (ticks) => {
      vi.useFakeTimers()
      const decision = defer<boolean>()
      const first = createFakeClient()
      const second = createFakeClient({
        subscribeError: () => {
          void (async () => {
            for (let i = 0; i < ticks; i++) await Promise.resolve()
            second.refuseChannel(
              new RequestError(EnkakuErrors.params('ACCESS_DENIED', { message: 'Denied' })),
            )
          })()
        },
      })
      const healthy = createFakeClient()
      const createClient = vi
        .fn(() => healthy.client)
        .mockImplementationOnce(() => first.client)
        .mockImplementationOnce(() => second.client)
      const handler = vi.fn(() => decision.promise)
      const adapter = createHubLike({
        runtime: createClockRuntime(),
        createClient,
        localDID: 'device',
        onAccessDenied: handler,
        pacer: { acquire: async () => {} },
        backoffBaseMs: 20,
        backoffMaxMs: 200,
        backoffJitter: 0,
      })
      try {
        await adapter.subscribe({ subscriberDID: 'device', topicID: 'kept' })
        first.endChannel()
        await vi.advanceTimersByTimeAsync(20)
        expect(handler).toHaveBeenCalledTimes(1)
        expect(adapter.connected).toBe(false)
        const outcomes: Array<string> = []
        const publish = adapter
          .publish({ senderDID: 'device', topicID: 'kept', payload: new Uint8Array([1]) })
          .then(
            () => {
              outcomes.push('published')
            },
            (error: unknown) => {
              outcomes.push(String(error))
            },
          )
        await vi.advanceTimersByTimeAsync(200)
        expect(outcomes).toEqual([])
        decision.resolve(true)
        await vi.advanceTimersByTimeAsync(200)
        await publish
        expect(outcomes).toEqual(['published'])
        expect(createClient).toHaveBeenCalledTimes(3)
      } finally {
        decision.resolve(false)
        await adapter.dispose()
        vi.useRealTimers()
      }
    },
  )

  test('ordinary channel loss during open reports connected before disconnected', async () => {
    vi.useFakeTimers()
    const first = createFakeClient()
    first.endChannel()
    const adapter = createHubLike({
      runtime: createClockRuntime(),
      createClient: () => first.client,
      localDID: 'device',
    })
    const events: Array<string> = []
    adapter.events?.on('status', (event) => {
      events.push(event.type)
    })
    try {
      adapter.receive({ subscriberDID: 'device' })
      await vi.advanceTimersByTimeAsync(0)
      expect(events.slice(0, 2)).toEqual(['connected', 'disconnected'])
    } finally {
      await adapter.dispose()
      vi.useRealTimers()
    }
  })
})

describe('denial quiesces asynchronous work', () => {
  test.each(['publish', 'fetch', 'subscribe'] as const)(
    'a slow %s proof cannot send on a denied client',
    async (operation) => {
      vi.useFakeTimers()
      const decision = defer<boolean>()
      const signed = defer<string>()
      const proof = vi.fn(() => signed.promise)
      const first = createFakeClient()
      const healthy = createFakeClient()
      const adapter = createHubLike({
        runtime: createClockRuntime(),
        createClient: vi.fn(() => healthy.client).mockImplementationOnce(() => first.client),
        localDID: 'device',
        onAccessDenied: () => decision.promise,
        pacer: { acquire: async () => {} },
        backoffBaseMs: 20,
        backoffMaxMs: 200,
        backoffJitter: 0,
      })
      try {
        await adapter.subscribe({ subscriberDID: 'device', topicID: 'kept' })
        const outcomes: Array<string> = []
        const pending = Promise.resolve(
          operation === 'publish'
            ? adapter.publish({
                senderDID: 'device',
                topicID: 'slow',
                payload: new Uint8Array([1]),
                proof,
              })
            : operation === 'fetch'
              ? req(adapter.fetchTopic)({ subscriberDID: 'device', topicID: 'slow', proof })
              : adapter.subscribe({ subscriberDID: 'device', topicID: 'slow', proof }),
        ).then(
          () => {
            outcomes.push('success')
          },
          (error: unknown) => {
            outcomes.push(getErrorDetails(error)?.reason ?? String(error))
          },
        )
        await vi.advanceTimersByTimeAsync(0)
        expect(proof).toHaveBeenCalledTimes(1)
        const requests = first.requests.length
        first.refuseChannel(
          new RequestError(EnkakuErrors.params('ACCESS_DENIED', { message: 'Denied' })),
        )
        await vi.advanceTimersByTimeAsync(0)
        signed.resolve('signed')
        await vi.advanceTimersByTimeAsync(0)
        expect(first.requests).toHaveLength(requests)
        expect(outcomes).toEqual(operation === 'subscribe' ? [] : ['HUB_CONNECTION_REPLACED'])
        decision.resolve(true)
        await vi.advanceTimersByTimeAsync(200)
        await pending
        if (operation === 'subscribe') expect(outcomes).toEqual(['success'])
      } finally {
        signed.resolve('signed')
        decision.resolve(false)
        await adapter.dispose()
        vi.useRealTimers()
      }
    },
  )

  test('a denial during open suppresses stale subscription failure events', async () => {
    vi.useFakeTimers()
    const decision = defer<boolean>()
    const subscriptions = defer<void>()
    const first = createFakeClient()
    const second = createFakeClient({
      subscribeError: async (topicID) => {
        await subscriptions.promise
        return topicID === 'busy'
          ? new RequestError(EnkakuErrors.params('HANDLER_LIMIT', { message: 'Busy' }))
          : undefined
      },
    })
    const healthy = createFakeClient()
    const adapter = createHubLike({
      runtime: createClockRuntime(),
      createClient: vi
        .fn(() => healthy.client)
        .mockImplementationOnce(() => first.client)
        .mockImplementationOnce(() => second.client),
      localDID: 'device',
      onAccessDenied: () => decision.promise,
      pacer: { acquire: async () => {} },
      backoffBaseMs: 20,
      backoffMaxMs: 200,
      backoffJitter: 0,
    })
    const events: Array<HubLikeEvent> = []
    adapter.events?.on('status', (event) => {
      events.push(event)
    })
    try {
      await adapter.subscribe({ subscriberDID: 'device', topicID: 'kept' })
      await adapter.subscribe({ subscriberDID: 'device', topicID: 'busy' })
      first.endChannel()
      await vi.advanceTimersByTimeAsync(20)
      second.refuseChannel(
        new RequestError(EnkakuErrors.params('ACCESS_DENIED', { message: 'Denied' })),
      )
      await vi.advanceTimersByTimeAsync(0)
      subscriptions.resolve()
      await vi.advanceTimersByTimeAsync(0)
      expect(events.filter((event) => event.type === 'subscriptionFailed')).toEqual([])
      decision.resolve(true)
      await vi.advanceTimersByTimeAsync(200)
      expect(events.filter((event) => event.type === 'connected')).toHaveLength(2)
    } finally {
      subscriptions.resolve()
      decision.resolve(false)
      await adapter.dispose()
      vi.useRealTimers()
    }
  })
})

test('retryNow preserves the remaining backoff during a sleeping attempt denial', async () => {
  vi.useFakeTimers()
  const decision = defer<boolean>()
  const first = createFakeClient()
  const second = createFakeClient({ subscribeError: () => new Error('Offline') })
  const healthy = createFakeClient()
  const createClient = vi
    .fn(() => healthy.client)
    .mockImplementationOnce(() => first.client)
    .mockImplementationOnce(() => second.client)
  const adapter = createHubLike({
    runtime: createClockRuntime(),
    createClient,
    localDID: 'device',
    onAccessDenied: () => decision.promise,
    pacer: { acquire: async () => {} },
    backoffBaseMs: 20,
    backoffMaxMs: 200,
    backoffJitter: 0,
  })
  try {
    await adapter.subscribe({ subscriberDID: 'device', topicID: 'kept' })
    first.endChannel()
    await vi.advanceTimersByTimeAsync(20)
    second.refuseChannel(
      new RequestError(EnkakuErrors.params('ACCESS_DENIED', { message: 'Denied' })),
    )
    await vi.advanceTimersByTimeAsync(0)
    const retry = req(adapter.retryNow)()
    await vi.advanceTimersByTimeAsync(10)
    decision.resolve(true)
    await vi.advanceTimersByTimeAsync(29)
    expect(createClient).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(createClient).toHaveBeenCalledTimes(3)
    await expect(retry).resolves.toBe(true)
  } finally {
    decision.resolve(false)
    await adapter.dispose()
    vi.useRealTimers()
  }
})

test.each([0, 1])(
  'a denial at initial open completion preserves the original error (%s microtasks)',
  async (ticks) => {
    vi.useFakeTimers()
    const decision = defer<boolean>()
    const denial = new RequestError(EnkakuErrors.params('ACCESS_DENIED', { message: 'Denied' }))
    const first = createFakeClient({
      onCreateChannel: () => {
        void (async () => {
          for (let i = 0; i < ticks; i++) await Promise.resolve()
          first.refuseChannel(denial)
        })()
      },
    })
    const healthy = createFakeClient()
    const adapter = createHubLike({
      runtime: createClockRuntime(),
      createClient: vi.fn(() => healthy.client).mockImplementationOnce(() => first.client),
      localDID: 'device',
      onAccessDenied: () => decision.promise,
      pacer: { acquire: async () => {} },
      backoffBaseMs: 20,
      backoffMaxMs: 200,
      backoffJitter: 0,
    })
    const events: Array<string> = []
    const outcomes: Array<string> = []
    const errors: Array<unknown> = []
    adapter.events?.on('status', (event) => {
      events.push(event.type)
    })
    try {
      const opening = adapter
        .publish({ senderDID: 'device', topicID: 't', payload: new Uint8Array([1]) })
        .then(
          () => {
            outcomes.push('success')
          },
          (error: unknown) => {
            errors.push(error)
            outcomes.push('denied')
          },
        )
      await vi.advanceTimersByTimeAsync(0)
      expect(events).toEqual([])
      expect(outcomes).toEqual([])
      decision.resolve(true)
      await vi.advanceTimersByTimeAsync(200)
      await opening
      expect(outcomes).toEqual(['denied'])
      expect(errors).toHaveLength(1)
      expect(errors[0]).toBe(denial)
      expect(events).toEqual(['disconnected', 'reconnecting', 'connected'])
    } finally {
      decision.resolve(false)
      await adapter.dispose()
      vi.useRealTimers()
    }
  },
)

test('a pending topic denial discards frames from the refused client', async () => {
  vi.useFakeTimers()
  const decision = defer<boolean>()
  const denial = new RequestError(EnkakuErrors.params('ACCESS_DENIED', { message: 'Denied' }))
  const first = createFakeClient()
  let attempts = 0
  const second = createFakeClient({
    subscribeError: (topicID) => {
      if (topicID === 'answered') return
      return attempts++ === 0
        ? new RequestError(EnkakuErrors.params('HANDLER_LIMIT', { message: 'Busy' }))
        : denial
    },
  })
  const healthy = createFakeClient()
  const handler = vi.fn(() => decision.promise)
  const adapter = createHubLike({
    runtime: createClockRuntime(),
    createClient: vi
      .fn(() => healthy.client)
      .mockImplementationOnce(() => first.client)
      .mockImplementationOnce(() => second.client),
    localDID: 'device',
    onAccessDenied: handler,
    pacer: { acquire: async () => {} },
    backoffBaseMs: 20,
    backoffMaxMs: 200,
    backoffJitter: 0,
  })
  try {
    await adapter.subscribe({ subscriberDID: 'device', topicID: 'kept' })
    await adapter.subscribe({ subscriberDID: 'device', topicID: 'answered' })
    const stream = adapter.receive({ subscriberDID: 'device' })
    const frames: Array<string> = []
    const next = stream[Symbol.asyncIterator]()
      .next()
      .then((result) => {
        if (!result.done) frames.push(result.value.sequenceID)
      })
    first.endChannel()
    await vi.advanceTimersByTimeAsync(40)
    expect(handler).toHaveBeenCalledTimes(1)
    second.pushMessage({
      sequenceID: 'refused',
      senderDID: 'sender',
      topicID: wireTopic('kept'),
      payload: 'AQ==',
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(frames).toEqual([])
    decision.resolve(true)
    await vi.advanceTimersByTimeAsync(200)
    healthy.pushMessage({
      sequenceID: 'healthy',
      senderDID: 'sender',
      topicID: wireTopic('kept'),
      payload: 'AQ==',
    })
    await next
    expect(frames).toEqual(['healthy'])
  } finally {
    decision.resolve(false)
    await adapter.dispose()
    vi.useRealTimers()
  }
})

test('late channel rejection cannot contaminate a replacement channel', async () => {
  vi.useFakeTimers()
  const denial = new RequestError(EnkakuErrors.params('ACCESS_DENIED', { message: 'Denied' }))
  const first = createFakeClient()
  let attempts = 0
  const second = createFakeClient({
    closeKeepsCallPending: true,
    subscribeError: (topicID) => {
      if (topicID === 'answered') return
      return attempts++ === 0
        ? new RequestError(EnkakuErrors.params('HANDLER_LIMIT', { message: 'Busy' }))
        : denial
    },
  })
  const healthy = createFakeClient()
  const last = createFakeClient()
  const createClient = vi
    .fn(() => last.client)
    .mockImplementationOnce(() => first.client)
    .mockImplementationOnce(() => second.client)
    .mockImplementationOnce(() => healthy.client)
  const handler = vi.fn(async () => true)
  const adapter = createHubLike({
    runtime: createClockRuntime(),
    createClient,
    localDID: 'device',
    onAccessDenied: handler,
    pacer: { acquire: async () => {} },
    backoffBaseMs: 20,
    backoffMaxMs: 200,
    backoffJitter: 0,
  })
  try {
    await adapter.subscribe({ subscriberDID: 'device', topicID: 'kept' })
    await adapter.subscribe({ subscriberDID: 'device', topicID: 'answered' })
    first.endChannel()
    await vi.advanceTimersByTimeAsync(200)
    expect(createClient).toHaveBeenCalledTimes(3)
    expect(handler).toHaveBeenCalledTimes(1)
    second.refuseChannel(denial)
    await vi.advanceTimersByTimeAsync(0)
    healthy.endChannel()
    await vi.advanceTimersByTimeAsync(200)
    expect(handler).toHaveBeenCalledTimes(1)
    expect(createClient).toHaveBeenCalledTimes(4)
  } finally {
    second.endChannel()
    await adapter.dispose()
    vi.useRealTimers()
  }
})

test('a delayed channel end cannot report disconnection after its replacement connects', async () => {
  vi.useFakeTimers()
  const first = createFakeClient()
  const second = createFakeClient({ subscribeError: () => new Error('Offline') })
  const healthy = createFakeClient()
  const createClient = vi
    .fn(() => healthy.client)
    .mockImplementationOnce(() => first.client)
    .mockImplementationOnce(() => second.client)
  const adapter = createHubLike({
    runtime: createClockRuntime(),
    createClient,
    localDID: 'device',
    pacer: { acquire: async () => {} },
    backoffBaseMs: 20,
    backoffMaxMs: 200,
    backoffJitter: 0,
  })
  const events: Array<HubLikeEvent> = []
  adapter.events?.on('status', (event) => {
    events.push(event)
  })
  try {
    await adapter.subscribe({ subscriberDID: 'device', topicID: 'kept' })
    first.endChannel()
    await vi.advanceTimersByTimeAsync(20)
    second.endReadable()
    await vi.advanceTimersByTimeAsync(40)
    expect(createClient).toHaveBeenCalledTimes(3)
    expect(events.at(-1)).toEqual({ type: 'connected' })
    const before = [...events]
    second.endChannel()
    await vi.advanceTimersByTimeAsync(200)
    expect(events).toEqual(before)
    expect(createClient).toHaveBeenCalledTimes(3)
  } finally {
    second.endChannel()
    await adapter.dispose()
    vi.useRealTimers()
  }
})

test.each([false, true])(
  'dispose emits no status event when called inside the denial handler (%s)',
  async (insideHandler) => {
    vi.useFakeTimers()
    const first = createFakeClient()
    const handler = vi.fn(async (): Promise<boolean> => {
      await adapter.dispose()
      return true
    })
    const adapter = createHubLike({
      runtime: createClockRuntime(),
      createClient: () => first.client,
      localDID: 'device',
      onAccessDenied: handler,
    })
    const events: Array<HubLikeEvent> = []
    adapter.events?.on('status', (event) => {
      events.push(event)
    })
    try {
      const stream = adapter.receive({ subscriberDID: 'device' })
      await vi.advanceTimersByTimeAsync(0)
      if (insideHandler)
        first.refuseChannel(
          new RequestError(EnkakuErrors.params('ACCESS_DENIED', { message: 'Denied' })),
        )
      else await adapter.dispose()
      await vi.advanceTimersByTimeAsync(10000)
      expect(events).toEqual([{ type: 'connected' }])
      expect(handler).toHaveBeenCalledTimes(insideHandler ? 1 : 0)
      await expect(stream[Symbol.asyncIterator]().next()).resolves.toMatchObject({ done: true })
    } finally {
      await adapter.dispose()
      vi.useRealTimers()
    }
  },
)

test('retryNow reports false when its topic request finishes after replacement', async () => {
  vi.useFakeTimers()
  const response = defer<unknown>()
  const first = createFakeClient()
  let attempts = 0
  const second = createFakeClient({
    subscribeError: (topicID) => {
      if (topicID === 'answered') return
      return attempts++ === 0
        ? new RequestError(EnkakuErrors.params('HANDLER_LIMIT', { message: 'Busy' }))
        : response.promise
    },
  })
  const healthy = createFakeClient()
  const createClient = vi
    .fn(() => healthy.client)
    .mockImplementationOnce(() => first.client)
    .mockImplementationOnce(() => second.client)
  const adapter = createHubLike({
    runtime: createClockRuntime(),
    createClient,
    localDID: 'device',
    pacer: { acquire: async () => {} },
    backoffBaseMs: 20,
    backoffMaxMs: 200,
    backoffJitter: 0,
  })
  try {
    await adapter.subscribe({ subscriberDID: 'device', topicID: 'kept' })
    await adapter.subscribe({ subscriberDID: 'device', topicID: 'answered' })
    first.endChannel()
    await vi.advanceTimersByTimeAsync(20)
    const retry = req(adapter.retryNow)()
    await vi.advanceTimersByTimeAsync(0)
    expect(second.requests.filter((request) => request.param?.topicID === 'kept')).toHaveLength(2)
    second.endChannel()
    await vi.advanceTimersByTimeAsync(20)
    expect(createClient).toHaveBeenCalledTimes(3)
    response.resolve(undefined)
    await vi.advanceTimersByTimeAsync(0)
    await expect(retry).resolves.toBe(false)
    await vi.advanceTimersByTimeAsync(200)
    await expect(
      adapter.publish({ senderDID: 'device', topicID: 'kept', payload: new Uint8Array([1]) }),
    ).resolves.toHaveProperty('sequenceID')
    expect(createClient).toHaveBeenCalledTimes(3)
  } finally {
    response.resolve(undefined)
    await adapter.dispose()
    vi.useRealTimers()
  }
})

test('a denial late in a topic retry batch cannot terminate its replacement', async () => {
  vi.useFakeTimers()
  const first = createFakeClient()
  const counts = new Map<string, number>()
  const second = createFakeClient({
    subscribeError: (topicID) => {
      if (topicID === 'answered') return
      const count = (counts.get(topicID) ?? 0) + 1
      counts.set(topicID, count)
      return count > 1 && topicID === 'denied'
        ? new RequestError(EnkakuErrors.params('ACCESS_DENIED', { message: 'Stale denial' }))
        : new RequestError(EnkakuErrors.params('HANDLER_LIMIT', { message: 'Busy' }))
    },
  })
  const healthy = createFakeClient()
  const createClient = vi
    .fn(() => healthy.client)
    .mockImplementationOnce(() => first.client)
    .mockImplementationOnce(() => second.client)
  const handler = vi.fn(async () => false)
  const adapter = createHubLike({
    runtime: createClockRuntime(),
    createClient,
    localDID: 'device',
    onAccessDenied: handler,
    pacer: { acquire: async () => {} },
    backoffBaseMs: 20,
    backoffMaxMs: 200,
    backoffJitter: 0,
  })
  let armed = false
  adapter.events?.on('status', async (event) => {
    if (!armed || event.type !== 'subscriptionFailed' || event.topicID !== 'busy-0') return
    armed = false
    second.endChannel()
    for (let i = 0; i < 12; i++) await Promise.resolve()
    await req(adapter.retryNow)()
  })
  try {
    await adapter.subscribe({ subscriberDID: 'device', topicID: 'answered' })
    for (let i = 0; i < 50; i++)
      await adapter.subscribe({ subscriberDID: 'device', topicID: `busy-${i}` })
    await adapter.subscribe({ subscriberDID: 'device', topicID: 'denied' })
    first.endChannel()
    await vi.advanceTimersByTimeAsync(39)
    armed = true
    await vi.advanceTimersByTimeAsync(201)
    expect(createClient).toHaveBeenCalledTimes(3)
    expect(handler).toHaveBeenCalledTimes(0)
    await expect(
      adapter.publish({ senderDID: 'device', topicID: 'answered', payload: new Uint8Array([1]) }),
    ).resolves.toHaveProperty('sequenceID')
    await vi.advanceTimersByTimeAsync(1000)
    expect(createClient).toHaveBeenCalledTimes(3)
  } finally {
    await adapter.dispose()
    vi.useRealTimers()
  }
})

describe('first-open recovery gate', () => {
  test.each(['repair pending', 'terminal pending', 'repair backoff', 'ordinary backoff'])(
    'receive shares recovery during %s',
    async (when) => {
      vi.useFakeTimers()
      const decision = defer<boolean>()
      const denial = new RequestError(EnkakuErrors.params('ACCESS_DENIED', { message: 'Denied' }))
      const failure = when === 'ordinary backoff' ? new Error('Offline') : denial
      const healthy = createFakeClient()
      const createClient = vi
        .fn(() => healthy.client)
        .mockImplementationOnce(() => {
          throw failure
        })
      const adapter = createHubLike({
        runtime: createClockRuntime(),
        createClient,
        localDID: 'device',
        onAccessDenied: () => decision.promise,
        backoffBaseMs: 100,
        backoffMaxMs: 1000,
        backoffJitter: 0,
      })
      const events: Array<HubLikeEvent> = []
      req(adapter.events).on('status', (event) => {
        events.push(event)
      })
      try {
        adapter.receive({ subscriberDID: 'device' })
        await vi.advanceTimersByTimeAsync(0)
        if (when === 'repair backoff') {
          decision.resolve(true)
          await vi.advanceTimersByTimeAsync(0)
        }
        await vi.advanceTimersByTimeAsync(30)
        const stream = adapter.receive({ subscriberDID: 'device' })
        const next = stream[Symbol.asyncIterator]().next()
        await vi.advanceTimersByTimeAsync(0)
        expect(createClient).toHaveBeenCalledTimes(1)
        expect(events).toEqual(when === 'repair backoff' ? [{ type: 'disconnected' }] : [])
        if (when === 'terminal pending') {
          decision.resolve(false)
          await vi.advanceTimersByTimeAsync(1000)
          expect(createClient).toHaveBeenCalledTimes(1)
          expect(events).toEqual([{ type: 'disconnected', error: denial }])
          await expect(next).resolves.toEqual({ done: true, value: undefined })
        } else {
          decision.resolve(true)
          await vi.advanceTimersByTimeAsync(1000)
          expect(createClient).toHaveBeenCalledTimes(2)
          expect(events).toEqual([
            ...(when === 'ordinary backoff' ? [] : [{ type: 'disconnected' }]),
            { type: 'reconnecting' },
            { type: 'connected' },
          ])
          healthy.pushMessage({
            sequenceID: 'recovered',
            senderDID: 'sender',
            topicID: wireTopic('t'),
            payload: 'AQ',
          })
          await expect(next).resolves.toEqual({
            done: false,
            value: {
              sequenceID: 'recovered',
              senderDID: 'sender',
              topicID: wireTopic('t'),
              payload: new Uint8Array([1]),
            },
          })
          await vi.advanceTimersByTimeAsync(1000)
          expect(createClient).toHaveBeenCalledTimes(2)
        }
      } finally {
        decision.resolve(false)
        await adapter.dispose()
        vi.useRealTimers()
      }
    },
  )

  test.each([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])(
    'retryNow after first-open repair has one successor (%s microtasks)',
    async (ticks) => {
      vi.useFakeTimers()
      const decision = defer<boolean>()
      const healthy = createFakeClient()
      const createClient = vi
        .fn(() => healthy.client)
        .mockImplementationOnce(() => {
          throw new RequestError(EnkakuErrors.params('ACCESS_DENIED', { message: 'Denied' }))
        })
      const adapter = createHubLike({
        runtime: createClockRuntime(),
        createClient,
        localDID: 'device',
        onAccessDenied: () => decision.promise,
        backoffBaseMs: 100,
        backoffMaxMs: 1000,
        backoffJitter: 0,
      })
      const events: Array<string> = []
      req(adapter.events).on('status', (event) => {
        events.push(event.type)
      })
      try {
        adapter.receive({ subscriberDID: 'device' })
        await vi.advanceTimersByTimeAsync(0)
        decision.resolve(true)
        for (let i = 0; i < ticks; i++) await Promise.resolve()
        const retry = adapter.retryNow()
        await vi.advanceTimersByTimeAsync(1000)
        await expect(retry).resolves.toBe(true)
        expect(createClient).toHaveBeenCalledTimes(2)
        expect(events).toEqual(['disconnected', 'reconnecting', 'connected'])
        await vi.advanceTimersByTimeAsync(1000)
        expect(createClient).toHaveBeenCalledTimes(2)
      } finally {
        decision.resolve(false)
        await adapter.dispose()
        vi.useRealTimers()
      }
    },
  )
})

test('retryNow waiters settle with one denied attempt across repeated repairs', async () => {
  vi.useFakeTimers()
  const firstDecision = defer<boolean>()
  const secondDecision = defer<boolean>()
  const initial = createFakeClient()
  const denial = new RequestError(EnkakuErrors.params('ACCESS_DENIED', { message: 'Denied' }))
  const createClient = vi
    .fn((): Client<HubProtocol> => {
      throw denial
    })
    .mockImplementationOnce(() => initial.client)
  const handler = vi
    .fn(() => secondDecision.promise)
    .mockImplementationOnce(() => firstDecision.promise)
  const adapter = createHubLike({
    runtime: createClockRuntime(),
    createClient,
    localDID: 'device',
    onAccessDenied: handler,
    backoffBaseMs: 100,
    backoffMaxMs: 1000,
    backoffJitter: 0,
  })
  try {
    await adapter.subscribe({ subscriberDID: 'device', topicID: 'kept' })
    initial.endChannel()
    await vi.advanceTimersByTimeAsync(0)
    const before: Array<boolean> = []
    const during: Array<boolean> = []
    const beforeRetry = adapter.retryNow().then((value) => {
      before.push(value)
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(handler).toHaveBeenCalledTimes(1)
    const duringRetry = adapter.retryNow().then((value) => {
      during.push(value)
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(during).toEqual([])
    firstDecision.resolve(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(before).toEqual([false])
    expect(during).toEqual([])
    await vi.advanceTimersByTimeAsync(100)
    expect(createClient).toHaveBeenCalledTimes(3)
    expect(handler).toHaveBeenCalledTimes(2)
    secondDecision.resolve(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(during).toEqual([false])
    await Promise.all([beforeRetry, duringRetry])
  } finally {
    firstDecision.resolve(true)
    secondDecision.resolve(true)
    await adapter.dispose()
    vi.useRealTimers()
  }
})

test('queued ciphertext keeps its sealing node through an adapter reconnect', async () => {
  const replay = defer<void>()
  const fakes = [createFakeClient(), createFakeClient({ subscribeGate: replay.promise })]
  let connections = 0
  const adapter = createHubLike({
    runtime: createClockRuntime(),
    localDID: 'did:test:device',
    createClient: () => req(fakes[connections++]).client,
    backoffBaseMs: 1,
    backoffMaxMs: 1,
    backoffJitter: 0,
  })
  const subscription = adapter.receive({ subscriberDID: 'did:test:device' })
  const original = {
    topicID: wireTopic('member'),
    payload: new Uint8Array([7, 8]),
    node: wireTopic('parent'),
  }
  try {
    await adapter.subscribe({ subscriberDID: 'did:test:device', topicID: original.topicID })
    await adapter.publish({ senderDID: 'did:test:device', ...original })
    req(fakes[0]).endChannel()
    await vi.waitFor(() => expect(fakes[1]?.requests).toHaveLength(1))
    const queued = adapter.publish({ senderDID: 'did:test:device', ...original })
    replay.resolve()
    await queued
    const first = fakes[0]?.requests.find((r) => r.procedure === 'hub/v1/publish')?.param
    const retried = fakes[1]?.requests.find((r) => r.procedure === 'hub/v1/publish')?.param
    expect(retried).toEqual(first)
    expect(retried).toMatchObject({ node: original.node, payload: toB64(original.payload) })
  } finally {
    replay.resolve()
    subscription.return?.()
    await adapter.dispose()
  }
})

test('the latest retainer supplies proof after the first proof factory dies', async () => {
  const fake = createFakeClient()
  let firstAlive = true
  const topics = new TopicSubscriptions({
    pacer: createRequestPacer({ rate: 18, burst: 40, monotonicNow: () => 0 }),
    signal: new AbortController().signal,
    getClient: () => fake.client,
    getConnection: () => 1,
    isDisposed: () => false,
  })
  await topics.subscribe('shared', {
    requireBound: 'chain',
    proof: async () => {
      if (!firstAlive) throw new Error('first peer disposed')
      return 'first'
    },
  })
  firstAlive = false
  await topics.subscribe('shared', { requireBound: 'chain', proof: async () => 'second' })
  await topics.resubscribe('shared')
  expect(
    fake.requests.filter((r) => r.procedure === 'hub/v1/subscribe').map((r) => r.param),
  ).toEqual([
    { topicID: 'shared', requireBound: 'chain', retention: undefined, proof: 'first' },
    { topicID: 'shared', requireBound: 'chain', retention: undefined, proof: 'second' },
    { topicID: 'shared', requireBound: 'chain', retention: undefined, proof: 'second' },
  ])
  expect(topics.release('shared')).toBe(false)
  expect(topics.release('shared')).toBe(true)
})

test.each(['later', 'earlier', 'all', 'failed'] as const)(
  'owner retains choose a live proof after %s release',
  async (released) => {
    const fake = createFakeClient()
    const topics = new TopicSubscriptions({
      pacer: createRequestPacer({ rate: 18, burst: 40, monotonicNow: () => 0 }),
      signal: new AbortController().signal,
      getClient: () => fake.client,
      getConnection: () => 1,
      isDisposed: () => false,
    })
    const a = new AbortController()
    const b = new AbortController()
    await topics.subscribe('shared', { ownerSignal: a.signal, proof: async () => 'A' })
    if (released === 'earlier') a.abort()
    if (released === 'failed') {
      await expect(
        topics.subscribe('shared', {
          ownerSignal: b.signal,
          proof: async () => {
            throw new Error('B refused')
          },
        }),
      ).rejects.toThrow('B refused')
    } else {
      await topics.subscribe('shared', { ownerSignal: b.signal, proof: async () => 'B' })
    }
    if (released === 'later' || released === 'all') b.abort()
    if (released === 'all') a.abort()
    const before = fake.requests.length
    expect(fake.requests.filter((r) => r.procedure === 'hub/v1/unsubscribe')).toEqual([])
    expect(topics.has('shared')).toBe(released !== 'all')
    await topics.resubscribe('shared')
    const requests = fake.requests.slice(before)
    expect(requests.map((r) => r.param)).toEqual(
      released === 'all'
        ? []
        : [
            {
              topicID: 'shared',
              requireBound: undefined,
              retention: undefined,
              proof: released === 'earlier' ? 'B' : 'A',
            },
          ],
    )
  },
)

test.each(['transient', 'authentication'])(
  'unsignalled %s recovery preserves guarded options and release counts',
  async (kind) => {
    let refuse = true
    const fake = createFakeClient({
      subscribeError: () =>
        refuse
          ? kind === 'transient'
            ? new RequestError(EnkakuErrors.params('HANDLER_LIMIT', { message: 'busy' }))
            : new ServerAuthenticationError({
                reason: 'REPLY_INVALID_SIGNATURE',
                expected: 'server',
              })
          : undefined,
    })
    const topics = new TopicSubscriptions({
      pacer: createRequestPacer({ rate: 18, burst: 40, monotonicNow: () => 0 }),
      signal: new AbortController().signal,
      getClient: () => fake.client,
      getConnection: () => 1,
      isDisposed: () => false,
    })
    await expect(
      topics.subscribe('guarded', { requireBound: 'chain', proof: async () => 'proof' }),
    ).rejects.toBeInstanceOf(Error)
    refuse = false
    await topics.resubscribe('guarded')
    expect(fake.requests.at(-1)?.param).toMatchObject({ requireBound: 'chain', proof: 'proof' })
    await topics.subscribe('guarded', { requireBound: 'chain', proof: async () => 'live' })
    expect(topics.release('guarded')).toBe(true)
    expect(topics.has('guarded')).toBe(false)
  },
)

test.each(['A', 'B', 'aggregate'] as const)(
  'explicit %s release preserves the other owner through abort and reconnect',
  async (released) => {
    const fake = createFakeClient()
    const topics = new TopicSubscriptions({
      pacer: createRequestPacer({ rate: 18, burst: 40, monotonicNow: () => 0 }),
      signal: new AbortController().signal,
      getClient: () => fake.client,
      getConnection: () => 1,
      isDisposed: () => false,
    })
    const a = new AbortController()
    const b = new AbortController()
    await topics.subscribe('shared', { ownerSignal: a.signal, proof: async () => 'A' })
    await topics.subscribe('shared', { ownerSignal: b.signal, proof: async () => 'B' })
    expect(
      topics.release(
        'shared',
        released === 'aggregate' ? undefined : released === 'A' ? a.signal : b.signal,
      ),
    ).toBe(false)
    ;(released === 'A' ? a : b).abort()
    await topics.resubscribe('shared')
    expect(topics.has('shared')).toBe(true)
    expect(fake.requests.at(-1)?.param).toMatchObject({ proof: released === 'A' ? 'B' : 'A' })
    expect(fake.requests.filter((r) => r.procedure === 'hub/v1/unsubscribe')).toEqual([])
  },
)

test.each(['plain', 'buffered'] as const)(
  '%s view replays the surviving owner after overlapping and sequential subscriptions',
  async (kind) => {
    const fake = createFakeClient()
    const topics = new TopicSubscriptions({
      pacer: createRequestPacer({ rate: 18, burst: 40, monotonicNow: () => 0 }),
      signal: new AbortController().signal,
      getClient: () => fake.client,
      getConnection: () => 1,
      isDisposed: () => false,
    })
    const peerDID = randomIdentity().id
    const params = {
      peerDID,
      hub: {
        subscribe: async ({ topicID, ...options }: HubBaseSubscribeParams) => {
          await topics.subscribe(topicID, options)
        },
        publish: async () => ({ sequenceID: '1' }),
        receive: () => ({ async *[Symbol.asyncIterator]() {} }),
      },
    }
    const view =
      kind === 'plain'
        ? createPeerScopedHubView(params)
        : createBufferedPeerHubView({
            ...params,
            groupID: 'group',
            monotonicNow: () => 0,
            epochs: {
              inspectEpoch: () => undefined,
              currentEpoch: () => null,
              onEpochChanged: () => () => {},
            },
          })
    const request = { subscriberDID: peerDID, topicID: 'shared' }
    const a = new AbortController()
    const b = new AbortController()
    const c = new AbortController()
    await view.subscribe({ ...request, ownerSignal: a.signal, proof: async () => 'A' })
    await view.subscribe({ ...request, ownerSignal: b.signal, proof: async () => 'B' })
    b.abort()
    await topics.resubscribe('shared')
    expect(fake.requests.at(-1)?.param).toMatchObject({ proof: 'A' })
    a.abort()
    await view.subscribe({ ...request, ownerSignal: c.signal, proof: async () => 'C' })
    await topics.resubscribe('shared')
    expect(fake.requests.at(-1)?.param).toMatchObject({ proof: 'C' })
    expect(fake.requests.filter((r) => r.procedure === 'hub/v1/unsubscribe')).toEqual([])
    if ('dispose' in view) view.dispose()
  },
)

test('aggregate consumption cannot subtract a later unsignalled owner on abort', async () => {
  const fake = createFakeClient()
  const topics = new TopicSubscriptions({
    pacer: createRequestPacer({ rate: 18, burst: 40, monotonicNow: () => 0 }),
    signal: new AbortController().signal,
    getClient: () => fake.client,
    getConnection: () => 1,
    isDisposed: () => false,
  })
  const a = new AbortController()
  await topics.subscribe('shared', { ownerSignal: a.signal, proof: async () => 'A' })
  expect(topics.release('shared')).toBe(false)
  await topics.subscribe('shared', { proof: async () => 'U' })
  a.abort()
  expect(topics.topics()).toEqual(['shared'])
  await topics.resubscribe('shared')
  expect(fake.requests.at(-1)?.param).toMatchObject({ proof: 'U' })
  expect(fake.requests.filter((r) => r.procedure === 'hub/v1/unsubscribe')).toEqual([])
  expect(topics.release('shared')).toBe(true)
  expect(topics.has('shared')).toBe(false)
})

test.each(['reject', 'abort', 'release'] as const)(
  'legacy recovery survives temporary owner %s without gaining a held reference',
  async (ending) => {
    let refuse = true
    const fake = createFakeClient({
      subscribeError: () =>
        refuse
          ? new RequestError(EnkakuErrors.params('HANDLER_LIMIT', { message: 'busy' }))
          : undefined,
    })
    const topics = new TopicSubscriptions({
      pacer: createRequestPacer({ rate: 18, burst: 40, monotonicNow: () => 0 }),
      signal: new AbortController().signal,
      getClient: () => fake.client,
      getConnection: () => 1,
      isDisposed: () => false,
    })
    await expect(
      topics.subscribe('shared', { requireBound: 'chain', proof: async () => 'U' }),
    ).rejects.toBeInstanceOf(Error)
    refuse = false
    const a = new AbortController()
    const owner = topics.subscribe('shared', {
      ownerSignal: a.signal,
      proof: async () => {
        if (ending === 'reject') throw new Error('A refused')
        return 'A'
      },
    })
    if (ending === 'reject') await expect(owner).rejects.toThrow('A refused')
    else {
      await owner
      if (ending === 'release') expect(topics.release('shared', a.signal)).toBe(false)
      else a.abort()
    }
    expect(topics.topics()).toEqual(['shared'])
    await topics.resubscribe('shared')
    expect(fake.requests.at(-1)?.param).toMatchObject({ requireBound: 'chain', proof: 'U' })
    await topics.subscribe('shared', { proof: async () => 'live-U' })
    expect(fake.requests.at(-1)?.param).toMatchObject({ requireBound: 'chain', proof: 'live-U' })
    expect(topics.release('shared')).toBe(true)
    expect(topics.has('shared')).toBe(false)
    const before = fake.requests.length
    await topics.resubscribe('shared')
    expect(fake.requests).toHaveLength(before)
  },
)

test.each([true, false])('subscription accounting matrix with signalled=%s', async (signalled) => {
  for (const action of [
    'ok',
    'transient',
    'transport',
    'permanent',
    'releaseSignal',
    'releaseAggregate',
    'abort',
    'reconnect',
  ] as const) {
    let failure: Error | undefined
    const fake = createFakeClient({ subscribeError: () => failure })
    const owner = new AbortController()
    const topics = new TopicSubscriptions({
      pacer: createRequestPacer({ rate: 18, burst: 40, monotonicNow: () => 0 }),
      signal: new AbortController().signal,
      getClient: () => fake.client,
      getConnection: () => 1,
      isDisposed: () => false,
    })
    if (action === 'transient')
      failure = new RequestError(EnkakuErrors.params('HANDLER_LIMIT', { message: 'busy' }))
    if (action === 'transport') failure = new Error('socket closed')
    if (action === 'permanent')
      failure = new RequestError(HubErrors.params('RETENTION_EXCEEDED', { message: 'too long' }))
    const subscribing = topics.subscribe('matrix', {
      ownerSignal: signalled ? owner.signal : undefined,
      requireBound: 'chain',
      proof: async () => 'owner-proof',
    })
    if (action === 'transport') await expect(subscribing).resolves.toBe(false)
    else if (failure == null) await subscribing
    else await expect(subscribing).rejects.toBeInstanceOf(Error)
    failure = undefined
    if (action === 'releaseSignal') expect(topics.release('matrix', owner.signal)).toBe(signalled)
    if (action === 'releaseAggregate') expect(topics.release('matrix')).toBe(!signalled)
    if (action === 'abort') owner.abort()
    const eligible =
      action === 'permanent'
        ? false
        : action === 'transient'
          ? !signalled
          : action === 'releaseSignal' || action === 'abort'
            ? !signalled
            : action === 'releaseAggregate'
              ? signalled
              : true
    expect(topics.has('matrix'), action).toBe(eligible)
    expect(topics.topics(), action).toEqual(eligible ? ['matrix'] : [])
    const before = fake.requests.length
    await topics.resubscribe('matrix')
    if (eligible)
      expect(fake.requests.at(-1)?.param, action).toMatchObject({
        requireBound: 'chain',
        proof: 'owner-proof',
      })
    else expect(fake.requests, action).toHaveLength(before)
    expect(
      fake.requests.filter((r) => r.procedure === 'hub/v1/unsubscribe'),
      action,
    ).toEqual([])
    if (action === 'transport') {
      await topics.subscribe('matrix', {
        ownerSignal: signalled ? owner.signal : undefined,
        requireBound: 'chain',
        proof: async () => 'owner-proof',
      })
    }
    if (eligible && action === 'releaseAggregate') {
      owner.abort()
      expect(topics.has('matrix')).toBe(false)
    } else if (eligible) {
      expect(topics.release('matrix', signalled ? owner.signal : undefined), action).toBe(true)
      expect(topics.has('matrix')).toBe(false)
    }
  }
})

test('consumed owner registration can still be explicitly released', async () => {
  const fake = createFakeClient()
  const topics = new TopicSubscriptions({
    pacer: createRequestPacer({ rate: 18, burst: 40, monotonicNow: () => 0 }),
    signal: new AbortController().signal,
    getClient: () => fake.client,
    getConnection: () => 1,
    isDisposed: () => false,
  })
  const a = new AbortController()
  await topics.subscribe('shared', { ownerSignal: a.signal, proof: async () => 'A' })
  expect(topics.release('shared')).toBe(false)
  expect(topics.release('shared', a.signal)).toBe(true)
  expect(topics.has('shared')).toBe(false)
})

test.each(['beforeSuccess', 'afterSuccess'] as const)(
  'releasing an unsignalled deferred registration %s preserves the held owner count and proof',
  async (releaseAt) => {
    let refuse = false
    const fake = createFakeClient({
      subscribeError: () => (refuse ? new Error('socket closed') : undefined),
    })
    const topics = new TopicSubscriptions({
      pacer: createRequestPacer({ rate: 18, burst: 40, monotonicNow: () => 0 }),
      signal: new AbortController().signal,
      getClient: () => fake.client,
      getConnection: () => 1,
      isDisposed: () => false,
    })
    const a = new AbortController()
    await topics.subscribe('shared', {
      ownerSignal: a.signal,
      requireBound: 'chain',
      proof: async () => 'A',
    })
    refuse = true
    await expect(topics.subscribe('shared', { proof: async () => 'deferred-U' })).resolves.toBe(
      false,
    )
    refuse = false
    if (releaseAt === 'afterSuccess')
      await topics.subscribe('shared', { proof: async () => 'successful-U' })
    expect(topics.release('shared')).toBe(false)
    await topics.resubscribe('shared')
    expect(fake.requests.at(-1)?.param).toMatchObject({ requireBound: 'chain', proof: 'A' })
    await topics.subscribe('shared', { proof: async () => 'live-U' })
    a.abort()
    expect(topics.has('shared')).toBe(true)
    await topics.resubscribe('shared')
    expect(fake.requests.at(-1)?.param).toMatchObject({ requireBound: 'chain', proof: 'live-U' })
    expect(topics.release('shared')).toBe(true)
    expect(topics.has('shared')).toBe(false)
  },
)

test.each(['abort', 'release'] as const)(
  'a transport-deferred unsignalled registration survives the last owner %s',
  async (ending) => {
    let refuse = false
    const fake = createFakeClient({
      subscribeError: () => (refuse ? new Error('socket closed') : undefined),
    })
    const topics = new TopicSubscriptions({
      pacer: createRequestPacer({ rate: 18, burst: 40, monotonicNow: () => 0 }),
      signal: new AbortController().signal,
      getClient: () => fake.client,
      getConnection: () => 1,
      isDisposed: () => false,
    })
    const a = new AbortController()
    await topics.subscribe('shared', {
      ownerSignal: a.signal,
      requireBound: 'chain',
      proof: async () => 'A',
    })
    refuse = true
    await expect(topics.subscribe('shared', { proof: async () => 'deferred-U' })).resolves.toBe(
      false,
    )
    refuse = false
    if (ending === 'release') expect(topics.release('shared', a.signal)).toBe(false)
    else a.abort()
    expect(topics.topics()).toEqual(['shared'])
    await topics.resubscribe('shared')
    expect(fake.requests.at(-1)?.param).toMatchObject({
      requireBound: 'chain',
      proof: 'deferred-U',
    })
    expect(fake.requests.filter((r) => r.procedure === 'hub/v1/unsubscribe')).toEqual([])
    expect(topics.release('shared')).toBe(true)
    expect(topics.has('shared')).toBe(false)
  },
)

test.each(['first', 'reconnect', 'automatic retry', 'retryNow'] as const)(
  'topic denial during %s preserves the relay and forgets the refused topic',
  async (path) => {
    const identity = randomIdentity()
    const topicID = wireTopic('refused-topic')
    const healthy = wireTopic('healthy-topic')
    let connections = 0
    let attempts = 0
    let allow = false
    let failFetch = false
    let transient = false
    const relay = await startTestRelay({
      authorize: (request) => {
        if (request.action === 'topic/fetch' && request.topicID === topicID) return !failFetch
        if (request.action !== 'subscribe' || request.topicID !== topicID) return true
        attempts++
        if (allow || (path !== 'first' && connections === 1)) return true
        if (transient) throw new Error('temporary failure')
        return false
      },
    })
    const publisher = randomIdentity()
    const publishingAdapter = createHubLike({
      runtime: createClockRuntime(),
      localDID: publisher.id,
      createClient: () =>
        new Client<HubProtocol>({
          transport: new ClientTransport<HubProtocol>({ url: relay.url }),
          identity: publisher,
          serverID: relay.identity.id,
        }),
    })
    const clients: Array<Client<HubProtocol>> = []
    const events: Array<HubLikeEvent> = []
    const adapter = createHubLike({
      runtime: createClockRuntime(),
      localDID: identity.id,
      createClient: () => {
        connections++
        const client = new Client<HubProtocol>({
          transport: new ClientTransport<HubProtocol>({ url: relay.url }),
          identity,
          serverID: relay.identity.id,
        })
        clients.push(client)
        return client
      },
      backoffBaseMs: path === 'retryNow' ? 60_000 : 200,
      backoffMaxMs: path === 'retryNow' ? 60_000 : 200,
      backoffJitter: 0,
    })
    req(adapter.events).on('status', (event) => {
      events.push(event)
    })
    const stream = collectMessages(adapter.receive({ subscriberDID: identity.id }))
    const subscribe = () => adapter.subscribe({ subscriberDID: identity.id, topicID })
    const failed = () => events.filter((event) => event.type === 'subscriptionFailed')
    try {
      await adapter.subscribe({ subscriberDID: identity.id, topicID: healthy })
      if (path === 'first') {
        await expect(subscribe()).rejects.toMatchObject({
          name: 'RequestError',
          code: 'KM04',
          data: { reason: 'TOPIC_DENIED' },
        })
        expect(failed()).toHaveLength(0)
      } else {
        await subscribe()
        transient = path === 'automatic retry' || path === 'retryNow'
        await req(clients[0]).dispose()
        if (path === 'retryNow') {
          await vi.waitFor(() => expect(adapter.connected).toBe(false))
          await adapter.retryNow()
        }
        await vi.waitFor(() => expect(failed()).toHaveLength(1))
        transient = false
        if (path === 'retryNow') await adapter.retryNow()
        await vi.waitFor(() => {
          expect(failed()).toHaveLength(path === 'reconnect' ? 1 : 2)
          expect(failed().at(-1)).toMatchObject({
            topicID,
            error: expect.objectContaining({
              name: 'RequestError',
              code: 'KM04',
              data: { reason: 'TOPIC_DENIED' },
            }),
          })
        })
      }
      expect(adapter.connected).toBe(true)
      const stoppedAt = attempts
      if (path === 'first') {
        await req(clients[0]).dispose()
        await vi.waitFor(() => {
          expect(connections).toBe(2)
          expect(adapter.connected).toBe(true)
        })
      }
      await delay(450)
      await adapter.retryNow()
      expect(attempts).toBe(stoppedAt)
      await publishingAdapter.publish({
        senderDID: publisher.id,
        topicID: healthy,
        payload: new TextEncoder().encode('still receiving'),
      })
      await frameWithPayload({
        messages: stream.messages,
        text: 'still receiving',
        what: 'healthy delivery after refusal',
      })
      await expect(
        Promise.resolve(req(adapter.unsubscribe)({ subscriberDID: identity.id, topicID })),
      ).resolves.toBeUndefined()
      expect(attempts).toBe(stoppedAt)
      allow = true
      await subscribe()
      failFetch = true
      await expect(
        adapter.fetchTopic({ subscriberDID: identity.id, topicID }),
      ).rejects.toMatchObject({
        name: 'RequestError',
        code: 'KM04',
        data: { reason: 'TOPIC_DENIED' },
      })
      await publishingAdapter.publish({
        senderDID: publisher.id,
        topicID,
        payload: new TextEncoder().encode('resubscribed'),
      })
      await frameWithPayload({
        messages: stream.messages,
        text: 'resubscribed',
        what: 'delivery after fetch refusal',
      })
      expect(adapter.connected).toBe(true)
      expect(connections).toBe(2)
    } finally {
      stream.stop()
      await adapter.dispose()
      await publishingAdapter.dispose()
      await relay.close()
    }
  },
  15000,
)

test('a refused receive connection still ends the adapter', async () => {
  const identity = randomIdentity()
  const relay = await startTestRelay({ authorize: ({ action }) => action !== 'receive' })
  const adapter = createHubLike({
    runtime: createClockRuntime(),
    localDID: identity.id,
    createClient: () =>
      new Client<HubProtocol>({
        transport: new ClientTransport<HubProtocol>({ url: relay.url }),
        identity,
        serverID: relay.identity.id,
      }),
  })
  const events: Array<HubLikeEvent> = []
  req(adapter.events).on('status', (event) => {
    events.push(event)
  })
  try {
    await Promise.resolve(
      adapter.subscribe({
        subscriberDID: identity.id,
        topicID: wireTopic('denied-connection'),
      }),
    ).catch(() => {})
    await vi.waitFor(() => {
      expect(events).toContainEqual({
        type: 'disconnected',
        error: expect.objectContaining({
          code: 'KM04',
          data: { reason: 'AUTHORIZATION_DENIED' },
        }),
      })
    })
    expect(adapter.connected).toBe(false)
    await expect(adapter.retryNow()).rejects.toMatchObject({
      code: 'KM04',
      data: { reason: 'AUTHORIZATION_DENIED' },
    })
  } finally {
    await adapter.dispose()
    await relay.close()
  }
})

describe('unsubscribing after a topic refusal', () => {
  const topicDenied = (): RequestError =>
    new RequestError(
      HubErrors.params('TOPIC_DENIED', { message: 'Not authorized to subscribe to topic' }),
    )
  const createTopics = (fake: FakeClient): TopicSubscriptions => {
    return new TopicSubscriptions({
      pacer: createRequestPacer({ rate: 18, burst: 40, monotonicNow: () => 0 }),
      signal: new AbortController().signal,
      getClient: () => fake.client,
      getConnection: () => 1,
      isDisposed: () => false,
    })
  }

  test('a topic refused on first subscribe is released without a hub request', async () => {
    const fake = createFakeClient({ subscribeError: () => topicDenied() })
    const topics = createTopics(fake)
    await expect(topics.subscribe('refused')).rejects.toMatchObject({
      name: 'RequestError',
      code: 'KM04',
      data: { reason: 'TOPIC_DENIED' },
    })
    const sent = fake.requests.length
    expect(topics.release('refused')).toBe(false)
    await topics.remove('refused')
    expect(fake.requests.length).toBe(sent)
  })

  test('a topic accepted earlier and refused later still sends its unsubscribe', async () => {
    let refuse = false
    const fake = createFakeClient({ subscribeError: () => (refuse ? topicDenied() : undefined) })
    const topics = createTopics(fake)
    await topics.subscribe('refused')
    const generation = fake.requests.length
    refuse = true
    await expect(topics.resubscribe('refused')).rejects.toBeInstanceOf(RequestError)
    topics.forget('refused')
    expect(topics.release('refused')).toBe(true)
    await topics.remove('refused')
    const unsubscribes = fake.requests.filter((r) => r.procedure === 'hub/v1/unsubscribe')
    expect(unsubscribes).toHaveLength(1)
    expect(
      fake.requests.slice(generation).filter((r) => r.procedure === 'hub/v1/subscribe'),
    ).toHaveLength(1)
  })
})

test('closing a pending subscribe defers the retained topic until the next connection', async () => {
  const first = new DirectTransports<
    AnyServerMessageOf<HubProtocol>,
    AnyClientMessageOf<HubProtocol>
  >()
  const second = new DirectTransports<
    AnyServerMessageOf<HubProtocol>,
    AnyClientMessageOf<HubProtocol>
  >()
  let connections = 0
  const subscriberDID = 'did:test:device'
  const adapter = createHubLike({
    runtime: createClockRuntime(),
    localDID: subscriberDID,
    createClient: () =>
      new Client<HubProtocol>({ transport: ++connections === 1 ? first.client : second.client }),
    backoffBaseMs: 1,
    backoffMaxMs: 1,
    backoffJitter: 0,
  })
  const topicID = wireTopic('defer')
  const requests: Array<unknown> = []
  const serving = (async () => {
    for await (const { payload } of second.server) {
      if (payload.typ !== 'request') continue
      requests.push(payload)
      await second.server.write(
        createUnsignedToken({
          payload: { typ: 'result', rid: payload.rid, val: { subscribed: true, generation: '1' } },
        }),
      )
    }
  })()
  try {
    const pending = adapter.subscribe({ subscriberDID, topicID })
    expect((await first.server.read()).value?.payload.typ).toBe('channel')
    expect((await first.server.read()).value?.payload).toMatchObject({
      prc: 'hub/v1/subscribe',
      prm: { topicID },
    })
    await first.dispose()
    await expect(pending).resolves.toBeUndefined()
    expect(connections).toBe(2)
    expect(requests[0]).toMatchObject({ prc: 'hub/v1/subscribe', prm: { topicID } })
  } finally {
    await adapter.dispose()
    await Promise.all([first.dispose(), second.dispose()])
    await serving
  }
})

test.each([
  [403, 'HTTP_DENIED'],
  [503, 'HTTP_OUTCOME_UNKNOWN'],
  [429, 'HTTP_LIMITED'],
] as const)(
  'direct subscribe rejects HTTP %i with %s while receive stays open',
  async (status, reason) => {
    const subscriberDID = 'did:test:device'
    const attempts: Array<string> = []
    const fetch: Fetch = async (_, init) => {
      if (typeof init?.body === 'string') {
        const { payload } = decodeMessage<AnyClientMessageOf<HubProtocol>>(JSON.parse(init.body))
        if (payload.typ === 'channel')
          return new Response(new ReadableStream(), {
            headers: { 'enkaku-session-id': 'test', 'content-type': 'text/event-stream' },
          })
        if (payload.typ === 'request' && payload.prc === 'hub/v1/subscribe') {
          const { topicID } = payload.prm
          const retry = attempts.includes(topicID)
          attempts.push(topicID)
          if (!retry) return new Response(null, { status })
          return Response.json(
            encodeMessage(
              createUnsignedToken({
                payload: {
                  typ: 'result',
                  rid: payload.rid,
                  val: { subscribed: true, generation: '1' },
                },
              }),
            ),
          )
        }
      }
      return new Response(null, { status: 204 })
    }
    const connect = () =>
      new Client<HubProtocol>({
        transport: new ClientTransport<HubProtocol>({ url: 'https://example.test', fetch }),
      })
    const client = connect()
    let connections = 0
    const request = vi.spyOn(client, 'request')
    const adapter = createHubLike({
      runtime: createClockRuntime(),
      localDID: subscriberDID,
      createClient: () => (++connections === 1 ? client : connect()),
      backoffBaseMs: 1,
      backoffMaxMs: 1,
    })
    const owned = wireTopic('owned')
    const unowned = wireTopic('unowned')
    try {
      for (const topicID of [owned, unowned]) {
        const ownerSignal = topicID === owned ? new AbortController().signal : undefined
        const pending = adapter.subscribe({ subscriberDID, topicID, ownerSignal })
        const result = await Promise.race([
          Promise.resolve(pending).catch((error: unknown) => error),
          delay(1000),
        ])
        expect(result).toBeInstanceOf(RequestError)
        expect(result).toMatchObject({ data: { reason, status } })
        await expect(request.mock.results.at(-1)?.value).rejects.toBe(result)
        expect(adapter.connected).toBe(true)
      }
      await expect(adapter.retryNow()).resolves.toBe(true)
      expect(attempts).toEqual([owned, unowned, unowned])
      await adapter.retryNow()
      expect(attempts).toHaveLength(3)
      await client.dispose()
      await pollUntil({ predicate: () => connections === 2 && adapter.connected, timeoutMs: 1000 })
      expect(attempts).toEqual([owned, unowned, unowned, unowned])
    } finally {
      await adapter.dispose()
    }
  },
)

test('remote TOPIC_NOT_BOUND rejects and keeps an unowned topic armed', async () => {
  const transports = new DirectTransports<
    AnyServerMessageOf<HubProtocol>,
    AnyClientMessageOf<HubProtocol>
  >()
  const client = new Client<HubProtocol>({ transport: transports.client })
  const topics = new TopicSubscriptions({
    getClient: () => client,
    getConnection: () => 0,
    isDisposed: () => false,
    signal: new AbortController().signal,
    pacer: { acquire: async () => {} },
  })
  const topicID = wireTopic('remote-conflict')
  try {
    const pending = topics.subscribe(topicID)
    const request = (await transports.server.read()).value?.payload
    if (request?.typ !== 'request') throw new Error('Expected request')
    const { code, data } = HubErrors.params('TOPIC_NOT_BOUND')
    await transports.server.write(
      createUnsignedToken({
        payload: { typ: 'error', rid: request.rid, code, data, msg: 'not bound' },
      }),
    )
    await expect(pending).rejects.toBeInstanceOf(RequestError)
    await expect(pending).rejects.toMatchObject({ code, data })
    expect(topics.topics()).toEqual([topicID])
  } finally {
    await client.dispose()
    await transports.dispose()
  }
})

test('HTTP 403 on every retained subscribe schedules another reconnect without terminal denial', async () => {
  const first = new DirectTransports<
    AnyServerMessageOf<HubProtocol>,
    AnyClientMessageOf<HubProtocol>
  >()
  const onAccessDenied = vi.fn(async () => false)
  let connections = 0
  let refused = 0
  const fetch: Fetch = async (_, init) => {
    if (typeof init?.body === 'string') {
      const { payload } = decodeMessage<{ payload: { typ: string; prc?: string } }>(
        JSON.parse(init.body),
      )
      if (payload.typ === 'channel')
        return new Response(new ReadableStream(), {
          headers: { 'enkaku-session-id': 'test', 'content-type': 'text/event-stream' },
        })
      if (payload.prc === 'hub/v1/subscribe') {
        refused++
        return new Response(null, { status: 403 })
      }
    }
    return new Response(null, { status: 204 })
  }
  const adapter = createHubLike({
    runtime: createClockRuntime(),
    localDID: 'did:test:device',
    onAccessDenied,
    createClient: () =>
      new Client<HubProtocol>({
        transport:
          ++connections === 1
            ? first.client
            : new ClientTransport<HubProtocol>({ url: 'https://example.test', fetch }),
      }),
    backoffBaseMs: 40,
    backoffMaxMs: 40,
    backoffJitter: 0,
  })
  const queued = Promise.withResolvers<void>()
  const events: Array<HubLikeEvent> = []
  adapter.events?.on('status', (event) => {
    events.push(event)
    if (event.type === 'disconnected' && connections === 1) {
      queued.resolve(
        Promise.resolve(
          adapter.subscribe({ subscriberDID: 'did:test:device', topicID: wireTopic('proxy') }),
        ),
      )
    }
  })
  try {
    adapter.receive({ subscriberDID: 'did:test:device' })
    const channel = (await first.server.read()).value?.payload
    if (channel?.typ !== 'channel') throw new Error('Expected receive channel')
    await pollUntil({ predicate: () => adapter.connected, timeoutMs: 1000 })
    await first.server.write(
      createUnsignedToken({
        payload: {
          typ: 'error',
          rid: channel.rid,
          code: 'EK07',
          data: { reason: 'HANDLER_LIMIT' },
          msg: 'busy',
        },
      }),
    )
    await queued.promise
    await pollUntil({ predicate: () => refused >= 2, timeoutMs: 2000 })
    expect(connections).toBeGreaterThanOrEqual(3)
    expect(events.filter((e) => e.type === 'reconnecting').length).toBeGreaterThanOrEqual(2)
    await expect(adapter.retryNow()).resolves.toBe(false)
    expect(onAccessDenied).not.toHaveBeenCalled()
  } finally {
    await adapter.dispose()
    await first.dispose()
  }
})
