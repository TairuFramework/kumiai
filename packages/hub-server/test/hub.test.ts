import { Client } from '@enkaku/client'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import type { InvocationContext } from '@enkaku/server'
import { MemoryReplayCache } from '@enkaku/server'
import { DirectTransports } from '@enkaku/transport'
import { type OwnIdentity, randomIdentity } from '@kokuin/token'
import type { HubAttribution, HubProtocol, HubStore } from '@kumiai/hub-protocol'
import { MAX_TOPIC_PAGE_SIZE } from '@kumiai/hub-protocol'
import { fromB64, fromUTF, toB64, toB64U } from '@sozai/codec'
import { describe, expect, test, vi } from 'vitest'

import { type AuthorizeRequest, createHandlers, type HubStoreErrorEvent } from '../src/handlers.js'
import {
  type CreateHubParams,
  createHub,
  type HubInstance,
  type HubReplayOptions,
} from '../src/hub.js'
import { createMemoryStore } from '../src/memoryStore.js'
import { HubClientRegistry } from '../src/registry.js'

type HubTransports = DirectTransports<
  AnyServerMessageOf<HubProtocol>,
  AnyClientMessageOf<HubProtocol>
>

// A schema-valid topicID: 43-char base64url, the shape the hub's enkaku server enforces — it
// validates params against the protocol, which pins topicID to `^[A-Za-z0-9_-]{43}$`. Derived from
// a readable label, truncated to 32 bytes — keep labels short and distinct where a test needs
// distinct topics; the ones here are.
const fixtureTopic = (label: string): string => {
  const bytes = new Uint8Array(32)
  bytes.set(fromUTF(label).subarray(0, 32))
  return toB64U(bytes)
}

const TOPIC = fixtureTopic('topic-1')
const TOPIC_A = fixtureTopic('topic-A')
const TOPIC_B = fixtureTopic('topic-B')

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function encodePayload(value: string): string {
  return toB64(fromUTF(value))
}

type TestHubOptions = Omit<CreateHubParams, 'identity' | 'store' | 'transport'> & {
  hubIdentity?: OwnIdentity
  store?: HubStore
}

type TestConnection = {
  client: Client<HubProtocol>
  identity: OwnIdentity
}

type TestHub = {
  hub: HubInstance
  store: HubStore
  connect: (identity?: OwnIdentity) => TestConnection
  dispose: () => Promise<void>
}

function createTestHub(options: TestHubOptions = {}): TestHub {
  const { hubIdentity: providedIdentity, store: providedStore, ...hubOptions } = options
  const store = providedStore ?? createMemoryStore()
  const hubIdentity = providedIdentity ?? randomIdentity()
  const firstTransports: HubTransports = new DirectTransports()
  const allTransports: Array<HubTransports> = [firstTransports]
  const hub = createHub({
    ...hubOptions,
    identity: hubIdentity,
    store,
    transport: firstTransports.server,
  })
  let firstUsed = false

  function connect(identity: OwnIdentity = randomIdentity()): TestConnection {
    let transports: HubTransports
    if (firstUsed) {
      transports = new DirectTransports()
      allTransports.push(transports)
      hub.server.handle(transports.server)
    } else {
      transports = firstTransports
      firstUsed = true
    }
    const client = new Client<HubProtocol>({
      transport: transports.client,
      identity,
      serverID: hubIdentity.id,
    })
    return { client, identity }
  }

  async function dispose(): Promise<void> {
    await hub.server.dispose()
    await Promise.all(allTransports.map((transports) => transports.dispose()))
  }

  return { hub, store, connect, dispose }
}

describe('topicID schema is enforced at the wire boundary', () => {
  // The protocol pins topicID to `^[A-Za-z0-9_-]{43}$`, and enkaku's `serve` auto-derives a
  // validator from the protocol, so an off-pattern topicID is rejected at the boundary — before any
  // store or handler runs — with the schema-validation error, not a handler-level one. This is the
  // runtime behavior every `fixtureTopic` in these suites exists to satisfy; pin it directly so a
  // future change that drops the validator or loosens the pattern fails here.
  const badTopic = 'topic:not-base64url' // colon + wrong length: fails the pattern

  test('publish with an off-pattern topicID is refused before the store', async () => {
    const store = createMemoryStore()
    const publishSpy = vi.spyOn(store, 'publish')
    const ctx = createTestHub({ store })
    const { client: alice } = ctx.connect()

    await expect(
      alice.request('hub/v1/publish', {
        param: { topicID: badTopic, payload: encodePayload('x') },
      }),
    ).rejects.toThrow('Invalid protocol message')
    expect(publishSpy).not.toHaveBeenCalled()

    await ctx.dispose()
  })

  test('subscribe, unsubscribe and topic/fetch all refuse an off-pattern topicID', async () => {
    const ctx = createTestHub()
    const { client: alice } = ctx.connect()

    await expect(
      alice.request('hub/v1/subscribe', { param: { topicID: badTopic } }),
    ).rejects.toThrow('Invalid protocol message')
    await expect(
      alice.request('hub/v1/unsubscribe', { param: { topicID: badTopic } }),
    ).rejects.toThrow('Invalid protocol message')
    await expect(
      alice.request('hub/v1/topic/fetch', { param: { topicID: badTopic } }),
    ).rejects.toThrow('Invalid protocol message')

    await ctx.dispose()
  })

  test('a schema-valid 43-char topicID is accepted at the same boundary', async () => {
    const ctx = createTestHub()
    const { client: alice } = ctx.connect()

    await expect(
      alice.request('hub/v1/subscribe', { param: { topicID: TOPIC } }),
    ).resolves.toMatchObject({ subscribed: true })

    await ctx.dispose()
  })
})

