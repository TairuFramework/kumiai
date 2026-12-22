import type { ProcedureHandlers } from '@enkaku/server'
import type { HubProtocol, HubStore, StoredMessage } from '@kumiai/hub-protocol'
import { reset, setup } from '@sozai/log'
import { describe, expect, onTestFinished, test } from 'vitest'

import { createHandlers } from '../src/handlers.js'
import { createMemoryStore } from '../src/memoryStore.js'
import { HubClientRegistry } from '../src/registry.js'

const DID = 'did:key:receiver'
const TOPIC = 'topic-window'

type Frame = { sequenceID: string; payload: string }

function ackFeed() {
  let controller!: ReadableStreamDefaultController<{ ack: Array<string> }>
  const readable = new ReadableStream<{ ack: Array<string> }>({
    start(c) {
      controller = c
    },
  })
  return { readable, ack: (ids: Array<string>) => controller.enqueue({ ack: ids }) }
}

function open(params: {
  handlers: ProcedureHandlers<HubProtocol>
  acks: ReadableStream<{ ack: Array<string> }>
  written: Array<Frame>
}) {
  const controller = new AbortController()
  const done = params.handlers['hub/v1/receive']({
    message: {
      header: {},
      payload: { typ: 'channel', prc: 'hub/v1/receive', rid: '1', iss: DID },
    },
    param: {},
    signal: controller.signal,
    writable: new WritableStream<Frame>({
      write(chunk) {
        params.written.push(chunk)
      },
    }),
    readable: params.acks,
  } as never) as Promise<void>
  return { controller, done }
}

type SeedParams = {
  store: HubStore
  count: number
  bytes?: number
}

async function seed({ store, count, bytes = 1 }: SeedParams): Promise<Array<string>> {
  await store.subscribe({ subscriberDID: DID, topicID: TOPIC })
  const ids: Array<string> = []
  for (let i = 0; i < count; i++) {
    const { sequenceID } = await store.publish({
      senderDID: 'did:key:sender',
      topicID: TOPIC,
      payload: new Uint8Array(bytes),
    })
    ids.push(sequenceID)
  }
  return ids
}

const settle = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error('condition not met in time')
    await settle(5)
  }
}

