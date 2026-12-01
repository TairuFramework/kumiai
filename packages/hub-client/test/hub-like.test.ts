import { createHash } from 'node:crypto'
import { Client, RequestError } from '@enkaku/client'
import { ClientTransport } from '@enkaku/http-fetch'
import { ErrorCodes } from '@enkaku/protocol'
import { type OwnIdentity, randomIdentity } from '@kokuin/token'
import {
  HUB_ERROR_CODES,
  type HubProtocol,
  RateLimitedError,
  RetentionExceededError,
  type StoredMessage,
} from '@kumiai/hub-protocol'
import { DEFAULT_RATE_LIMITS } from '@kumiai/hub-server'
import type { MailboxHubEvent } from '@kumiai/hub-tunnel'
import { toB64 } from '@sozai/codec'
import { createRuntime as createClockRuntime } from '@sozai/runtime'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { type CreateHubLikeParams, createHubLike } from '../src/hub-like.js'
import { createRequestPacer, HUB_REQUEST_PACE, type RequestPacer } from '../src/request-pacer.js'
import { startTestRelay, type TestRelay } from './support/relay.js'

function req<T>(value: T | undefined): T {
  if (value == null) throw new Error('expected value to be defined')
  return value
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// The 0.8 relay pins `topicID` to `^[A-Za-z0-9_-]{43}$` (base64url of 32 bytes) at the
// wire, so tests that publish through a real hub mint a stable wire topic per seed.
function wireTopic(seed: string): string {
  return createHash('sha256').update(seed).digest('base64url')
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.byteLength !== b.byteLength) return false
  for (let i = 0; i < a.byteLength; i++) {
    if (a[i] !== b[i]) return false
  }
  return true
}

/**
 * Drain a `receive()` subscription's iterator into an array in the background.
 * The array is shared so tests can poll it; `stop` ends the drain.
 */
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

async function pollUntil(
  predicate: () => boolean,
  timeoutMs: number,
  what?: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await delay(10)
  }
  throw new Error(what == null ? 'pollUntil timed out' : `timed out waiting for ${what}`)
}

/**
 * The frame carrying `text`, waited for under a bound and identified by its payload
 * rather than its arrival index — a frame that never arrives must fail naming itself,
 * not shift what the next assertion reads.
 */
