import type { Client } from '@enkaku/client'
import type { ProtocolDefinition } from '@enkaku/protocol'
import type { ProcedureHandlers } from '@enkaku/server'
import { encodeFrame } from '@kumiai/hub-tunnel'
import { createMemorySourceWire } from '@kumiai/rpc-conformance'
import { defer } from '@sozai/async'
import { createRuntime } from '@sozai/runtime'
import { describe, expect, test, vi } from 'vitest'

import { decodeAppAAD } from '../src/app-aad.js'
import type { GroupUnwrapResult } from '../src/crypto.js'
import { createDirectedClient, createInboxAcceptor, createInboxPath } from '../src/directed.js'
import { encodeDirectedPayload } from '../src/directed-tag.js'
import { createHubMux } from '../src/hub-mux.js'
import { inboxTopic } from '../src/topic.js'
import { createFakeCrypto } from './fixtures/fake-crypto.js'
import { FakeHub } from './fixtures/fake-hub.js'

const SECRET = new Uint8Array(32).fill(3)
const EPOCH = 1
type GroupUnwrap = (bytes: Uint8Array) => GroupUnwrapResult | Promise<GroupUnwrapResult>

const protocol = {
  'rpc/double': { type: 'request', param: { type: 'object' }, result: { type: 'object' } },
  'rpc/echo': {
    type: 'channel',
    param: {
      type: 'object',
      properties: { expected: { type: 'integer' } },
      required: ['expected'],
      additionalProperties: false,
    },
    send: {
      type: 'object',
      properties: { msg: { type: 'string' } },
      required: ['msg'],
      additionalProperties: false,
    },
    receive: {
      type: 'object',
      properties: { msg: { type: 'string' } },
      required: ['msg'],
      additionalProperties: false,
    },
    result: {
      type: 'object',
      properties: { count: { type: 'integer' } },
      required: ['count'],
      additionalProperties: false,
    },
  },
} as const satisfies ProtocolDefinition

type Protocol = typeof protocol
type Handlers = ProcedureHandlers<Protocol>

function member(
  hub: FakeHub,
  localDID: string,
  handlers: Record<string, unknown>,
  unwrap?: GroupUnwrap,
  /** Called with the AAD every `wrap` seals with, for tests that inspect what got bound. */
  onWrapAAD?: (aad: Uint8Array | undefined) => void,
) {
  const crypto = createFakeCrypto({ localDID })
  const mux = createHubMux({ sourceWire: createMemorySourceWire(), hub, localDID })
  const topicID = inboxTopic({ secret: SECRET, epoch: EPOCH, memberDID: localDID })
  const acceptor = createInboxAcceptor({
    mux,
    localDID,
    selfInboxTopic: topicID,
    inbound: createInboxPath({
      key: { groupID: 'directed-test', incarnation: 3 },
      mux,
      topicID,
      unwrap: unwrap ?? ((bytes) => crypto.unwrap({ bytes })),
    }),
    resolveSendTopic: (senderDID) =>
      inboxTopic({ secret: SECRET, epoch: EPOCH, memberDID: senderDID }),
    protocol,
    protocolName: 'rpc',
    handlers: handlers as Handlers,
    wrap: ({ bytes, ...opts }) => {
      onWrapAAD?.(opts?.aad)
      return crypto.wrap({ bytes, ...opts })
    },
  })
  return { mux, acceptor }
}

/**
 * A caller's own inbox path, shared by every directed client it builds — the same sharing the
 * peer does, because the reply topic is the caller's one inbox whoever it is talking to.
 */