describe('hub authentication', () => {
  test('rejects unsigned client messages', async () => {
    const ctx = createTestHub()
    const transports: HubTransports = new DirectTransports()
    ctx.hub.server.handle(transports.server)
    const anonymous = new Client<HubProtocol>({ transport: transports.client })

    await expect(
      anonymous.request('hub/v1/publish', {
        param: { topicID: TOPIC, payload: encodePayload('nope') },
      }),
    ).rejects.toThrow('Message is not signed')

    await transports.dispose()
    await ctx.dispose()
  })

  test('handlers reject messages without a verified issuer DID', async () => {
    const registry = new HubClientRegistry()
    const store = createMemoryStore()
    const handlers = createHandlers({ registry, store })
    await expect(
      handlers['hub/v1/publish']({
        message: { header: {}, payload: { typ: 'request', prc: 'hub/v1/publish', rid: '1' } },
        param: { topicID: TOPIC, payload: encodePayload('x') },
        signal: new AbortController().signal,
      } as never),
    ).rejects.toThrow('missing verified issuer DID')
  })
})

describe('hub replay protection across restarts', () => {
  async function sendReplayRequest({
    hubIdentity,
    message,
    replay,
  }: {
    hubIdentity: OwnIdentity
    message: AnyClientMessageOf<HubProtocol>
    replay?: HubReplayOptions
  }) {
    const ctx = createTestHub({ hubIdentity, replay })
    const transports: HubTransports = new DirectTransports()
    ctx.hub.server.handle(transports.server)
    try {
      await transports.client.write(message)
      return (await transports.client.read()).value?.payload
    } finally {
      await ctx.dispose()
      await transports.dispose()
    }
  }

  test('hub ignores attempts to disable replay checks on a shared cache', async () => {
    const hubIdentity = randomIdentity()
    const clientIdentity = randomIdentity()
    const cache = new MemoryReplayCache()
    const replay = { cache, enabled: false, rejectStale: false } as HubReplayOptions
    const message = await clientIdentity.signToken({
      payload: {
        typ: 'request',
        aud: hubIdentity.id,
        prc: 'hub/v1/subscribe',
        rid: 'replay-request',
        prm: { topicID: TOPIC },
        jti: crypto.randomUUID(),
        exp: Math.floor(Date.now() / 1000) + 300,
      },
    })

    const signedMessage = message as unknown as AnyClientMessageOf<HubProtocol>
    expect(await sendReplayRequest({ hubIdentity, message: signedMessage, replay })).toMatchObject({
      typ: 'result',
      rid: 'replay-request',
      val: { subscribed: true },
    })
    expect(await sendReplayRequest({ hubIdentity, message: signedMessage, replay })).toMatchObject({
      typ: 'error',
      rid: 'replay-request',
      code: 'EK09',
    })
  })

  test('shared replay cache rejects the same signed request after a restart with EK09', async () => {
    const hubIdentity = randomIdentity()
    const clientIdentity = randomIdentity()
    const cache = new MemoryReplayCache()
    const message = await clientIdentity.signToken({
      payload: {
        typ: 'request',
        aud: hubIdentity.id,
        prc: 'hub/v1/subscribe',
        rid: 'replay-request',
        prm: { topicID: TOPIC },
        jti: crypto.randomUUID(),
        exp: Math.floor(Date.now() / 1000) + 300,
      },
    })

    const signedMessage = message as unknown as AnyClientMessageOf<HubProtocol>
    expect(
      await sendReplayRequest({ hubIdentity, message: signedMessage, replay: { cache } }),
    ).toMatchObject({
      typ: 'result',
      rid: 'replay-request',
      val: { subscribed: true },
    })
    expect(
      await sendReplayRequest({ hubIdentity, message: signedMessage, replay: { cache } }),
    ).toMatchObject({
      typ: 'error',
      rid: 'replay-request',
      code: 'EK09',
    })
  })

  test('default replay caches accept the same signed request after a restart', async () => {
    const hubIdentity = randomIdentity()
    const clientIdentity = randomIdentity()
    const message = await clientIdentity.signToken({
      payload: {
        typ: 'request',
        aud: hubIdentity.id,
        prc: 'hub/v1/subscribe',
        rid: 'replay-request',
        prm: { topicID: TOPIC },
        jti: crypto.randomUUID(),
        exp: Math.floor(Date.now() / 1000) + 300,
      },
    })

    const signedMessage = message as unknown as AnyClientMessageOf<HubProtocol>
    expect(await sendReplayRequest({ hubIdentity, message: signedMessage })).toMatchObject({
      typ: 'result',
      rid: 'replay-request',
      val: { subscribed: true },
    })
    expect(await sendReplayRequest({ hubIdentity, message: signedMessage })).toMatchObject({
      typ: 'result',
      rid: 'replay-request',
      val: { subscribed: true },
    })
  })
})