async function frameWithPayload(
  messages: Array<StoredMessage>,
  text: string,
  what: string,
): Promise<StoredMessage> {
  const decoder = new TextDecoder()
  const find = (): StoredMessage | undefined =>
    messages.find((message) => decoder.decode(message.payload) === text)
  await pollUntil(() => find() != null, 5000, what)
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
    hub = await startTestRelay({ identity: hubIdentity })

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
          bobStream.messages.some((message) => bytesEqual(message.payload, probePayload)),
        ).toBe(true)
      },
      { timeout: 5000 },
    )
    const probe = req(
      bobStream.messages.find((message) => bytesEqual(message.payload, probePayload)),
    )
    bobSub.ack?.(probe.sequenceID)
    await vi.waitFor(
      async () => {
        const pending = await req(hub).store.fetch({ recipientDID: bob.id })
        expect(pending.messages).toEqual([])
      },
      { timeout: 5000 },
    )

    // drop-on-empty: a publish to a topic with no subscribers reaches no one.
    await hubAlice.publish({
      senderDID: alice.id,
      topicID: emptyTopicID,
      payload: new TextEncoder().encode('into the void'),
    })

    const payload = new TextEncoder().encode('hello bob')
    const { sequenceID } = await hubAlice.publish({ senderDID: alice.id, topicID, payload })
    expect(typeof sequenceID).toBe('string')

    await pollUntil(
      () => bobStream.messages.some((message) => message.sequenceID === sequenceID),
      5000,
    )
    const received = req(bobStream.messages.find((message) => message.sequenceID === sequenceID))
    expect(received.topicID).toBe(topicID)
    expect(received.senderDID).toBe(alice.id)
    expect(bytesEqual(received.payload, payload)).toBe(true)

    // ack (ackFlushMax: 1 flushes immediately) so the hub marks it handled.
    // The ack lives on the subscription object, not the individual message.
    bobSub.ack?.(received.sequenceID)
    await delay(200)

    // The drop-on-empty publish must never have arrived.
    expect(bobStream.messages.filter((message) => message.sequenceID === sequenceID)).toHaveLength(
      1,
    )

    // A fresh receive channel for the same DID must NOT get the acked message
    // redelivered — proving the ack reached the relay. The subscription is
    // durable server-side (keyed by DID), so the new connection re-drains the
    // inbox without re-subscribing; an unacked message would replay here.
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
    hub = await startTestRelay({ identity: hubIdentity })
    const alice = await randomIdentity()
    const bob = await randomIdentity()

    // Alice's next publish fails at the network, as when the hub is briefly unreachable.
    let failPublish = false
    const aliceFetch: typeof fetch = async (input, init) => {
      if (failPublish && typeof init?.body === 'string') {
        const message = JSON.parse(init.body) as { payload?: { prc?: string } }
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
      await frameWithPayload(bobStream.messages, 'before', 'the frame published before the failure')
      expect(aliceClients).toHaveLength(1)

      failPublish = true
      await expect(
        hubAlice.publish({ senderDID: alice.id, topicID, payload: encoder.encode('lost') }),
      ).rejects.toThrow()
      expect(req(aliceClients[0]).signal.aborted).toBe(true)

      // The dead client is replaced without any call from the caller.
      await pollUntil(() => aliceClients.length >= 2, 5000, 'a fresh hub client')
      await hubAlice.publish({ senderDID: alice.id, topicID, payload: encoder.encode('after') })
      await frameWithPayload(bobStream.messages, 'after', 'the frame published after it')
      expect(req(aliceClients.at(-1)).signal.aborted).toBe(false)
    } finally {
      bobStream.stop()
      await hubAlice.dispose()
      await hubBob.dispose()
    }
  }, 20000)

  /**
   * `logPosition` is OPTIONAL in the receive message's schema, and an optional field is
   * what a serializer drops without anyone noticing. Every other suite proving the field
   * runs over a double that passes objects by reference, so none of them serializes —
   * and the wire is the production path.
   *
   * Both server push paths are covered, because either could drop the field alone: the
   * frame published while nobody held the receive lane is delivered by the drain that
   * runs when the channel opens, and only once THAT frame has landed — proving the
   * writer is now bound — does the next publish take the live path.
   *
   * The mailbox clause is load-bearing rather than decorative. This store mints one
   * global sequence, so a log frame's delivery `sequenceID` equals its log position and
   * a client that wrongly fell back to `sequenceID` would satisfy the log clauses; it
   * cannot satisfy this one, because a mailbox frame must carry no position at all.
   */
  test('a pushed log frame carries its log position across the wire, on the channel-open drain and the live push', async () => {
    const hubIdentity = await randomIdentity()
    hub = await startTestRelay({ identity: hubIdentity })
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

    // Subscribed over a client that opens NO receive channel: the publish below then has
    // no live writer to reach and waits in Bob's delivery queue. The subscription is
    // durable server-side, so his hub view inherits it without re-subscribing.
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

    const drained = await frameWithPayload(
      bobStream.messages,
      'queued',
      'the queued log frame to reach the client when its receive channel opened',
    )
    if (drained.logPosition == null) {
      throw new Error(
        'the queued log frame crossed the wire without a log position: it arrived, so the ' +
          "channel-open drain dropped the field rather than the frame — a consumer's durable " +
          'log cursor has nothing to move to',
      )
    }
    expect(drained.logPosition).toBe(queued.sequenceID)

    // The drained frame landing is what proves the receive writer is bound, so this
    // publish is delivered live rather than re-drained.
    const pushed = await hubAlice.publish({
      senderDID: alice.id,
      topicID,
      payload: encoder.encode('pushed'),
      retain: 'log',
    })
    const live = await frameWithPayload(
      bobStream.messages,
      'pushed',
      'the live-pushed log frame to reach the client',
    )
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
    const mailbox = await frameWithPayload(
      bobStream.messages,
      'mailbox',
      'the live-pushed mailbox frame to reach the client',
    )
    expect('logPosition' in mailbox).toBe(false)

    // Equal to the positions the same frames are SERVED at, not merely present: the
    // pushed value is only usable as a cursor if it names the place a fetch of that
    // topic would resume from.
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

// --- Fake client for deterministic ack-batching and reconnect tests ---

type FakeRequest = { procedure: string; param: unknown }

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
  /** End the channel as a refusal does: the call rejects with `error` and the readable closes. */
  refuseChannel: (error: unknown) => void
}

/**
 * `subscribeError` lets a test make the hub say no to a named topic. It returns the
 * error the hub replies WITH — a `RequestError` carrying a hub code for a refusal the
 * hub answered, anything else for a transport failure — since the classification
 * under test reads the rebuilt class, not the raw reply.
 */
type FakeClientOptions = {
  /** The error the hub answers the `n`th publish with (from 0), if any. */
  publishError?: (n: number) => unknown
  subscribeError?: (topicID: string) => unknown
  /**
   * Holds every `hub/v1/subscribe` until it settles, so a test can end the channel
   * while the open is still issuing them. Disposing the client rejects what is held
   * — with `undefined`, which is what an aborted request carries wherever
   * `AbortSignal.reason` is unimplemented (React Native's polyfill).
   */
  subscribeGate?: Promise<void>
  /**
   * Rejects the subscribes a dispose interrupts this long after the dispose, as an
   * aborted HTTP request does when its abort surfaces on a later turn. Immediate
   * when unset.
   */
  heldRejectDelayMs?: number
  /** A client whose dispose leaves held subscribes pending forever. */
  heldSubscribesSurviveDispose?: boolean
  /** Runs before every channel send; throwing rejects the send, as a real aborted client does. */
  beforeSend?: () => void | Promise<void>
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

  // The channel call settles when the channel ends: resolved on a clean end,
  // rejected on a refusal.
  let settleCall: (error?: unknown) => void = () => {}
  const call = new Promise<void>((resolve, reject) => {
    settleCall = (error) => (error === undefined ? resolve() : reject(error))
  })
  call.catch(() => {})
  const closeReadable = (): void => {
    try {
      controller.close()
    } catch {
      // already closed
    }
  }

  const channel = {
    readable,
    send: async (value: { ack: Array<string> }) => {
      await options.beforeSend?.()
      sends.push(value)
    },
    close: () => {
      closeReadable()
      settleCall()
    },
    catch: (onRejected: (error: unknown) => unknown) => call.catch(onRejected),
  }

  const client = {
    createChannel: () => channel,
    request: async (procedure: string, config?: { param?: unknown }) => {
      requests.push({ procedure, param: config?.param })
      if (procedure === 'hub/v1/publish') {
        const error = options.publishError?.(publishes++)
        if (error != null) throw error
        return { sequenceID: `seq-${seq++}` }
      }
      if (procedure === 'hub/v1/subscribe') {
        const param = config?.param as { topicID: string } | undefined
        const error = param == null ? undefined : options.subscribeError?.(param.topicID)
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
      if (procedure === 'hub/v1/unsubscribe') return { unsubscribed: true }
      return {}
    },
    disposed,
    dispose: async () => {
      // The real client aborts its in-flight controllers on dispose; a held
      // subscribe must therefore reject rather than hang past its client.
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

/**
 * What an HTTP client pointed at a hub that is not there actually looks like:
 * construction and `createChannel` do no I/O and succeed, and the failure surfaces
 * only when a write is attempted — which ends the channel and rejects every request.
 */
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
    } catch {
      // already closed
    }
  }

  const client = {
    createChannel: () => {
      // The channel's opening write fails a turn later, as a failed fetch does.
      setTimeout(endChannel, 1)
      return {
        readable,
        send: async () => {
          throw new Error('Transport write failed')
        },
        close: endChannel,
        catch: () => Promise.resolve(),
      }
    },
    request: async () => {
      throw new Error('Transport write failed')
    },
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
        topicID: 't',
        payload: toB64(new Uint8Array([1])),
      })
    }
    // Drain so the messages are delivered, then ack each.
    for (let i = 0; i < ids.length; i++) {
      const result = await iterator.next()
      expect(result.done).toBe(false)
      sub.ack?.(result.value.sequenceID)
    }

    // Within the flush window nothing has been sent yet.
    expect(fake.sends).toHaveLength(0)

    await delay(120)
    expect(fake.sends).toHaveLength(1)
    expect(req(fake.sends[0]).ack.sort()).toEqual(ids)

    await adapter.dispose()
  })

  test('dispose sends the pending acks before it aborts the client', async () => {
    // The real client rejects every send once the signal it was created with is
    // aborted. Acks still pending at dispose that never reach the hub are
    // redelivered to the next engine, which can no longer open them: MLS spent
    // each frame's generation on the first open.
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
      topicID: 't',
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
      // Let the rejection reach the adapter's carry-over set before disposal.
      await delay(0)
      expect(fake.sends).toEqual([])

      await adapter.dispose()

      expect(fake.sends.flatMap((send) => send.ack)).toEqual(['s1', 's2'])
    } finally {
      await adapter.dispose()
    }
  })

  test('acks pending when the channel ends are sent on the replacement connection at once', async () => {
    // An ack lost with the channel makes the hub redeliver a frame this device already opened,
    // which MLS cannot open twice.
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
        topicID: 't',
        payload: toB64(new Uint8Array([1])),
      })
      const result = await iterator.next()
      sub.ack?.(result.value.sequenceID)
    }
    expect(req(fakes[0]).sends).toHaveLength(0)

    req(fakes[0]).endChannel()
    await pollUntil(() => events.filter((e) => e.type === 'connected').length >= 2, 2000)
    await pollUntil(() => (fakes[1]?.sends.length ?? 0) > 0, 1000)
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
    // Prime the connection so #ackBatch exists.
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
  // One device drain is shared: the group peer's mux and every tunnel session
  // subscribe the same inbox independently, and the hub cannot tell them apart.
  // Both halves are asserted because either alone is satisfied by the wrong rule
  // — never telling the hub leaks the subscription for the peer's whole life,
  // and telling it on the first release deafens every remaining holder.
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
    await pollUntil(() => fakes.length >= 1, 2000)

    await adapter.unsubscribe?.({ subscriberDID: 'did:test:device', topicID: 'topic-shared' })
    expect(req(fakes[0]).requests.filter((r) => r.procedure === 'hub/v1/unsubscribe')).toEqual([])

    // Still HELD, not merely un-dropped: the reconnect re-issues it, which is
    // what a suppressed wire call alone would not prove.
    req(fakes[0]).endChannel()
    await pollUntil(() => fakes.length >= 2, 2000)
    await pollUntil(
      () => req(fakes[1]).requests.some((r) => r.procedure === 'hub/v1/subscribe'),
      2000,
      'the reconnect to re-issue the still-held topic',
    )

    await adapter.unsubscribe?.({ subscriberDID: 'did:test:device', topicID: 'topic-shared' })
    expect(
      req(fakes[1])
        .requests.filter((r) => r.procedure === 'hub/v1/unsubscribe')
        .map((r) => r.param),
    ).toEqual([{ topicID: 'topic-shared', expectedGeneration: '1' }])

    await adapter.dispose()
  }, 10000)

  // A caller told its subscribe failed holds nothing, so it never unsubscribes.
  // Counting it anyway leaves a topic one holder behind for the rest of the
  // process — and the retry that heals the failure is what puts it there.
  test('a transiently failed subscribe leaves no holder behind when it is retried', async () => {
    let refuse = true
    const fake = createFakeClient({
      // A refusal the hub ANSWERED, since that is the only kind a caller is told
      // about: a subscribe that never reached the hub is registered for the next
      // connection and reported as accepted, so no caller retries it.
      subscribeError: () =>
        refuse
          ? new RequestError({ code: ErrorCodes.HANDLER_LIMIT, message: 'hub is busy' })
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

    // One holder, so one unsubscribe reaches the hub.
    await adapter.unsubscribe?.({ subscriberDID: 'did:test:device', topicID: 'topic-retried' })
    expect(
      fake.requests.filter((r) => r.procedure === 'hub/v1/unsubscribe').map((r) => r.param),
    ).toEqual([{ topicID: 'topic-retried', expectedGeneration: '1' }])

    await adapter.dispose()
  }, 10000)

  // A dialer's session ends while the next one on the same inbox topic is still subscribing.
  // The hub applies requests in order, so an unsubscribe sent after that subscribe deafens the
  // new session: it never hears its peer's answers and reports a reachable peer unreachable.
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
    // The next holder's subscribe is on the wire, unanswered.
    let answer = () => {}
    options.subscribeGate = new Promise<void>((resolve) => {
      answer = resolve
    })
    const next = adapter.subscribe({ subscriberDID: 'did:test:device', topicID: 'topic-handover' })
    await pollUntil(
      () => fake.requests.filter((r) => r.procedure === 'hub/v1/subscribe').length === 2,
      2000,
      'the second subscribe to reach the hub',
    )
    await adapter.unsubscribe?.({ subscriberDID: 'did:test:device', topicID: 'topic-handover' })
    answer()
    await next
    expect(unsubscribes()).toEqual([])

    // The next holder is the last one, so its release tells the hub.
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

    // Establish the connection and register two topics.
    collectMessages(adapter.receive({ subscriberDID: 'did:test:device' }))
    await adapter.subscribe({ subscriberDID: 'did:test:device', topicID: 'topic-a' })
    await adapter.subscribe({ subscriberDID: 'did:test:device', topicID: 'topic-b' })

    await pollUntil(() => events.some((e) => e.type === 'connected'), 2000)
    expect(fakes).toHaveLength(1)

    // Force the live channel to end → drives the reconnect path.
    req(fakes[0]).endChannel()

    await pollUntil(() => fakes.length >= 2, 2000)
    await pollUntil(() => events.filter((e) => e.type === 'connected').length >= 2, 2000)

    const types = events.map((e) => e.type)
    const disconnectedIdx = types.indexOf('disconnected')
    const reconnectingIdx = types.indexOf('reconnecting')
    const secondConnectedIdx = types.lastIndexOf('connected')
    expect(disconnectedIdx).toBeGreaterThanOrEqual(0)
    expect(reconnectingIdx).toBeGreaterThan(disconnectedIdx)
    expect(secondConnectedIdx).toBeGreaterThan(reconnectingIdx)

    // The fresh client must have re-issued hub/subscribe for both topics.
    const resubscribed = req(fakes[1])
      .requests.filter((r) => r.procedure === 'hub/v1/subscribe')
      .map((r) => (r.param as { topicID: string }).topicID)
      .sort()
    expect(resubscribed).toEqual(['topic-a', 'topic-b'])

    await adapter.dispose()
  }, 10000)

  // Registration follows acceptance. The two halves are asserted together because
  // either one alone is satisfied by the wrong rule: registering nothing that failed
  // strands a topic whose socket merely dropped, and registering everything re-issues
  // a settled refusal forever.
  test('a permanently refused subscribe is not re-issued on reconnect, a transiently failed one is', async () => {
    const fakes: Array<FakeClient> = []
    const createClient = () => {
      const fake = createFakeClient({
        subscribeError: (topicID) => {
          if (topicID === 'topic-refused') {
            // The hub's own answer, as it crosses the wire: a code the adapter rebuilds
            // the named error from. Thrown as `RetentionExceededError` directly, the
            // classification would pass without the rebuild ever being exercised.
            return new RequestError({
              code: HUB_ERROR_CODES.retentionExceeded,
              message: 'retention 999999 exceeds the maximum 3600',
            })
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
    ).rejects.toThrow(RetentionExceededError)
    const subscribing = adapter.subscribe({
      subscriberDID: 'did:test:device',
      topicID: 'topic-dropped',
    })
    await pollUntil(
      () =>
        req(fakes[0]).requests.some(
          (r) =>
            r.procedure === 'hub/v1/subscribe' &&
            (r.param as { topicID: string }).topicID === 'topic-dropped',
        ),
      2000,
    )
    await pollUntil(() => fakes.length >= 1, 2000)

    req(fakes[0]).endChannel()
    await pollUntil(() => fakes.length >= 2, 2000)
    // Both re-subscribes are fired as one batch, so waiting for the pair is what
    // makes an absent third one an absence rather than a race.
    await pollUntil(
      () =>
        req(fakes[1]).requests.filter((request) => request.procedure === 'hub/v1/subscribe')
          .length >= 2,
      2000,
      'the reconnect to re-issue both registered subscribes',
    )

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
    await pollUntil(() => fakes.length >= 1, 2000)

    req(fakes[0]).pushMessage({
      sequenceID: 'm1',
      senderDID: 'did:test:peer',
      topicID: 'topic-a',
      payload: toB64(new TextEncoder().encode('before')),
    })
    await pollUntil(() => stream.messages.length >= 1, 2000)

    req(fakes[0]).endChannel()
    await pollUntil(() => fakes.length >= 2, 2000)

    req(fakes[1]).pushMessage({
      sequenceID: 'm2',
      senderDID: 'did:test:peer',
      topicID: 'topic-a',
      payload: toB64(new TextEncoder().encode('after')),
    })
    await pollUntil(() => stream.messages.length >= 2, 2000)

    expect(stream.messages.map((m) => m.sequenceID)).toEqual(['m1', 'm2'])
    expect(new TextDecoder().decode(req(stream.messages[1]).payload)).toBe('after')

    stream.stop()
    await adapter.dispose()
  }, 10000)

  // A re-subscribe that fails is not re-issued until the NEXT drop, and a
  // connection can stay up for hours — so the device reports itself connected,
  // publishes fine, and receives nothing on those topics the whole time. The
  // connection is deliberately never dropped here: recovery has to come from the
  // live one, since cycling it would hold the reconnect gate every publish waits on.
  test('re-subscribes that fail on a fresh connection are retried on that connection', async () => {
    const fakes: Array<FakeClient> = []
    const refusedOnce = new Set<string>()
    const createClient = () => {
      const index = fakes.length
      const fake = createFakeClient({
        // Deaf on the reconnect's first attempt at one topic only. The other has
        // to land: a connection whose subscribes ALL go unanswered is a connection
        // the hub is not on the other end of, and cycling that one is right —
        // this lane is for the connection that works apart from one topic.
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
    await pollUntil(() => events.some((e) => e.type === 'connected'), 2000)

    req(fakes[0]).endChannel()
    await pollUntil(() => fakes.length >= 2, 2000, 'the reconnect to build a client')

    // The refused topic reaches the hub on the connection that refused it: three
    // subscribes, the refused one, the one that landed, and the retry.
    await pollUntil(
      () =>
        req(fakes[1]).requests.filter((request) => request.procedure === 'hub/v1/subscribe')
          .length >= 3,
      2000,
      'the refused topic to be re-issued on the same connection',
    )
    expect(refusedOnce).toEqual(new Set(['topic-a']))
    // No further connection was built: the recovery did not cycle the transport.
    expect(fakes).toHaveLength(2)

    await adapter.dispose()
  }, 10000)

  // A subscribe interrupted by its connection's dispose is reported as accepted
  // and left for the next connection to issue. The interruption can surface after
  // that connection has read its topics, which leaves the topic registered but
  // subscribed nowhere, and a later fetch of it refused as not subscribed.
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
    // The topics each connection had been asked for when it reported open.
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
    await pollUntil(() => events.some((e) => e.type === 'connected'), 2000)
    const subscribed = adapter.subscribe({
      subscriberDID: 'did:test:device',
      topicID: 'topic-late',
    })
    await pollUntil(
      () => req(fakes[0]).requests.some((r) => r.procedure === 'hub/v1/subscribe'),
      2000,
      'the subscribe to reach the first connection',
    )

    req(fakes[0]).endChannel()
    await pollUntil(
      () => events.filter((e) => e.type === 'connected').length >= 2,
      2000,
      'the replacement connection to open',
    )
    await expect(subscribed).resolves.toBeUndefined()
    // Carried before the connection reported itself open: whatever waits on the
    // reconnect, a fetch of this topic among it, runs after this point.
    expect(subscribedAtOpen[1]).toEqual(['topic-late'])
    expect(fakes).toHaveLength(2)

    await adapter.dispose()
  }, 10000)

  // A subscribe made while a reconnect is in flight is registered and left to the
  // connection being built. One made after that connection read its topics would
  // otherwise be registered too late for it.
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
    // The topics each connection had been asked for when it reported open.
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
    await pollUntil(() => events.some((e) => e.type === 'connected'), 2000)

    req(fakes[0]).endChannel()
    await pollUntil(
      () => (fakes[1]?.requests ?? []).some((r) => r.procedure === 'hub/v1/subscribe'),
      2000,
      'the replacement connection to re-issue its registered topics',
    )
    await adapter.subscribe({ subscriberDID: 'did:test:device', topicID: 'topic-late' })

    releaseSubscribes()
    await pollUntil(
      () => events.filter((e) => e.type === 'connected').length >= 2,
      2000,
      'the replacement connection to open',
    )
    expect(subscribedAtOpen[1]).toEqual(['topic-a', 'topic-late'])
    expect(fakes).toHaveLength(2)

    await adapter.dispose()
  }, 10000)

  // A refused channel leaves its client dead while the access-denied handler
  // re-reads who the hub is. Anything sent on that client in the meantime signs
  // the refused audience and is refused in turn, and a refused commit is not
  // retried.
  test('nothing uses a refused connection while its refusal is being handled', async () => {
    const fakes: Array<FakeClient> = []
    const dialledWith: Array<string> = []
    let audience = 'did:test:stale-hub'
    let refreshStarted = false
    let finishRefresh: () => void = () => {}
    const refreshed = new Promise<void>((resolve) => {
      finishRefresh = resolve
    })
    const createClient = () => {
      dialledWith.push(audience)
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
      onAccessDenied: async () => {
        refreshStarted = true
        await refreshed
        audience = 'did:test:current-hub'
      },
    })
    adapter.events?.on('status', (event) => {
      events.push(event)
    })

    collectMessages(adapter.receive({ subscriberDID: 'did:test:device' }))
    await pollUntil(() => events.some((e) => e.type === 'connected'), 2000)

    req(fakes[0]).refuseChannel(
      new RequestError({ code: ErrorCodes.ACCESS_DENIED, message: 'Invalid audience' }),
    )
    await pollUntil(() => refreshStarted, 2000, 'the refusal to reach its handler')

    const published = adapter.publish({
      senderDID: 'did:test:device',
      topicID: 'topic-commit',
      payload: new Uint8Array([1]),
    })
    await adapter.subscribe({ subscriberDID: 'did:test:device', topicID: 'topic-late' })
    await delay(30)
    expect(req(fakes[0]).requests.map((r) => r.procedure)).toEqual([])
    expect(fakes).toHaveLength(1)

    finishRefresh()
    await expect(published).resolves.toBeDefined()
    // The next dial waited for the handler and signs the audience it adopted.
    expect(dialledWith).toEqual(['did:test:stale-hub', 'did:test:current-hub'])
    expect(
      req(fakes[1])
        .requests.map((r) => [r.procedure, (r.param as { topicID: string }).topicID])
        .sort(),
    ).toEqual([
      ['hub/v1/publish', 'topic-commit'],
      ['hub/v1/subscribe', 'topic-late'],
    ])

    await adapter.dispose()
  }, 10000)

  // A hub that refuses every subscribe answered, but did not take the device
  // back: resetting the backoff on that answer redials it at the base delay for
  // as long as the refusal lasts, each redial re-issuing every held topic.
  test('a hub refusing every subscribe sees its redials spaced out', async () => {
    const fakes: Array<FakeClient> = []
    const dialledAt: Array<number> = []
    const createClient = () => {
      dialledAt.push(Date.now())
      const fake = createFakeClient({
        subscribeError: () =>
          new RequestError({ code: ErrorCodes.ACCESS_DENIED, message: 'Invalid audience' }),
      })
      fakes.push(fake)
      return fake.client
    }
    const adapter = createHubLike({
      runtime: createClockRuntime(),
      createClient,
      localDID: 'did:test:device',
      backoffBaseMs: 20,
      backoffMaxMs: 10_000,
      backoffJitter: 0,
    })

    collectMessages(adapter.receive({ subscriberDID: 'did:test:device' }))
    await Promise.resolve(
      adapter.subscribe({ subscriberDID: 'did:test:device', topicID: 'topic-a' }),
    ).catch(() => {})
    for (let refused = 0; refused < 5; refused++) {
      await pollUntil(() => fakes.length > refused, 3000, 'the next dial')
      const fake = req(fakes[refused])
      await pollUntil(
        () => fake.requests.some((r) => r.procedure === 'hub/v1/subscribe'),
        3000,
        'the dial to re-issue the held topic',
      )
      fake.refuseChannel(
        new RequestError({ code: ErrorCodes.ACCESS_DENIED, message: 'Invalid audience' }),
      )
    }
    await pollUntil(() => fakes.length >= 6, 5000, 'the sixth dial')

    const gaps = dialledAt.slice(1).map((at, i) => at - req(dialledAt[i]))
    // Doubling from the base: the last of five gaps is many times the first.
    expect(req(gaps[4])).toBeGreaterThanOrEqual(req(gaps[1]) * 4)

    await adapter.dispose()
  }, 15000)

  // The open waits for subscribes its dispose interrupted, but only as long as a
  // client takes to abort them: one that never does must not hold every later
  // connection back.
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
    await pollUntil(() => events.some((e) => e.type === 'connected'), 2000)
    void adapter.subscribe({ subscriberDID: 'did:test:device', topicID: 'topic-stuck' })
    await pollUntil(
      () => req(fakes[0]).requests.some((r) => r.procedure === 'hub/v1/subscribe'),
      2000,
      'the subscribe to reach the first connection',
    )

    req(fakes[0]).endChannel()
    await pollUntil(
      () => events.filter((e) => e.type === 'connected').length >= 2,
      4000,
      'the replacement connection to open',
    )
    expect(fakes).toHaveLength(2)

    await adapter.dispose()
  }, 10000)

  // The connection being built has its own drain, and that drain ending is a
  // reconnect request like any other. Answered by a SECOND loop it disposes the
  // client the first is still subscribing on — which aborts those subscribes and
  // hands the next loop the same shape, so the churn feeds itself.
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
    await pollUntil(() => events.some((e) => e.type === 'connected'), 2000)

    req(fakes[0]).endChannel()
    await pollUntil(() => fakes.length >= 2, 2000, 'the reconnect to build a client')
    // Its re-subscribes are still in flight when its channel dies.
    req(fakes[1]).endChannel()
    await delay(60)
    expect(fakes).toHaveLength(2)

    releaseSubscribes()
    // The dead connection is still retried — the request was recorded, not dropped.
    await pollUntil(() => fakes.length >= 3, 2000, 'the dead connection to be retried')
    await pollUntil(() => events.filter((e) => e.type === 'connected').length >= 2, 2000)

    await adapter.dispose()
  }, 10000)
})