function caller(
  hub: FakeHub,
  localDID: string,
  memberDID: string,
  sessionID: string,
  /** Called with the AAD every `wrap` seals with, for tests that inspect what got bound. */
  onWrapAAD?: (aad: Uint8Array | undefined) => void,
) {
  const crypto = createFakeCrypto({ localDID })
  const mux = createHubMux({ sourceWire: createMemorySourceWire(), hub, localDID })
  const receiveTopicID = inboxTopic({ secret: SECRET, epoch: EPOCH, memberDID: localDID })
  const created = createDirectedClient<Protocol>({
    mux,
    localDID,
    memberDID,
    sendTopicID: inboxTopic({ secret: SECRET, epoch: EPOCH, memberDID }),
    receiveTopicID,
    inbound: createInboxPath({
      key: { groupID: 'directed-test', incarnation: 3 },
      mux,
      topicID: receiveTopicID,
      unwrap: (bytes) => crypto.unwrap({ bytes }),
    }),
    runtime: createRuntime({ getRandomID: () => sessionID }),
    protocol: 'rpc',
    wrap: ({ bytes, ...opts }) => {
      onWrapAAD?.(opts?.aad)
      return crypto.wrap({ bytes, ...opts })
    },
  })
  return { ...created, mux, crypto }
}

describe('directed RPC', () => {
  test('a directed request reaches the target inbox server and returns its reply', async () => {
    const hub = new FakeHub()
    const bob = member(hub, 'bob', {
      'rpc/double': (ctx: { param: { n: number } }) => ({ n: ctx.param.n * 2 }),
    })
    const { client, dispose, mux: aliceMux } = caller(hub, 'alice', 'bob', 'session-a-b')

    const result = await client.request('rpc/double', { param: { n: 21 } })
    expect(result).toEqual({ n: 42 })

    await dispose()
    await aliceMux.dispose()
    await bob.acceptor.dispose()
    await bob.mux.dispose()
  })

  test('directed frame binds its destination topic as AAD', async () => {
    const hub = new FakeHub()
    const bobAAD: Array<Uint8Array | undefined> = []
    const bob = member(
      hub,
      'bob',
      { 'rpc/double': (ctx: { param: { n: number } }) => ({ n: ctx.param.n * 2 }) },
      undefined,
      (aad) => bobAAD.push(aad),
    )
    const aliceAAD: Array<Uint8Array | undefined> = []
    const {
      client,
      dispose,
      mux: aliceMux,
    } = caller(hub, 'alice', 'bob', 'session-a-b', (aad) => aliceAAD.push(aad))

    // The round trip must still work: binding AAD on send with no matching `expectedAAD` on
    // receive (that's Task 7) must not break routing.
    const result = await client.request('rpc/double', { param: { n: 21 } })
    expect(result).toEqual({ n: 42 })

    // Alice's request publish bound the AAD to bob's inbox topic — where it was sent.
    const bobTopicID = inboxTopic({ secret: SECRET, epoch: EPOCH, memberDID: 'bob' })
    expect(aliceAAD.length).toBeGreaterThan(0)
    for (const aad of aliceAAD) {
      expect(aad).toBeInstanceOf(Uint8Array)
      expect(decodeAppAAD(aad as Uint8Array)).toEqual({
        topicID: bobTopicID,
        intent: 'ephemeral',
      })
    }

    // Bob's reply publish bound the AAD to alice's inbox topic — where the reply was sent.
    const aliceTopicID = inboxTopic({ secret: SECRET, epoch: EPOCH, memberDID: 'alice' })
    expect(bobAAD.length).toBeGreaterThan(0)
    for (const aad of bobAAD) {
      expect(aad).toBeInstanceOf(Uint8Array)
      expect(decodeAppAAD(aad as Uint8Array)).toEqual({
        topicID: aliceTopicID,
        intent: 'ephemeral',
      })
    }

    await dispose()
    await aliceMux.dispose()
    await bob.acceptor.dispose()
    await bob.mux.dispose()
  })

  test('two callers to the same member are served independently', async () => {
    const hub = new FakeHub()
    const bob = member(hub, 'bob', {
      'rpc/double': (ctx: { param: { n: number } }) => ({ n: ctx.param.n * 2 }),
    })

    type CallerEntry = {
      mux: ReturnType<typeof createHubMux>
      client: Client<Protocol>
      dispose: () => Promise<void>
      n: number
    }
    const callers: Array<CallerEntry> = ['alice', 'carol'].map((localDID, i) => {
      const { mux, client, dispose } = caller(hub, localDID, 'bob', `session-${localDID}`)
      return { mux, client, dispose, n: (i + 1) * 10 }
    })

    const results = await Promise.all(
      callers.map((c) => c.client.request('rpc/double', { param: { n: c.n } })),
    )
    expect(results).toEqual([{ n: 20 }, { n: 40 }])

    for (const c of callers) {
      await c.dispose()
      await c.mux.dispose()
    }
    await bob.acceptor.dispose()
    await bob.mux.dispose()
  })
})