describe('hub pub/sub', () => {
  test('publish fans out to subscribers (live)', async () => {
    const ctx = createTestHub()
    const { client: alice } = ctx.connect()
    const bobIdentity = randomIdentity()
    const { client: bob } = ctx.connect(bobIdentity)

    await bob.request('hub/v1/subscribe', { param: { topicID: TOPIC } })
    const channel = bob.createChannel('hub/v1/receive', { param: {} })
    const reader = channel.readable.getReader()
    await delay(20)

    await alice.request('hub/v1/publish', {
      param: { topicID: TOPIC, payload: encodePayload('hi') },
    })

    const msg = await reader.read()
    expect(msg.done).toBe(false)
    expect(msg.value?.topicID).toBe(TOPIC)
    expect(msg.value?.payload).toBe(encodePayload('hi'))

    channel.close()
    await expect(channel).rejects.toEqual('Close')
    await delay(20)
    await ctx.dispose()
  })

  test('publish to a topic with no subscribers stores nothing', async () => {
    const store = createMemoryStore()
    const ctx = createTestHub({ store })
    const { client: alice } = ctx.connect()

    await alice.request('hub/v1/publish', {
      param: { topicID: TOPIC, payload: encodePayload('void') },
    })
    await delay(20)

    expect(await store.getSubscribers({ topicID: TOPIC })).toEqual([])
    expect((await store.fetch({ recipientDID: 'did:key:nobody' })).messages).toHaveLength(0)
    await ctx.dispose()
  })

  test('offline subscriber receives queued messages on connect', async () => {
    const ctx = createTestHub()
    const { client: alice } = ctx.connect()
    const bobIdentity = randomIdentity()

    const { client: bobSetup } = ctx.connect(bobIdentity)
    await bobSetup.request('hub/v1/subscribe', { param: { topicID: TOPIC } })

    await alice.request('hub/v1/publish', {
      param: { topicID: TOPIC, payload: encodePayload('queued') },
    })
    await delay(20)

    const { client: bob } = ctx.connect(bobIdentity)
    const channel = bob.createChannel('hub/v1/receive', { param: {} })
    const reader = channel.readable.getReader()
    const msg = await reader.read()
    expect(msg.value?.payload).toBe(encodePayload('queued'))

    channel.close()
    await expect(channel).rejects.toEqual('Close')
    await delay(20)
    await ctx.dispose()
  })

  test('ack drains the store', async () => {
    const store = createMemoryStore()
    const ackSpy = vi.spyOn(store, 'ack')
    const ctx = createTestHub({ store })
    const { client: alice } = ctx.connect()
    const bobIdentity = randomIdentity()
    const { client: bobSetup } = ctx.connect(bobIdentity)
    await bobSetup.request('hub/v1/subscribe', { param: { topicID: TOPIC } })

    await alice.request('hub/v1/publish', {
      param: { topicID: TOPIC, payload: encodePayload('m1') },
    })
    await delay(20)

    const { client: bob } = ctx.connect(bobIdentity)
    const channel = bob.createChannel('hub/v1/receive', { param: {} })
    const reader = channel.readable.getReader()
    const msg = await reader.read()
    const sequenceID = msg.value?.sequenceID as string
    await channel.send({ ack: [sequenceID] })
    await delay(20)

    expect(ackSpy).toHaveBeenCalledWith({ recipientDID: bobIdentity.id, sequenceIDs: [sequenceID] })
    channel.close()
    await expect(channel).rejects.toEqual('Close')
    await delay(20)
    await ctx.dispose()
  })

  test('redelivers unacked messages on reconnect', async () => {
    const ctx = createTestHub()
    const { client: alice } = ctx.connect()
    const bobIdentity = randomIdentity()
    const { client: bobSetup } = ctx.connect(bobIdentity)
    await bobSetup.request('hub/v1/subscribe', { param: { topicID: TOPIC } })

    await alice.request('hub/v1/publish', {
      param: { topicID: TOPIC, payload: encodePayload('m1') },
    })
    await delay(20)

    // First connect: read the message but do NOT ack it.
    const { client: bobFirst } = ctx.connect(bobIdentity)
    const firstChannel = bobFirst.createChannel('hub/v1/receive', { param: {} })
    const firstReader = firstChannel.readable.getReader()
    const firstMsg = await firstReader.read()
    expect(firstMsg.value?.payload).toBe(encodePayload('m1'))
    firstChannel.close()
    await expect(firstChannel).rejects.toEqual('Close')
    await delay(20)

    // Reconnect the same identity: the unacked message is delivered again.
    const { client: bobSecond } = ctx.connect(bobIdentity)
    const secondChannel = bobSecond.createChannel('hub/v1/receive', { param: {} })
    const secondReader = secondChannel.readable.getReader()
    const secondMsg = await secondReader.read()
    expect(secondMsg.value?.payload).toBe(encodePayload('m1'))

    secondChannel.close()
    await expect(secondChannel).rejects.toEqual('Close')
    await delay(20)
    await ctx.dispose()
  })

  test('does not deliver or store messages for unsubscribed topics', async () => {
    const ctx = createTestHub()
    const { client: alice } = ctx.connect()
    const bobIdentity = randomIdentity()
    const { client: bob } = ctx.connect(bobIdentity)

    await bob.request('hub/v1/subscribe', { param: { topicID: TOPIC_A } })
    const channel = bob.createChannel('hub/v1/receive', { param: {} })
    const reader = channel.readable.getReader()
    let delivered = false
    // Floating read: it stays pending (no matching topic), then settles when the
    // channel closes below. Swallow the close-time rejection so it can't surface
    // as an unhandled rejection.
    void reader.read().then(
      () => {
        delivered = true
      },
      () => {},
    )
    await delay(20)

    await alice.request('hub/v1/publish', {
      param: { topicID: TOPIC_B, payload: encodePayload('other') },
    })
    await delay(20)

    expect(delivered).toBe(false)
    expect((await ctx.store.fetch({ recipientDID: bobIdentity.id })).messages).toHaveLength(0)

    // THE CONTROL. Nothing above proves the push lane works at all — a receive channel that
    // delivered NOTHING, ever, passes every assertion so far. A frame on the topic bob really is
    // subscribed to has to arrive, or the silence about `topic:B` means nothing.
    await alice.request('hub/v1/publish', {
      param: { topicID: TOPIC_A, payload: encodePayload('subscribed') },
    })
    await delay(20)
    expect(delivered).toBe(true)

    channel.close()
    await expect(channel).rejects.toEqual('Close')
    await delay(20)
    await ctx.dispose()
  })

  test('unsubscribe stops further delivery', async () => {
    const ctx = createTestHub()
    const { client: alice } = ctx.connect()
    const bobIdentity = randomIdentity()
    const { client: bob } = ctx.connect(bobIdentity)

    await bob.request('hub/v1/subscribe', { param: { topicID: TOPIC } })
    await bob.request('hub/v1/unsubscribe', { param: { topicID: TOPIC } })

    expect(await ctx.store.getSubscribers({ topicID: TOPIC })).toEqual([])
    await alice.request('hub/v1/publish', {
      param: { topicID: TOPIC, payload: encodePayload('gone') },
    })
    await delay(20)
    expect((await ctx.store.fetch({ recipientDID: bobIdentity.id })).messages).toHaveLength(0)
    await ctx.dispose()
  })

  test('a malformed base64 payload is refused with HUB_INVALID_PAYLOAD', async () => {
    const ctx = createTestHub()
    const { client: alice } = ctx.connect()

    await expect(
      alice.request('hub/v1/publish', {
        param: { topicID: TOPIC, payload: '!!!not base64!!!' },
      }),
    ).rejects.toMatchObject({ code: 'HUB_INVALID_PAYLOAD' })

    await ctx.dispose()
  })

  /**
   * A SECOND `hub/v1/receive` FOR THE SAME DID TAKES THE LANE, and the first one ends.
   *
   * The rule used to be the opposite — refuse the second — which reads as the safer one and is
   * not. A client reconnects BECAUSE its connection broke, and the server is the last to know: it
   * still holds a writer pointing at a socket that is already gone. Refusing on that stale belief
   * turns the reconnect away and leaves the member with no push lane until a timeout it cannot
   * see. Worse, the refusal arrives on a channel promise the mux never awaited, so the member was
   * deaf AND silent about it.
   *
   * Both channels belong to one authenticated DID, so nothing here lets anyone displace anyone
   * else. Asserted on where a message actually LANDS, not on the binding: the binding is
   * bookkeeping, delivery is the property.
   */
  test('a second hub/v1/receive for the same DID takes over the push lane', async () => {
    const ctx = createTestHub()
    const { client: alice } = ctx.connect()
    const bobIdentity = randomIdentity()
    const { client: bob } = ctx.connect(bobIdentity)
    await bob.request('hub/v1/subscribe', { param: { topicID: TOPIC } })

    // The stale channel: still open as far as the server knows.
    const stale = bob.createChannel('hub/v1/receive', { param: {} })
    const staleReader = stale.readable.getReader()
    let staleDelivered = false
    // `value != null` and not merely "the read settled": ending the stale channel settles the
    // pending read too, with `{ done: true }`, and a test that counted that as a delivery would
    // report one for the very close it is asserting about.
    void staleReader.read().then(
      (result) => {
        if (result.value != null) staleDelivered = true
      },
      () => {},
    )
    await delay(20)

    // The reconnect. It is not refused, and the old channel ends on its own.
    const live = bob.createChannel('hub/v1/receive', { param: {} })
    const liveReader = live.readable.getReader()
    await delay(20)
    // It ENDS rather than errors: being replaced is not the old channel's fault, and the client
    // that replaced it is the same client.
    await expect(stale).resolves.toBeUndefined()

    await alice.request('hub/v1/publish', {
      param: { topicID: TOPIC, payload: encodePayload('after the reconnect') },
    })
    const received = await liveReader.read()
    expect(received.value?.topicID).toBe(TOPIC)
    expect(staleDelivered).toBe(false)

    live.close()
    await expect(live).rejects.toEqual('Close')
    await delay(20)
    await ctx.dispose()
  })

  test('a backlog larger than one page drains fully and in order, once each', async () => {
    // 60 publishes exceed the default per-DID burst (50); this test exercises multi-page
    // backlog draining, not rate limiting, so the limiter is widened out of the way.
    const ctx = createTestHub({ rateLimits: { perDID: { rate: 1000, burst: 1000 } } })
    const { client: alice } = ctx.connect()
    const bobIdentity = randomIdentity()
    const { client: bobSetup } = ctx.connect(bobIdentity)
    await bobSetup.request('hub/v1/subscribe', { param: { topicID: TOPIC } })

    // 60 queued frames (> the 50-frame fetch page) before bob connects.
    for (let i = 0; i < 60; i++) {
      await alice.request('hub/v1/publish', {
        param: { topicID: TOPIC, payload: encodePayload(`m${i}`) },
      })
    }
    await delay(20)

    const { client: bob } = ctx.connect(bobIdentity)
    const channel = bob.createChannel('hub/v1/receive', { param: {} })
    const reader = channel.readable.getReader()

    const seen: Array<string> = []
    for (let i = 0; i < 60; i++) {
      const msg = await reader.read()
      seen.push(msg.value?.payload as string)
    }
    // Exactly the 60 frames, in order, no duplicates.
    expect(seen).toEqual(Array.from({ length: 60 }, (_, i) => encodePayload(`m${i}`)))

    channel.close()
    await expect(channel).rejects.toEqual('Close')
    await delay(20)
    await ctx.dispose()
  })
})