describe('hub/v1/receive ack window', () => {
  test('the drain stops at the frame window and resumes as acks arrive', async () => {
    const store = createMemoryStore()
    const ids = await seed({ store, count: 300 })
    const handlers = createHandlers({
      authorize: () => true,
      serverDID: 'did:key:hub',
      registry: new HubClientRegistry(),
      store,
      receiveWindow: 64,
    })
    const feed = ackFeed()
    const written: Array<Frame> = []
    const { controller, done } = open({ handlers, acks: feed.readable, written })

    await settle()
    expect(written).toHaveLength(64)

    feed.ack(ids.slice(0, 10))
    await until(() => written.length === 74)
    await settle()
    expect(written).toHaveLength(74)

    controller.abort()
    await done
  })

  test('the drain stops at the byte budget, but always lets one frame through', async () => {
    const store = createMemoryStore()
    const ids = await seed({ store, count: 10, bytes: 3000 })
    const handlers = createHandlers({
      authorize: () => true,
      serverDID: 'did:key:hub',
      registry: new HubClientRegistry(),
      store,
      receiveWindowBytes: 10_000,
    })
    const feed = ackFeed()
    const written: Array<Frame> = []
    const { controller, done } = open({ handlers, acks: feed.readable, written })

    await settle()
    expect(written).toHaveLength(2)

    feed.ack(ids.slice(0, 2))
    await until(() => written.length === 4)
    controller.abort()
    await done

    const big = createMemoryStore()
    await seed({ store: big, count: 2, bytes: 30_000 })
    const bigWritten: Array<Frame> = []
    const bigRun = open({
      handlers: createHandlers({
        authorize: () => true,
        serverDID: 'did:key:hub',
        registry: new HubClientRegistry(),
        store: big,
        receiveWindowBytes: 10_000,
      }),
      acks: ackFeed().readable,
      written: bigWritten,
    })
    await settle()
    expect(bigWritten).toHaveLength(1)
    bigRun.controller.abort()
    await bigRun.done
  })

  test('batched acks (10 at a time) drain a backlog many times the window, in order', async () => {
    const store = createMemoryStore()
    const ids = await seed({ store, count: 600 })
    const handlers = createHandlers({
      authorize: () => true,
      serverDID: 'did:key:hub',
      registry: new HubClientRegistry(),
      store,
      receiveWindow: 32,
    })
    const feed = ackFeed()
    const written: Array<Frame> = []
    const { controller, done } = open({ handlers, acks: feed.readable, written })

    let acked = 0
    await until(async () => {
      while (written.length - acked >= 10) {
        feed.ack(written.slice(acked, acked + 10).map((f) => f.sequenceID))
        acked += 10
      }
      return acked === 600
    }, 5000)
    await until(async () => (await store.fetch({ recipientDID: DID })).messages.length === 0)

    expect(written.map((f) => f.sequenceID)).toEqual(ids)
    controller.abort()
    await done
  })

  test('an ack releases every frame written before it (frames the client never acks do not hold the window)', async () => {
    const store = createMemoryStore()
    const ids = await seed({ store, count: 200 })
    const handlers = createHandlers({
      authorize: () => true,
      serverDID: 'did:key:hub',
      registry: new HubClientRegistry(),
      store,
      receiveWindow: 64,
    })
    const feed = ackFeed()
    const written: Array<Frame> = []
    const { controller, done } = open({ handlers, acks: feed.readable, written })

    await settle()
    expect(written).toHaveLength(64)
    feed.ack([ids[63] as string])
    await until(() => written.length === 128)
    await settle()
    expect(written).toHaveLength(128)
    expect((await store.fetch({ recipientDID: DID, limit: 500 })).messages).toHaveLength(199)

    controller.abort()
    await done
  })

  test('frames a live client never acks (no sink claims them) cannot livelock the channel', async () => {
    const store = createMemoryStore()
    await store.subscribe({ subscriberDID: DID, topicID: TOPIC })
    await store.subscribe({ subscriberDID: DID, topicID: 'unclaimed' })
    const claimed: Array<string> = []
    for (let i = 0; i < 50; i++) {
      for (let k = 0; k < 3; k++) {
        await store.publish({
          senderDID: 'did:key:sender',
          topicID: 'unclaimed',
          payload: new Uint8Array(1),
          retain: 'log',
        })
      }
      const { sequenceID } = await store.publish({
        senderDID: 'did:key:sender',
        topicID: TOPIC,
        payload: new Uint8Array(1),
      })
      claimed.push(sequenceID)
    }
    const handlers = createHandlers({
      authorize: () => true,
      serverDID: 'did:key:hub',
      registry: new HubClientRegistry(),
      store,
      receiveWindow: 8,
    })
    const feed = ackFeed()
    const written: Array<Frame & { topicID: string }> = []
    const { controller, done } = open({
      handlers,
      acks: feed.readable,
      written: written as Array<Frame>,
    })

    let seen = 0
    await until(() => {
      for (; seen < written.length; seen++) {
        const frame = written[seen]
        if (frame?.topicID === TOPIC) feed.ack([frame.sequenceID])
      }
      return written.length === 200
    })
    await until(async () => {
      const left = (await store.fetch({ recipientDID: DID, limit: 500 })).messages
      return left.every((m) => m.topicID === 'unclaimed') && left.length === 150
    })
    controller.abort()
    await done
  })

  test('a full window with no ack at all stops counting after the ack timeout and the drain goes on', async () => {
    const warnings: Array<{
      category: ReadonlyArray<string>
      level: string
      message: string
      properties: Record<string, unknown>
    }> = []
    setup({
      sinks: {
        capture: (record) => {
          warnings.push({
            category: record.category,
            level: record.level,
            message: record.message.join(''),
            properties: record.properties,
          })
        },
      },
      loggers: [
        { category: ['logtape', 'meta'], lowestLevel: 'error', sinks: [] },
        { category: ['kumiai'], lowestLevel: 'warning', sinks: ['capture'] },
      ],
    })
    onTestFinished(() => reset())
    const store = createMemoryStore()
    const ids = await seed({ store, count: 20 })
    const registry = new HubClientRegistry()
    const handlers = createHandlers({
      authorize: () => true,
      serverDID: 'did:key:hub',
      registry,
      store,
      receiveWindow: 5,
      receiveAckTimeout: 100,
    })
    const feed = ackFeed()
    const written: Array<Frame> = []
    const { controller, done } = open({ handlers, acks: feed.readable, written })
    onTestFinished(async () => {
      controller.abort()
      await done
    })

    await settle(50)
    expect(written).toHaveLength(5)
    expect(warnings).toEqual([])
    await until(() => written.length === 10)
    expect(warnings).toEqual([
      {
        category: ['kumiai', 'hub-server', 'receive'],
        level: 'warning',
        message:
          'receive ack timeout for did:key:receiver: released 5 frames (1430 bytes) after 100 ms',
        properties: { recipientDID: DID, frames: 5, bytes: 1430, timeoutMs: 100 },
      },
    ])
    expect(registry.isWriterBound(DID)).toBe(true)
    feed.ack(ids.slice(5, 10))
    await until(() => written.length === 15)
    expect(written.map((f) => f.sequenceID)).toEqual(ids.slice(0, 15))
    expect((await store.fetch({ recipientDID: DID, limit: 500 })).messages).toHaveLength(15)
    controller.abort()
    await done
  })

  test('acks that keep arriving keep resetting the ack timeout', async () => {
    const store = createMemoryStore()
    const ids = await seed({ store, count: 40 })
    const handlers = createHandlers({
      authorize: () => true,
      serverDID: 'did:key:hub',
      registry: new HubClientRegistry(),
      store,
      receiveWindow: 4,
      receiveAckTimeout: 80,
    })
    const feed = ackFeed()
    const written: Array<Frame> = []
    const { controller, done } = open({ handlers, acks: feed.readable, written })

    for (let i = 0; i < 8; i++) {
      await settle(50)
      feed.ack([ids[i] as string])
    }
    await settle(10)
    expect(written).toHaveLength(12)
    controller.abort()
    await done
  })

  test('live frames also wait for window room, then flow in order', async () => {
    const store = createMemoryStore()
    await store.subscribe({ subscriberDID: DID, topicID: TOPIC })
    const registry = new HubClientRegistry()
    const handlers = createHandlers({
      authorize: () => true,
      serverDID: 'did:key:hub',
      registry,
      store,
      receiveWindow: 4,
    })
    const feed = ackFeed()
    const written: Array<Frame> = []
    const { controller, done } = open({ handlers, acks: feed.readable, written })
    await settle()

    const live: Array<string> = []
    for (let i = 0; i < 10; i++) {
      const message: StoredMessage = {
        sequenceID: String(i + 1).padStart(12, '0'),
        senderDID: 'did:key:sender',
        topicID: TOPIC,
        payload: new Uint8Array([1]),
      }
      live.push(message.sequenceID)
      registry.getClient(DID)?.sendMessage?.(message)
    }
    await settle()
    expect(written).toHaveLength(4)

    feed.ack(live.slice(0, 4))
    await until(() => written.length === 8)
    feed.ack(live.slice(4, 8))
    await until(() => written.length === 10)
    expect(written.map((f) => f.sequenceID)).toEqual(live)
    expect(registry.isWriterBound(DID)).toBe(true)
    controller.abort()
    await done
  })

  test('acks during the drain land (the ack loop runs from connect, not after the drain)', async () => {
    const store = createMemoryStore()
    const ids = await seed({ store, count: 100 })
    const handlers = createHandlers({
      serverDID: 'did:key:hub',
      registry: new HubClientRegistry(),
      store,
      receiveWindow: 10,
    })
    const feed = ackFeed()
    const written: Array<Frame> = []
    const { controller, done } = open({ handlers, acks: feed.readable, written })
    await settle()
    feed.ack(ids.slice(0, 10))
    await until(async () => (await store.fetch({ recipientDID: DID })).messages.length === 90)
    controller.abort()
    await done
  })
})