describe('directed RPC security', () => {
  const flush = (ms = 30) => new Promise((r) => setTimeout(r, ms))

  test('a frame that opens without an authenticated sender never reaches a handler', async () => {
    const hub = new FakeHub()
    const calls: Array<number> = []
    // An open that discards the sender it recovered. The hub-asserted one is NOT a fallback: a
    // lane that fell back to it would take a lying hub's word for who wrote the frame, and every
    // directed session is bound to that value.
    const bobCrypto = createFakeCrypto({ localDID: 'bob' })
    // Fault injection deliberately violates the now-narrowed GroupUnwrapResult contract.
    const senderless: GroupUnwrap = async (bytes) => {
      const result = await bobCrypto.unwrap({ bytes })
      return result.payload as unknown as GroupUnwrapResult
    }
    const bob = member(
      hub,
      'bob',
      {
        'rpc/double': (ctx: { param: { n: number } }) => {
          calls.push(ctx.param.n)
          return { n: ctx.param.n * 2 }
        },
      },
      senderless,
    )
    const { client, dispose, mux: aliceMux } = caller(hub, 'alice', 'bob', 'session-a-b')

    void client.request('rpc/double', { param: { n: 3 } }).catch(() => {})
    await flush(60)
    expect(calls).toEqual([])

    // THE CONTROL. An empty `calls` is also what a wrong topic, an unsubscribed acceptor or too
    // short a flush produce, so on its own it proves nothing about the sender check. The same
    // request against an acceptor whose open DOES recover a sender must reach the handler.
    const answering = member(hub, 'bob-answering', {
      'rpc/double': (ctx: { param: { n: number } }) => {
        calls.push(ctx.param.n)
        return { n: ctx.param.n * 2 }
      },
    })
    const second = caller(hub, 'alice-answering', 'bob-answering', 'session-a-b2')
    await second.client.request('rpc/double', { param: { n: 3 } })
    expect(calls).toEqual([3])

    await second.dispose()
    await second.mux.dispose()
    await answering.acceptor.dispose()
    await answering.mux.dispose()

    await dispose()
    await aliceMux.dispose()
    await bob.acceptor.dispose()
    await bob.mux.dispose()
  })

  test('the hub never sees directed request plaintext', async () => {
    const hub = new FakeHub()
    const bob = member(hub, 'bob', {
      'rpc/double': (ctx: { param: { n: number } }) => ({ n: ctx.param.n * 2 }),
    })
    const { client, dispose, mux: aliceMux } = caller(hub, 'alice', 'bob', 'session-a-b')

    const result = await client.request('rpc/double', { param: { n: 21 } })
    expect(result).toEqual({ n: 42 })

    // 42 and 21 must not appear as plaintext JSON on any published inbox frame.
    const onWire = hub.published.map((m) => new TextDecoder().decode(m.payload)).join('|')
    expect(onWire.includes('"n":21')).toBe(false)
    expect(onWire.includes('"n":42')).toBe(false)

    await dispose()
    await aliceMux.dispose()
    await bob.acceptor.dispose()
    await bob.mux.dispose()
  })

  test('a spliced frame from another sender is dropped, not served', async () => {
    const hub = new FakeHub()
    const calls: Array<number> = []
    const bob = member(hub, 'bob', {
      'rpc/double': (ctx: { param: { n: number } }) => {
        calls.push(ctx.param.n)
        return { n: ctx.param.n * 2 }
      },
    })
    const { client, dispose, mux: aliceMux } = caller(hub, 'alice', 'bob', 'session-a-b')
    await client.request('rpc/double', { param: { n: 1 } })
    expect(calls).toEqual([1])

    // Mallory forges a frame carrying alice's sessionID onto bob's inbox. It
    // unwraps to senderDID 'mallory' != the session's bound 'alice', so it is
    // dropped and never reaches the handler.
    const mallory = createFakeCrypto({ localDID: 'mallory' })
    const forgedFrame = JSON.stringify({
      v: 1,
      sessionID: 'session-a-b',
      seq: 99,
      kind: 'message',
      body: { header: {}, payload: { typ: 'request', rid: 'x', prc: 'rpc/double', prm: { n: 7 } } },
    })
    await hub.publish({
      // NOT 'bob': FakeHub excludes the publisher from its own topic's delivery,
      // so a self-published frame never reaches bob's drain. Model the hub
      // injecting the frame.
      senderDID: 'hub',
      topicID: inboxTopic({ secret: SECRET, epoch: EPOCH, memberDID: 'bob' }),
      payload: await mallory.wrap({ bytes: new TextEncoder().encode(forgedFrame) }),
    })
    await flush()
    expect(calls).toEqual([1]) // handler NOT invoked with n:7

    await dispose()
    await aliceMux.dispose()
    await bob.acceptor.dispose()
    await bob.mux.dispose()
  })

  test('the handler reads the MLS-recovered caller as message.payload.iss', async () => {
    const hub = new FakeHub()
    let seenIss: string | undefined | 'UNSET' = 'UNSET'
    const bob = member(hub, 'bob', {
      'rpc/double': (ctx: { param: { n: number }; message: { payload: { iss?: string } } }) => {
        seenIss = ctx.message.payload.iss
        return { n: ctx.param.n * 2 }
      },
    })
    const { client, dispose, mux: aliceMux } = caller(hub, 'alice', 'bob', 'session-a-b')

    await client.request('rpc/double', { param: { n: 21 } })
    // Attribution is symmetric with the broadcast lane: the handler sees the sender the open
    // authenticated, exactly as adaptBusHandlers injects it there.
    expect(seenIss).toBe('alice')

    await dispose()
    await aliceMux.dispose()
    await bob.acceptor.dispose()
    await bob.mux.dispose()
  })

  test('overlapping callers are each attributed their own recovered DID', async () => {
    const hub = new FakeHub()
    // The mutation-check for the iss injection: an implementation that stamped a constant, the
    // acceptor's own localDID, the first-seen sender, or a SHARED mutable "current sender" would
    // attribute both calls to one DID. Both handlers are held in flight at once (the delay forces
    // overlap), so a shared-state bug would show the last sender for both — per-frame attribution
    // must survive concurrency.
    const seen: Record<number, string | undefined> = {}
    let release: (() => void) | undefined
    const bothInFlight = new Promise<void>((resolve) => {
      let arrived = 0
      release = () => {
        if (++arrived === 2) resolve()
      }
    })
    const bob = member(hub, 'bob', {
      'rpc/double': async (ctx: {
        param: { n: number }
        message: { payload: { iss?: string } }
      }) => {
        release?.()
        await bothInFlight // neither handler records until both have entered
        seen[ctx.param.n] = ctx.message.payload.iss
        return { n: ctx.param.n * 2 }
      },
    })
    const alice = caller(hub, 'alice', 'bob', 'session-alice')
    const carol = caller(hub, 'carol', 'bob', 'session-carol')

    await Promise.all([
      alice.client.request('rpc/double', { param: { n: 1 } }),
      carol.client.request('rpc/double', { param: { n: 2 } }),
    ])
    expect(seen).toEqual({ 1: 'alice', 2: 'carol' })

    await alice.dispose()
    await alice.mux.dispose()
    await carol.dispose()
    await carol.mux.dispose()
    await bob.acceptor.dispose()
    await bob.mux.dispose()
  })

  test('a caller-forged sender header is overwritten with the MLS-recovered sender', async () => {
    // The header field the acceptor uses is caller-writable on the wire (the unsigned header schema
    // is open). This proves the acceptor OVERWRITES it: a frame that opens as alice but carries a
    // forged sender header must be attributed to alice, never the forged value.
    const hub = new FakeHub()
    let seenIss: string | undefined | 'UNSET' = 'UNSET'
    const bob = member(hub, 'bob', {
      'rpc/double': (ctx: { param: { n: number }; message: { payload: { iss?: string } } }) => {
        seenIss = ctx.message.payload.iss
        return { n: ctx.param.n * 2 }
      },
    })

    const aliceCrypto = createFakeCrypto({ localDID: 'alice' })
    const frame = encodeFrame({
      v: 1,
      sessionID: 'session-forge',
      seq: 0,
      kind: 'message',
      body: {
        // Open unsigned header (typ/alg) PLUS a forged sender marker the acceptor must overwrite.
        header: { typ: 'JWT', alg: 'none', 'kumiai/senderDID': 'evil' },
        payload: { typ: 'request', rid: 'r1', prc: 'rpc/double', prm: { n: 5 } },
      },
    })
    await hub.publish({
      senderDID: 'hub',
      topicID: inboxTopic({ secret: SECRET, epoch: EPOCH, memberDID: 'bob' }),
      payload: await aliceCrypto.wrap({ bytes: encodeDirectedPayload('rpc', frame) }),
    })
    await flush(60)
    expect(seenIss).toBe('alice')

    await bob.acceptor.dispose()
    await bob.mux.dispose()
  })

  test('a channel handler is attributed, and its stream still works through the iss wrap', async () => {
    // The directed lane is the only lane that serves channel/stream procedures, and its handler
    // context carries `writable`/`readable`. This guards that threading `iss` through the handler
    // wrap preserves those fields — a shallow-spread regression that dropped them would fail here.
    const hub = new FakeHub()
    let seenIss: string | undefined | 'UNSET' = 'UNSET'
    const bob = member(hub, 'bob', {
      'rpc/echo': async (ctx: {
        param: { expected: number }
        writable: WritableStream<{ msg: string }>
        readable: ReadableStream<{ msg: string }>
        message: { payload: { iss?: string } }
      }) => {
        seenIss = ctx.message.payload.iss
        const writer = ctx.writable.getWriter()
        const reader = ctx.readable.getReader()
        let count = 0
        try {
          while (count < ctx.param.expected) {
            const { done, value } = await reader.read()
            if (done) break
            await writer.write({ msg: `echo:${value.msg}` })
            count++
          }
        } finally {
          reader.releaseLock()
          try {
            await writer.close()
          } catch {
            // already closed if aborted
          }
          writer.releaseLock()
        }
        return { count }
      },
    })
    const { client, dispose, mux: aliceMux } = caller(hub, 'alice', 'bob', 'session-a-b')

    const channel = client.createChannel('rpc/echo', { param: { expected: 1 } })
    await channel.send({ msg: 'hi' })
    const reader = channel.readable.getReader()
    const { value } = await reader.read()
    expect(value).toEqual({ msg: 'echo:hi' }) // the stream round-trips: writable/readable survived
    reader.releaseLock()
    const result = await channel
    expect(result).toEqual({ count: 1 })
    expect(seenIss).toBe('alice') // the channel handler was attributed too

    await dispose()
    await aliceMux.dispose()
    await bob.acceptor.dispose()
    await bob.mux.dispose()
  })

  test('an async unwrap with variable latency does not reorder inbound frames', async () => {
    const hub = new FakeHub()
    const calls: Array<number> = []
    const bobCrypto = createFakeCrypto({ localDID: 'bob' })
    const bobMux = createHubMux({ sourceWire: createMemorySourceWire(), hub, localDID: 'bob' })

    // Real MLS decrypt has variable latency. Delay the *first* frame's unwrap
    // longer than the second's: if inbound processing were not serialized,
    // the second frame would win the race and dispatch before the first —
    // either double-creating a session for a still-unseen sessionID, or
    // feeding the established tunnel a frame out of wire order (dropped as
    // stale seq). Serializing onto a tail promise means the second frame's
    // unwrap cannot even *start* until the first has fully dispatched, so no
    // amount of latency skew can reorder them.
    let seen = 0
    const delayedUnwrap: GroupUnwrap = async (bytes) => {
      const index = seen++
      const delayMs = index === 0 ? 20 : 2
      await new Promise((resolve) => setTimeout(resolve, delayMs))
      return bobCrypto.unwrap({ bytes })
    }

    const bobTopic = inboxTopic({ secret: SECRET, epoch: EPOCH, memberDID: 'bob' })
    const bobAcceptor = createInboxAcceptor({
      mux: bobMux,
      localDID: 'bob',
      selfInboxTopic: bobTopic,
      inbound: createInboxPath({
        key: { groupID: 'directed-test', incarnation: 3 },
        mux: bobMux,
        topicID: bobTopic,
        unwrap: delayedUnwrap,
      }),
      resolveSendTopic: (senderDID) =>
        inboxTopic({ secret: SECRET, epoch: EPOCH, memberDID: senderDID }),
      protocol,
      protocolName: 'rpc',
      handlers: {
        'rpc/double': (ctx: { param: { n: number } }) => {
          calls.push(ctx.param.n)
          return { n: ctx.param.n * 2 }
        },
      } as unknown as Handlers,
      wrap: bobCrypto.wrap,
    })

    const { client, dispose, mux: aliceMux } = caller(hub, 'alice', 'bob', 'session-a-b')

    // Fire both requests on the same session without awaiting the first, so
    // both frames land on bob's inbox back-to-back and race at the unwrap
    // layer (the first frame is the slow one).
    const [first, second] = await Promise.all([
      client.request('rpc/double', { param: { n: 5 } }),
      client.request('rpc/double', { param: { n: 9 } }),
    ])
    expect(first).toEqual({ n: 10 })
    expect(second).toEqual({ n: 18 })
    expect(calls).toEqual([5, 9]) // handler invoked in wire order, not unwrap-completion order

    await dispose()
    await aliceMux.dispose()
    await bobAcceptor.dispose()
    await bobMux.dispose()
  })
})