describe('hub invocation and attribution', () => {
  test('onInvocation is called before handler with verified caller', async () => {
    const calls: Array<string> = []
    const seen: Array<InvocationContext> = []
    const ctx = createTestHub({
      onInvocation: async (invocation) => {
        await Promise.resolve()
        seen.push(invocation)
        calls.push('invocation')
      },
      authorize: () => {
        calls.push('handler')
        return true
      },
    })
    try {
      const first = ctx.connect()
      const second = ctx.connect()
      for (const { client, identity } of [first, second]) {
        await client.request('hub/v1/publish', {
          param: { topicID: TOPIC, payload: encodePayload('hook') },
        })
        expect(seen.at(-1)).toMatchObject({
          type: 'request',
          procedure: 'hub/v1/publish',
          caller: { iss: identity.id },
          message: { payload: { iss: identity.id } },
        })
      }
      expect(calls).toEqual(['invocation', 'handler', 'invocation', 'handler'])
    } finally {
      await ctx.dispose()
    }
  })

  test('publish passes resolved attribution to store', async () => {
    const store = createMemoryStore()
    const publish = vi.spyOn(store, 'publish')
    const attribution: HubAttribution = { account: 'account-1', actor: 'actor-1', via: 'group' }
    let message: unknown
    const resolveAttribution = vi.fn(async () => attribution)
    const ctx = createTestHub({
      store,
      onInvocation: (invocation) => {
        message = invocation.message
      },
      resolveAttribution,
    })
    try {
      const { client, identity } = ctx.connect()
      await client.request('hub/v1/publish', {
        param: { topicID: TOPIC, payload: encodePayload('attributed') },
      })
      expect(resolveAttribution).toHaveBeenCalledExactlyOnceWith({
        message,
        senderDID: identity.id,
      })
      expect(publish).toHaveBeenCalledWith(
        expect.objectContaining({
          senderDID: identity.id,
          attribution,
        }),
      )
    } finally {
      await ctx.dispose()
    }
  })

  test.each([false, true])(
    'default attribution is sender (resolver configured: %s)',
    async (configured) => {
      const store = createMemoryStore()
      const publish = vi.spyOn(store, 'publish')
      const ctx = createTestHub({
        store,
        ...(configured ? { resolveAttribution: () => undefined } : {}),
      })
      try {
        const { client, identity } = ctx.connect()
        await client.request('hub/v1/publish', {
          param: { topicID: TOPIC, payload: encodePayload('default') },
        })
        expect(publish).toHaveBeenCalledWith(
          expect.objectContaining({
            senderDID: identity.id,
            attribution: { account: identity.id, actor: identity.id, via: 'direct' },
          }),
        )
      } finally {
        await ctx.dispose()
      }
    },
  )
})