test('transition bytes consume the receive window', async () => {
  const store = createMemoryStore()
  await store.subscribe({ subscriberDID: DID, topicID: TOPIC })
  const registry = new HubClientRegistry()
  const written: Array<Frame> = []
  const feed = ackFeed()
  const run = open({
    handlers: createHandlers({
      authorize: () => true,
      serverDID: 'did:key:hub',
      registry,
      store,
      receiveWindowBytes: 5000,
    }),
    acks: feed.readable,
    written,
  })
  try {
    await until(() => registry.isWriterBound(DID))
    for (let i = 1; i <= 3; i++) {
      const message: StoredMessage = {
        sequenceID: String(i).padStart(12, '0'),
        senderDID: 'did:key:sender',
        topicID: TOPIC,
        payload: new Uint8Array([1]),
        transition: {
          rotation: new Uint8Array(1200),
          handover: new Uint8Array(1200),
          delegation: new Uint8Array(1200),
        },
      }
      registry.getClient(DID)?.sendMessage?.(message)
    }
    await until(() => written.length > 0)
    await settle()
    expect(written).toHaveLength(1)
    const first = written[0]
    if (first == null) throw new Error('Missing frame')
    feed.ack([first.sequenceID])
    await until(() => written.length >= 2)
    await settle()
    expect(written).toHaveLength(2)
  } finally {
    run.controller.abort()
    await run.done
  }
})