test('directed invocation metadata is per frame across a surviving session', async () => {
  const hub = new FakeHub()
  const muxA = createHubMux({ sourceWire: createMemorySourceWire(), hub, localDID: 'alice' })
  const muxB = createHubMux({ sourceWire: createMemorySourceWire(), hub, localDID: 'bob' })
  const a = createFakeCrypto({ localDID: 'alice', epoch: 4 })
  const b = createFakeCrypto({ localDID: 'bob', epoch: 4, retainedEpochs: 16 })
  for (const epoch of [5, 6, 7, 9]) b.setEpoch(epoch)
  const aReceiver = createFakeCrypto({ localDID: 'alice', epoch: 9 })
  const key = { groupID: 'directed-metadata', incarnation: 3 }
  const seen: Array<{
    epoch: number
    incarnation: number
    message: { payload: { iss?: string } }
  }> = []
  const release = defer<void>()
  const entered = defer<void>()
  const metadataProtocol = {
    changed: { type: 'event', data: { type: 'object' } },
    ping: { type: 'request', param: { type: 'object' }, result: { type: 'number' } },
    stream: {
      type: 'stream',
      param: { type: 'object' },
      receive: { type: 'number' },
      result: { type: 'number' },
    },
    channel: {
      type: 'channel',
      param: { type: 'object' },
      send: { type: 'number' },
      receive: { type: 'number' },
      result: { type: 'number' },
    },
  } as const
  const receiveTopicID = 'alice-inbox'
  const sendTopicID = 'bob-inbox'
  const acceptor = createInboxAcceptor({
    mux: muxB,
    localDID: 'bob',
    selfInboxTopic: sendTopicID,
    inbound: createInboxPath({
      key,
      mux: muxB,
      topicID: sendTopicID,
      unwrap: (bytes) => b.unwrap({ bytes }),
    }),
    resolveSendTopic: () => receiveTopicID,
    protocolName: 'metadata',
    protocol: metadataProtocol,
    handlers: {
      changed: (context) => {
        seen.push(context as never)
      },
      ping: (context) => {
        seen.push(context as never)
        return 42
      },
      stream: async (context) => {
        seen.push(context as never)
        entered.resolve()
        await release.promise
        expect(context).toMatchObject({ epoch: 5, incarnation: 3 })
        const writer = context.writable.getWriter()
        await writer.write(5)
        await writer.close()
        return 5
      },
      channel: async (context) => {
        seen.push(context as never)
        const writer = context.writable.getWriter()
        const reader = context.readable.getReader()
        const { value } = await reader.read()
        reader.releaseLock()
        expect(context).toMatchObject({ epoch: 6, incarnation: 3 })
        if (value !== undefined) await writer.write(value)
        await writer.close()
        return 6
      },
    },
    wrap: b.wrap,
  })
  const client = createDirectedClient<typeof metadataProtocol>({
    mux: muxA,
    localDID: 'alice',
    memberDID: 'bob',
    sendTopicID,
    receiveTopicID,
    inbound: createInboxPath({
      key,
      mux: muxA,
      topicID: receiveTopicID,
      unwrap: (bytes) => aReceiver.unwrap({ bytes }),
    }),
    protocol: 'metadata',
    wrap: a.wrap,
  })
  const header = {
    typ: 'JWT',
    alg: 'none',
    'kumiai/epoch': 99,
    'kumiai/incarnation': 99,
    'kumiai/senderDID': 'forged',
  } as const
  try {
    await client.client.sendEvent('changed', { data: {}, header })
    await vi.waitFor(() => expect(seen).toHaveLength(1))
    expect(seen[0]).toMatchObject({
      epoch: 4,
      incarnation: 3,
      message: { payload: { iss: 'alice' } },
    })
    a.setEpoch(5)
    const stream = client.client.createStream('stream', { param: {}, header })
    await entered.promise
    a.setEpoch(6)
    expect(await client.client.request('ping', { param: {}, header })).toBe(42)
    expect(seen[2]).toMatchObject({ epoch: 6, incarnation: 3 })
    release.resolve()
    const values: Array<number> = []
    for await (const value of stream.readable) values.push(value)
    expect(await stream).toBe(5)
    expect(values).toEqual([5])
    const channel = client.client.createChannel('channel', { param: {}, header })
    await vi.waitFor(() => expect(seen).toHaveLength(4))
    a.setEpoch(7)
    await channel.send(6)
    const replies: Array<number> = []
    for await (const value of channel.readable) replies.push(value)
    expect(await channel).toBe(6)
    expect(replies).toEqual([6])
    expect(await client.client.request('ping', { param: {}, header })).toBe(42)
    expect(seen[4]).toMatchObject({ epoch: 7, incarnation: 3 })
    for (const context of seen) {
      expect(context.message.payload.iss).toBe('alice')
      expect(context).not.toHaveProperty('frame')
      expect(context).not.toHaveProperty('idempotencyKey')
      expect(context).not.toHaveProperty('tx')
    }
  } finally {
    release.resolve()
    await client.dispose()
    await acceptor.dispose()
    muxA.dispose()
    muxB.dispose()
  }
})