describe('hub authorization', () => {
  test('authorize=false rejects publish and subscribe', async () => {
    const ctx = createTestHub({ authorize: () => false })
    const { client: alice } = ctx.connect()
    await expect(
      alice.request('hub/v1/publish', { param: { topicID: TOPIC, payload: encodePayload('x') } }),
    ).rejects.toThrow('Not authorized')
    await expect(alice.request('hub/v1/subscribe', { param: { topicID: TOPIC } })).rejects.toThrow(
      'Not authorized',
    )
    await ctx.dispose()
  })

  test('a publish request reaches the hook as a discriminated request with retain and payloadSize', async () => {
    const seen: Array<AuthorizeRequest> = []
    const ctx = createTestHub({
      authorize: (req: AuthorizeRequest) => {
        seen.push(req)
        return true
      },
    })
    const { client: alice, identity } = ctx.connect()
    const payload = encodePayload('hello, hub')

    await alice.request('hub/v1/publish', { param: { topicID: TOPIC, payload, retain: 'log' } })

    expect(seen).toHaveLength(1)
    const req = seen[0]
    // Narrow via the discriminant itself: if `publish` requests ever stopped reaching the hook
    // shaped this way, the assertions below it would never run and the test would pass for the
    // wrong reason. Assert the discriminant explicitly first.
    expect(req?.action).toBe('publish')
    if (req?.action !== 'publish') throw new Error('expected a publish request')
    expect(req.did).toBe(identity.id)
    expect(req.topicID).toBe(TOPIC)
    expect(req.retain).toBe('log')
    expect(req.payloadSize).toBe(fromB64(payload).length)

    await ctx.dispose()
  })

  test('a hook returning { allow: false, reason } refuses, and the reason reaches the error', async () => {
    const ctx = createTestHub({
      authorize: () => ({ allow: false, reason: 'topic quota exceeded for this DID' }),
    })
    const { client: alice } = ctx.connect()

    await expect(
      alice.request('hub/v1/publish', { param: { topicID: TOPIC, payload: encodePayload('x') } }),
    ).rejects.toThrow('topic quota exceeded for this DID')
    await expect(alice.request('hub/v1/subscribe', { param: { topicID: TOPIC } })).rejects.toThrow(
      'topic quota exceeded for this DID',
    )

    await ctx.dispose()
  })

  test('a hook returning true for everything permits everything, as today', async () => {
    const ctx = createTestHub({ authorize: () => true })
    const { client: alice } = ctx.connect()

    await expect(
      alice.request('hub/v1/publish', { param: { topicID: TOPIC, payload: encodePayload('x') } }),
    ).resolves.toMatchObject({ sequenceID: expect.any(String) })
    await expect(alice.request('hub/v1/subscribe', { param: { topicID: TOPIC } })).resolves.toEqual(
      {
        subscribed: true,
        generation: expect.any(String),
      },
    )

    await ctx.dispose()
  })

  test('receiveAuthCacheTTL reaches the handler: 0 consults the hook for every frame', async () => {
    let deliverCalls = 0
    const ctx = createTestHub({
      receiveAuthCacheTTL: 0,
      authorize: (req: AuthorizeRequest) => {
        if (req.action === 'receive/deliver') deliverCalls++
        return true
      },
    })
    const { client: alice } = ctx.connect()
    const bobIdentity = randomIdentity()
    const { client: bob } = ctx.connect(bobIdentity)

    await bob.request('hub/v1/subscribe', { param: { topicID: TOPIC } })
    const channel = bob.createChannel('hub/v1/receive', { param: {} })
    const reader = channel.readable.getReader()
    await delay(20)

    await alice.request('hub/v1/publish', {
      param: { topicID: TOPIC, payload: encodePayload('one') },
    })
    await reader.read()
    await alice.request('hub/v1/publish', {
      param: { topicID: TOPIC, payload: encodePayload('two') },
    })
    await reader.read()

    // With the default TTL, the second same-topic frame would hit the cache (one hook call).
    // TTL 0 disables reuse, so both frames consult the hook.
    expect(deliverCalls).toBe(2)

    channel.close()
    await expect(channel).rejects.toEqual('Close')
    await delay(20)
    await ctx.dispose()
  })
})