describe('createHubLike — fan-out to multiple subscribers', () => {
  // One device runs one GroupPeer per group plus sync transports, all sharing a
  // single hub/receive drain keyed by the device DID. receive() must therefore
  // support N concurrent subscribers, each with its own iterator, all fed by the
  // one drain; topic demux happens above this layer (in each mux).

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
    // Let the drain attach to the channel.
    await delay(20)

    fake.pushMessage({
      sequenceID: 's1',
      senderDID: 'did:test:peer',
      topicID: 't',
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
      topicID: 't',
      payload: toB64(new Uint8Array([1])),
    })

    const a = await itA.next()
    const b = await itB.next()
    // Both subscribers ack the same sequenceID; the dedupe must collapse them.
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

    // Tear down only subscription A.
    subA.return?.()

    fake.pushMessage({
      sequenceID: 's2',
      senderDID: 'did:test:peer',
      topicID: 't',
      payload: toB64(new Uint8Array([2])),
    })

    const b = await itB.next()
    expect(b.done).toBe(false)
    expect(b.value.sequenceID).toBe('s2')

    // B can still ack through the shared, still-live AckBatch.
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
      topicID: 't',
      payload: toB64(new TextEncoder().encode('first')),
    })
    const a1 = await itA.next()
    expect(a1.value.sequenceID).toBe('m1')

    // Register a second subscriber AFTER the drain has already yielded.
    const subB = adapter.receive({ subscriberDID: 'did:test:device' })
    const itB = subB[Symbol.asyncIterator]()

    fake.pushMessage({
      sequenceID: 'm2',
      senderDID: 'did:test:peer',
      topicID: 't',
      payload: toB64(new TextEncoder().encode('second')),
    })

    const b = await itB.next()
    expect(b.done).toBe(false)
    expect(b.value.sequenceID).toBe('m2')

    // The pre-existing subscriber loses nothing when a new sink registers.
    const a2 = await itA.next()
    expect(a2.value.sequenceID).toBe('m2')

    await adapter.dispose()
  })
})

