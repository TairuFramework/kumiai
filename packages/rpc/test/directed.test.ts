import type { Client } from '@enkaku/client'
import type { ProtocolDefinition } from '@enkaku/protocol'
import type { ProcedureHandlers } from '@enkaku/server'
import { encodeFrame } from '@kumiai/hub-tunnel'
import { FakeHub } from '@kumiai/rpc-testing'
import { createRuntime } from '@sozai/runtime'
import { describe, expect, test, vi } from 'vitest'

import { decodeAppAAD } from '../src/app-aad.js'
import type { GroupUnwrapResult } from '../src/crypto.js'
import {
  createDirectedClient,
  createInboxAcceptor,
  createInboxPath,
  createUnroutedTagResponder,
  type OpenedInbound,
} from '../src/directed.js'
import { encodeDirectedPayload } from '../src/directed-tag.js'
import { createHubMux, type HubMux } from '../src/hub-mux.js'
import { inboxTopic } from '../src/topic.js'
import { createFakeCrypto } from './fixtures/fake-crypto.js'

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

type MemberParams = {
  hub: FakeHub
  localDID: string
  handlers: Record<string, unknown>
  unwrap?: GroupUnwrap
  onWrapAAD?: (aad: Uint8Array | undefined) => void
}

function member({ hub, localDID, handlers, unwrap, onWrapAAD }: MemberParams) {
  const crypto = createFakeCrypto({ localDID })
  const mux = createHubMux({ hub, localDID })
  mux.start()
  const topicID = inboxTopic({ secret: SECRET, epoch: EPOCH, memberDID: localDID })
  const acceptor = createInboxAcceptor({
    mux,
    localDID,
    selfInboxTopic: topicID,
    inbound: createInboxPath({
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

type CallerParams = {
  hub: FakeHub
  localDID: string
  memberDID: string
  sessionID: string
  onWrapAAD?: (aad: Uint8Array | undefined) => void
}

function caller({ hub, localDID, memberDID, sessionID, onWrapAAD }: CallerParams) {
  const crypto = createFakeCrypto({ localDID })
  const mux = createHubMux({ hub, localDID })
  mux.start()
  const receiveTopicID = inboxTopic({ secret: SECRET, epoch: EPOCH, memberDID: localDID })
  const created = createDirectedClient<Protocol>({
    mux,
    localDID,
    memberDID,
    sendTopicID: inboxTopic({ secret: SECRET, epoch: EPOCH, memberDID }),
    receiveTopicID,
    inbound: createInboxPath({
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
    const bob = member({
      hub,
      localDID: 'bob',
      handlers: {
        'rpc/double': (ctx: { param: { n: number } }) => ({ n: ctx.param.n * 2 }),
      },
    })
    const {
      client,
      dispose,
      mux: aliceMux,
    } = caller({ hub, localDID: 'alice', memberDID: 'bob', sessionID: 'session-a-b' })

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
    const bob = member({
      hub,
      localDID: 'bob',
      handlers: { 'rpc/double': (ctx: { param: { n: number } }) => ({ n: ctx.param.n * 2 }) },
      onWrapAAD: (aad) => bobAAD.push(aad),
    })
    const aliceAAD: Array<Uint8Array | undefined> = []
    const {
      client,
      dispose,
      mux: aliceMux,
    } = caller({
      hub,
      localDID: 'alice',
      memberDID: 'bob',
      sessionID: 'session-a-b',
      onWrapAAD: (aad) => aliceAAD.push(aad),
    })

    const result = await client.request('rpc/double', { param: { n: 21 } })
    expect(result).toEqual({ n: 42 })

    const bobTopicID = inboxTopic({ secret: SECRET, epoch: EPOCH, memberDID: 'bob' })
    expect(aliceAAD.length).toBeGreaterThan(0)
    for (const aad of aliceAAD) {
      expect(aad).toBeInstanceOf(Uint8Array)
      expect(decodeAppAAD(aad as Uint8Array)).toEqual({
        topicID: bobTopicID,
        intent: 'ephemeral',
      })
    }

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
    const bob = member({
      hub,
      localDID: 'bob',
      handlers: {
        'rpc/double': (ctx: { param: { n: number } }) => ({ n: ctx.param.n * 2 }),
      },
    })

    type CallerEntry = {
      mux: HubMux
      client: Client<Protocol>
      dispose: () => Promise<void>
      n: number
    }
    const callers: Array<CallerEntry> = ['alice', 'carol'].map((localDID, i) => {
      const { mux, client, dispose } = caller({
        hub,
        localDID,
        memberDID: 'bob',
        sessionID: `session-${localDID}`,
      })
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
    const bobCrypto = createFakeCrypto({ localDID: 'bob' })
    const senderless: GroupUnwrap = async (bytes) => {
      const result = await bobCrypto.unwrap({ bytes })
      return result.payload as unknown as GroupUnwrapResult
    }
    const bob = member({
      hub,
      localDID: 'bob',
      handlers: {
        'rpc/double': (ctx: { param: { n: number } }) => {
          calls.push(ctx.param.n)
          return { n: ctx.param.n * 2 }
        },
      },
      unwrap: senderless,
    })
    const {
      client,
      dispose,
      mux: aliceMux,
    } = caller({ hub, localDID: 'alice', memberDID: 'bob', sessionID: 'session-a-b' })

    void client.request('rpc/double', { param: { n: 3 } }).catch(() => {})
    await flush(60)
    expect(calls).toEqual([])

    const answering = member({
      hub,
      localDID: 'bob-answering',
      handlers: {
        'rpc/double': (ctx: { param: { n: number } }) => {
          calls.push(ctx.param.n)
          return { n: ctx.param.n * 2 }
        },
      },
    })
    const second = caller({
      hub,
      localDID: 'alice-answering',
      memberDID: 'bob-answering',
      sessionID: 'session-a-b2',
    })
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
    const bob = member({
      hub,
      localDID: 'bob',
      handlers: {
        'rpc/double': (ctx: { param: { n: number } }) => ({ n: ctx.param.n * 2 }),
      },
    })
    const {
      client,
      dispose,
      mux: aliceMux,
    } = caller({ hub, localDID: 'alice', memberDID: 'bob', sessionID: 'session-a-b' })

    const result = await client.request('rpc/double', { param: { n: 21 } })
    expect(result).toEqual({ n: 42 })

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
    const bob = member({
      hub,
      localDID: 'bob',
      handlers: {
        'rpc/double': (ctx: { param: { n: number } }) => {
          calls.push(ctx.param.n)
          return { n: ctx.param.n * 2 }
        },
      },
    })
    const {
      client,
      dispose,
      mux: aliceMux,
    } = caller({ hub, localDID: 'alice', memberDID: 'bob', sessionID: 'session-a-b' })
    await client.request('rpc/double', { param: { n: 1 } })
    expect(calls).toEqual([1])

    const mallory = createFakeCrypto({ localDID: 'mallory' })
    const forgedFrame = JSON.stringify({
      v: 1,
      sessionID: 'session-a-b',
      seq: 99,
      kind: 'message',
      body: { header: {}, payload: { typ: 'request', rid: 'x', prc: 'rpc/double', prm: { n: 7 } } },
    })
    await hub.publish({
      senderDID: 'hub',
      topicID: inboxTopic({ secret: SECRET, epoch: EPOCH, memberDID: 'bob' }),
      payload: await mallory.wrap({ bytes: new TextEncoder().encode(forgedFrame) }),
    })
    await flush()
    expect(calls).toEqual([1])

    await dispose()
    await aliceMux.dispose()
    await bob.acceptor.dispose()
    await bob.mux.dispose()
  })

  test('the handler reads the MLS-recovered caller as message.payload.iss', async () => {
    const hub = new FakeHub()
    let seenIss: string | undefined | 'UNSET' = 'UNSET'
    const bob = member({
      hub,
      localDID: 'bob',
      handlers: {
        'rpc/double': (ctx: { param: { n: number }; message: { payload: { iss?: string } } }) => {
          seenIss = ctx.message.payload.iss
          return { n: ctx.param.n * 2 }
        },
      },
    })
    const {
      client,
      dispose,
      mux: aliceMux,
    } = caller({ hub, localDID: 'alice', memberDID: 'bob', sessionID: 'session-a-b' })

    await client.request('rpc/double', { param: { n: 21 } })
    expect(seenIss).toBe('alice')

    await dispose()
    await aliceMux.dispose()
    await bob.acceptor.dispose()
    await bob.mux.dispose()
  })

  test('overlapping callers are each attributed their own recovered DID', async () => {
    const hub = new FakeHub()
    const seen: Record<number, string | undefined> = {}
    let release: (() => void) | undefined
    const bothInFlight = new Promise<void>((resolve) => {
      let arrived = 0
      release = () => {
        if (++arrived === 2) resolve()
      }
    })
    const bob = member({
      hub,
      localDID: 'bob',
      handlers: {
        'rpc/double': async (ctx: {
          param: { n: number }
          message: { payload: { iss?: string } }
        }) => {
          release?.()
          await bothInFlight
          seen[ctx.param.n] = ctx.message.payload.iss
          return { n: ctx.param.n * 2 }
        },
      },
    })
    const alice = caller({ hub, localDID: 'alice', memberDID: 'bob', sessionID: 'session-alice' })
    const carol = caller({ hub, localDID: 'carol', memberDID: 'bob', sessionID: 'session-carol' })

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
    const hub = new FakeHub()
    let seenIss: string | undefined | 'UNSET' = 'UNSET'
    const bob = member({
      hub,
      localDID: 'bob',
      handlers: {
        'rpc/double': (ctx: { param: { n: number }; message: { payload: { iss?: string } } }) => {
          seenIss = ctx.message.payload.iss
          return { n: ctx.param.n * 2 }
        },
      },
    })

    const aliceCrypto = createFakeCrypto({ localDID: 'alice' })
    const frame = encodeFrame({
      v: 1,
      sessionID: 'session-forge',
      seq: 0,
      kind: 'message',
      body: {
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
    const hub = new FakeHub()
    let seenIss: string | undefined | 'UNSET' = 'UNSET'
    const bob = member({
      hub,
      localDID: 'bob',
      handlers: {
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
            } catch {}
            writer.releaseLock()
          }
          return { count }
        },
      },
    })
    const {
      client,
      dispose,
      mux: aliceMux,
    } = caller({ hub, localDID: 'alice', memberDID: 'bob', sessionID: 'session-a-b' })

    const channel = client.createChannel('rpc/echo', { param: { expected: 1 } })
    await channel.send({ msg: 'hi' })
    const reader = channel.readable.getReader()
    const { value } = await reader.read()
    expect(value).toEqual({ msg: 'echo:hi' })
    reader.releaseLock()
    const result = await channel
    expect(result).toEqual({ count: 1 })
    expect(seenIss).toBe('alice')

    await dispose()
    await aliceMux.dispose()
    await bob.acceptor.dispose()
    await bob.mux.dispose()
  })

  test('an async unwrap with variable latency does not reorder inbound frames', async () => {
    const hub = new FakeHub()
    const calls: Array<number> = []
    const bobCrypto = createFakeCrypto({ localDID: 'bob' })
    const bobMux = createHubMux({ hub, localDID: 'bob' })
    bobMux.start()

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
      inbound: createInboxPath({ mux: bobMux, topicID: bobTopic, unwrap: delayedUnwrap }),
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

    const {
      client,
      dispose,
      mux: aliceMux,
    } = caller({ hub, localDID: 'alice', memberDID: 'bob', sessionID: 'session-a-b' })

    const [first, second] = await Promise.all([
      client.request('rpc/double', { param: { n: 5 } }),
      client.request('rpc/double', { param: { n: 9 } }),
    ])
    expect(first).toEqual({ n: 10 })
    expect(second).toEqual({ n: 18 })
    expect(calls).toEqual([5, 9])

    await dispose()
    await aliceMux.dispose()
    await bobAcceptor.dispose()
    await bobMux.dispose()
  })
})

test('directed requests and delayed acceptor replies forward the complete sealed frame', async () => {
  const mux = createHubMux({ hub: new FakeHub(), localDID: 'alice' })
  mux.start()
  const published: Array<{ topicID: string; payload: Uint8Array; node?: string }> = []
  const publish = mux.mailbox.publish
  mux.mailbox.publish = async (frame) => {
    published.push(frame)
    return { sequenceID: '1' }
  }
  const crypto = createFakeCrypto({ localDID: 'alice' })
  const sealed = { topicID: 'final:inbox', payload: new Uint8Array([7]), node: 'parent' }
  const recipients: Array<string> = []
  const client = createDirectedClient<Protocol>({
    mux,
    localDID: 'alice',
    memberDID: 'bob',
    sendTopicID: 'old:inbox',
    receiveTopicID: 'alice:inbox',
    inbound: () => () => {},
    wrap: crypto.wrap,
    protocol: 'rpc',
    seal: async ({ recipientDID }) => {
      recipients.push(recipientDID)
      return sealed
    },
  })
  let deliver: ((message: OpenedInbound) => void) | undefined
  let release: (() => void) | undefined
  let entered: (() => void) | undefined
  const handlerEntered = new Promise<void>((resolve) => {
    entered = resolve
  })
  const delayed = new Promise<void>((resolve) => {
    release = resolve
  })
  const acceptor = createInboxAcceptor({
    mux,
    localDID: 'alice',
    selfInboxTopic: 'alice:inbox',
    inbound: (listener) => {
      deliver = listener
      return () => {}
    },
    resolveSendTopic: () => 'old:reply',
    protocol,
    protocolName: 'rpc',
    handlers: {
      'rpc/double': async () => {
        entered?.()
        await delayed
        return {}
      },
      'rpc/echo': async () => ({ count: 0 }),
    },
    wrap: crypto.wrap,
    seal: async ({ recipientDID }) => {
      recipients.push(recipientDID)
      return { ...sealed, node: 'child' }
    },
  })
  try {
    const request = client.client.request('rpc/double', {
      param: {},
      signal: AbortSignal.timeout(10_000),
    })
    void request.catch(() => {})
    await vi.waitFor(() => expect(published[0]).toMatchObject(sealed))
    deliver?.({
      sequenceID: '1',
      senderDID: 'bob',
      topicID: 'alice:inbox',
      protocol: 'rpc',
      payload: encodeFrame({
        v: 1,
        sessionID: 'test',
        seq: 0,
        kind: 'message',
        body: {
          header: { typ: 'JWT', alg: 'none' },
          payload: { typ: 'request', rid: 'r1', prc: 'rpc/double', prm: {} },
        },
      }),
    })
    await handlerEntered
    expect(published).toHaveLength(1)
    release?.()
    await vi.waitFor(() => expect(published[1]).toMatchObject({ ...sealed, node: 'child' }))
    expect(recipients).toEqual(['bob', 'bob'])
  } finally {
    release?.()
    await client.dispose()
    await acceptor.dispose()
    mux.mailbox.publish = publish
    await mux.dispose()
  }
})

test('unrouted replies preserve sealing nodes after asynchronous preparation', async () => {
  const mux = createHubMux({ hub: new FakeHub(), localDID: 'alice' })
  mux.start()
  const sealed = { topicID: 'final:bob', payload: new Uint8Array([1]), node: 'parent' }
  let deliver: ((message: OpenedInbound) => void) | undefined
  let sent: unknown
  mux.mailbox.publish = async (frame) => {
    sent = frame
    return { sequenceID: '1' }
  }
  const responder = createUnroutedTagResponder({
    mux,
    localDID: 'alice',
    inbound: (listener) => {
      deliver = listener
      return () => {}
    },
    isRegistered: () => false,
    sealReply: async (recipientDID) => {
      expect(recipientDID).toBe('bob')
      await Promise.resolve()
      return sealed
    },
  })
  try {
    deliver?.({
      sequenceID: '1',
      topicID: 'alice:inbox',
      senderDID: 'bob',
      protocol: 'missing',
      payload: encodeFrame({
        v: 1,
        seq: 0,
        sessionID: 'test',
        kind: 'message',
        body: { header: {}, payload: { typ: 'request', rid: 'r1', prc: 'double', prm: {} } },
      }),
    })
    await vi.waitFor(() => expect(sent).toEqual({ senderDID: 'alice', ...sealed }))
  } finally {
    responder.dispose()
    await mux.dispose()
  }
})