describe('hub rate limiting', () => {
  test('rejects publishes beyond the per-DID burst', async () => {
    const ctx = createTestHub({ rateLimits: { perDID: { rate: 0, burst: 2 } } })
    const { client: alice } = ctx.connect()
    await alice.request('hub/v1/publish', {
      param: { topicID: TOPIC, payload: encodePayload('1') },
    })
    await alice.request('hub/v1/publish', {
      param: { topicID: TOPIC, payload: encodePayload('2') },
    })
    await expect(
      alice.request('hub/v1/publish', { param: { topicID: TOPIC, payload: encodePayload('3') } }),
    ).rejects.toThrow('rate limit')
    await ctx.dispose()
  })
})

describe('hub key packages', () => {
  test('upload then fetch consumes packages', async () => {
    const ctx = createTestHub()
    const { client: alice, identity } = ctx.connect()
    const uploaded = await alice.request('hub/v1/keypackage/upload', {
      param: { keyPackages: ['kp-1', 'kp-2'] },
    })
    expect(uploaded.stored).toBe(2)

    const { client: bob } = ctx.connect()
    const fetched = await bob.request('hub/v1/keypackage/fetch', {
      param: { did: identity.id, count: 1 },
    })
    expect(fetched.keyPackages).toEqual(['kp-1'])
    await ctx.dispose()
  })
})