describe('createHubLike — first connect', () => {
  // A passive co-member booted during a hub outage never publishes, so nothing
  // re-attempts the open on its behalf: the reconnect loop only ever started
  // from the receive loop's tail, which requires a channel to have existed.
  // That device had no drain and nothing retrying, and the bug hid behind any
  // device that also wrote — a later publish or subscribe happened to re-attempt
  // the open.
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

    // The ONLY call. `receive` swallows the open's rejection with a warn, so
    // without a re-arm this device sits silent forever.
    const sub = adapter.receive({ subscriberDID: 'did:test:device' })
    const iterator = sub[Symbol.asyncIterator]()

    const deadline = Date.now() + 3000
    while (fake == null && Date.now() < deadline) {
      await delay(10)
    }
    expect(attempts).toBeGreaterThan(1)

    // Not just a client: a live drain. A retry that reconnected without standing
    // the receive loop back up would leave the device just as deaf.
    fake?.pushMessage({
      sequenceID: 'after-retry',
      senderDID: 'did:test:peer',
      topicID: 't',
      payload: toB64(new TextEncoder().encode('hello')),
    })
    const received = await iterator.next()
    expect(received.done).toBe(false)
    expect(received.value.sequenceID).toBe('after-retry')

    await adapter.dispose()
  })

  // The reconnect loop paces dialling a hub that is not answering. An operation
  // that dials on its OWN account while that loop is running is not paced by
  // anything: the device redials once per publish, for as long as the app keeps
  // publishing, and each attempt logs. The backoff exists precisely so an
  // unreachable hub costs a bounded amount of noise.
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

    // Issued one after another rather than in a burst: concurrent callers
    // coalesce on a single in-flight open, so a burst hides this. The app's
    // publishes arrive spread out — a presence refresh, a broadcast, the next
    // screen — which is what used to re-dial.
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

    // Every one is refused, and promptly: this adapter has never connected, so
    // there is no live setup being repaired and nothing to park for. (A device
    // that HAS connected parks instead, so a commit made while the hub is away
    // lands when it returns — see `invite-parks-then-lands`.)
    expect(settled).toHaveLength(10)
    expect(settled.every((outcome) => outcome === 'rejected')).toBe(true)
    // And nine of those refusals cost nothing. One dial for the caller that
    // found the hub gone, plus whatever the loop was going to do on its own
    // schedule — not one per publish.
    expect(attempts).toBeLessThanOrEqual(2)

    await adapter.dispose()
  }, 10000)

  // The backoff a device reaches after a few minutes offline is exactly the wait
  // a person who has just started their hub cannot explain. `retryNow` is the
  // way to say "now" — and it has to answer with what happened, or a button
  // wired to it can only ever claim to have tried.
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
      // A ceiling no test would wait out: the retry has to be what moves this
      // forward, not the loop's own schedule.
      backoffBaseMs: 60_000,
      backoffMaxMs: 60_000,
      backoffJitter: 0,
    })

    collectMessages(adapter.receive({ subscriberDID: 'did:test:device' }))
    await pollUntil(() => attempts >= 1, 2000, 'the first connect to fail')

    // Still unreachable: the answer is an honest no, delivered without waiting
    // out the minute the loop is parked on.
    expect(await adapter.retryNow()).toBe(false)

    reachable = true
    expect(await adapter.retryNow()).toBe(true)
    expect(fake).toBeDefined()

    // And connected for real — a publish now reaches the client rather than the
    // "reconnect in progress" refusal.
    await adapter.publish({
      senderDID: 'did:test:device',
      topicID: 'topic-a',
      payload: new Uint8Array([1]),
    })
    expect(fake?.requests.some((request) => request.procedure === 'hub/v1/publish')).toBe(true)

    await adapter.dispose()
  }, 20000)

  // Building a client is not reaching a hub. `new Client({ transport })` over HTTP
  // does no I/O, and `createChannel` returns its channel synchronously — so an
  // unreachable hub gets all the way to a "connected" the device then acts on:
  // every listener fans out publishes that cannot land, and the attempt counter
  // this reset is the backoff, so the cycle repeats at the base delay forever.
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
    // What a device does on startup, and what makes every later open provable:
    // the mux registers the group's topic, so each dial has a request the hub has
    // to answer before the connection counts.
    const subscribing = Promise.resolve(
      adapter.subscribe({ subscriberDID: 'did:test:device', topicID: 'topic-a' }),
    ).catch((error: unknown) => error)
    await pollUntil(() => dials >= 2, 2000, 'the connect to be retried')
    await delay(500)

    // At most the very first open, which was issued before any topic was held and
    // so had nothing to prove itself with. Every one after it is refuted.
    expect(events.filter((event) => event.type === 'connected').length).toBeLessThanOrEqual(1)
    // 20, 40, 80, 160, 320… — a handful over half a second. A counter reset by
    // each unproven connect gives one dial per 20ms instead.
    expect(dials).toBeLessThanOrEqual(6)
    // And an outage is reported once, not once per attempt and once per topic per
    // attempt. `open on receive failed` is the other one: the first connect.
    expect(warnings.filter((message) => message.includes('reconnect attempt failed'))).toHaveLength(
      1,
    )
    expect(warnings.filter((message) => message.includes('re-subscribe failed'))).toHaveLength(0)

    await adapter.dispose()
    await subscribing
  }, 20000)
})