describe('a store failure the hub declines to turn into a request failure is reported', () => {
  /**
   * The purge timer swallows its failure because a failed purge is genuinely non-fatal and the
   * next interval retries it. A store that can never purge therefore grows without bound, on a
   * timer nobody is watching.
   */
  test('a purge failure reaches the hook and is still retried next interval', async () => {
    vi.useFakeTimers()
    const boom = new Error('purge is not implemented')
    const purge = vi.fn(() => Promise.reject(boom))
    const store = new Proxy(createMemoryStore(), {
      get(target, property, receiver) {
        if (property === 'purge') return purge
        return Reflect.get(target, property, receiver)
      },
    })
    const seen: Array<HubStoreErrorEvent> = []
    const ctx = createTestHub({
      store,
      purge: { interval: 1000, olderThan: 60 },
      onStoreError: (event) => void seen.push(event),
    })
    try {
      await vi.advanceTimersByTimeAsync(1000)
      expect(purge).toHaveBeenCalledTimes(1)
      expect(seen).toEqual([{ method: 'purge', error: boom }])

      // Still on the timer: a failed purge is not a stopped purge.
      await vi.advanceTimersByTimeAsync(1000)
      expect(purge).toHaveBeenCalledTimes(2)
      expect(seen).toHaveLength(2)
    } finally {
      // Real timers before dispose: teardown awaits transport work that fake timers would stall.
      vi.useRealTimers()
      await ctx.dispose()
    }
  })

  /**
   * Since the reporter hoist, the purge timer and `createHandlers` both close over the one
   * `storeErrorReporter` `createHub` builds from `params.onStoreError` — so a purge-only test can
   * no longer tell "forwarded to `createHandlers`" apart from "not forwarded". This drives a
   * handler-level failure through a real client to pin that the shared reporter reaches
   * `createHandlers` too.
   */
  test('a handler-level store failure on a createHub hub reaches the hook', async () => {
    const boom = new Error('fetchLastResortKeyPackage is not a function')
    const store = new Proxy(createMemoryStore(), {
      get(target, property, receiver) {
        if (property === 'fetchLastResortKeyPackage') return () => Promise.reject(boom)
        return Reflect.get(target, property, receiver)
      },
    })
    const seen: Array<HubStoreErrorEvent> = []
    const ctx = createTestHub({
      store,
      purge: false,
      onStoreError: (event) => void seen.push(event),
    })
    const targetIdentity = randomIdentity()
    const { client: target } = ctx.connect(targetIdentity)
    const { client: requester } = ctx.connect()

    await target.request('hub/v1/keypackage/upload', { param: { keyPackages: ['kp-1'] } })
    const result = await requester.request('hub/v1/keypackage/fetch', {
      param: { did: targetIdentity.id, count: 3 },
    })

    // Unchanged: the pool's one package is still served.
    expect(result).toEqual({ keyPackages: ['kp-1'] })
    expect(seen).toEqual([
      { method: 'fetchLastResortKeyPackage', did: targetIdentity.id, error: boom },
    ])

    await ctx.dispose()
  })
})

describe('subscription fencing at the signed wire boundary', () => {
  test('unfenced unsubscribe preserves its legacy success response for absent membership', async () => {
    const ctx = createTestHub()
    const { client } = ctx.connect()
    const topicID = fixtureTopic('unfenced-no-op')
    try {
      expect(await client.request('hub/v1/unsubscribe', { param: { topicID } })).toEqual({
        unsubscribed: true,
      })
      const { generation } = await client.request('hub/v1/subscribe', { param: { topicID } })
      await client.request('hub/v1/unsubscribe', {
        param: { topicID, expectedGeneration: generation },
      })
      expect(await client.request('hub/v1/unsubscribe', { param: { topicID } })).toEqual({
        unsubscribed: true,
      })
    } finally {
      await ctx.dispose()
    }
  })

  test('returns the generation and accepts only canonical decimal fences', async () => {
    const ctx = createTestHub()
    const { client } = ctx.connect()
    const topicID = fixtureTopic('fenced-subscription')
    try {
      const first = await client.request('hub/v1/subscribe', { param: { topicID } })
      expect(first).toMatchObject({
        subscribed: true,
        generation: expect.stringMatching(/^[1-9][0-9]*$/),
      })
      for (const expectedGeneration of ['', '-1', '01', '1.5', '1e3', 1, null]) {
        await expect(
          client.request('hub/v1/unsubscribe', { param: { topicID, expectedGeneration } as never }),
        ).rejects.toThrow('Invalid protocol message')
      }
      const newer = await client.request('hub/v1/subscribe', { param: { topicID } })
      expect(
        await client.request('hub/v1/unsubscribe', {
          param: { topicID, expectedGeneration: first.generation },
        }),
      ).toEqual({ unsubscribed: false })
      expect(
        await client.request('hub/v1/unsubscribe', {
          param: { topicID, expectedGeneration: newer.generation },
        }),
      ).toEqual({ unsubscribed: true })
      // Migration's legacy generation is a valid fence, but no subscription remains.
      expect(
        await client.request('hub/v1/unsubscribe', { param: { topicID, expectedGeneration: '0' } }),
      ).toEqual({ unsubscribed: false })
    } finally {
      await ctx.dispose()
    }
  })
})

test('topic fetch defaults to the protocol cap and rejects oversized requests', async () => {
  const testHub = createTestHub()
  const { client, identity } = testHub.connect()
  try {
    await testHub.store.subscribe({ subscriberDID: identity.id, topicID: TOPIC })
    for (let index = 0; index <= MAX_TOPIC_PAGE_SIZE; index++) {
      await testHub.store.publish({
        senderDID: identity.id,
        topicID: TOPIC,
        payload: fromUTF('log'),
        retain: 'log',
      })
    }
    const page = await client.request('hub/v1/topic/fetch', { param: { topicID: TOPIC } })
    expect(page.messages).toHaveLength(MAX_TOPIC_PAGE_SIZE)
    const next = await client.request('hub/v1/topic/fetch', {
      param: { topicID: TOPIC, after: page.messages.at(-1)?.sequenceID },
    })
    expect(next.messages).toHaveLength(1)
    expect(next.head).toBe(page.head)
    await expect(
      client.request('hub/v1/topic/fetch', {
        param: { topicID: TOPIC, limit: MAX_TOPIC_PAGE_SIZE + 1 },
      }),
    ).rejects.toThrow()
    const small = await client.request('hub/v1/topic/fetch', {
      param: { topicID: TOPIC, limit: 2 },
    })
    expect(small.messages).toHaveLength(2)
  } finally {
    await testHub.dispose()
  }
})