describe('createHubLike — request pacing', () => {
  // The hub counts publishes, subscribes and unsubscribes against one per-DID bucket and
  // refuses the excess; a device answering several sync sessions at once exceeds it.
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
      await pollUntil(() => grants.length === 1, 2000, `${procedure} to ask for a token`)
      const before = fake()?.requests.filter((r) => r.procedure === procedure).length ?? 0
      await delay(20)
      expect(fake()?.requests.filter((r) => r.procedure === procedure).length ?? 0).toBe(before)
      grants.shift()?.()
      await pollUntil(
        () => (fake()?.requests.filter((r) => r.procedure === procedure).length ?? 0) > before,
        2000,
        `${procedure} to be sent once granted`,
      )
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
    await pollUntil(() => fakes.length >= 2, 2000, 'the reconnect')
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

  // The hub refuses a request over its limit before it takes effect, so sending it again is safe;
  // EK01 is any handler refusal, and a retry would only repeat it.
  test('a rate-limited request is sent again, a generic refusal is not', async () => {
    const limited = createFakeClient({
      publishError: (n) =>
        n === 0 ? new RequestError({ code: 'HUB_RATE_LIMITED', message: 'slow down' }) : undefined,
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
      publishError: () => new RequestError({ code: 'EK01', message: 'Handler execution failed' }),
    })
    const other = createHubLike({
      runtime: createClockRuntime(),
      createClient: () => refusing.client,
      localDID: 'did:test:device',
    })
    collectMessages(other.receive({ subscriberDID: 'did:test:device' }))
    await expect(other.publish(params)).rejects.toMatchObject({ code: 'EK01' })
    expect(refusing.requests.filter((r) => r.procedure === 'hub/v1/publish')).toHaveLength(1)
    await other.dispose()
  }, 10000)

  test('a request still rate-limited after three retries fails with the refusal', async () => {
    const fake = createFakeClient({
      publishError: () => new RequestError({ code: 'HUB_RATE_LIMITED', message: 'slow down' }),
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
    ).rejects.toBeInstanceOf(RateLimitedError)
    expect(fake.requests.filter((r) => r.procedure === 'hub/v1/publish')).toHaveLength(4)
    await adapter.dispose()
  }, 10000)

  // A fetch costs no token, but a fetch that overtook the subscribe before it reads a topic the
  // hub does not yet hold this device to, and is refused.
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
    await pollUntil(() => wakes.length === 1, 2000, 'the subscribe to wait for a token')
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
})
