import { setImmediate } from 'node:timers/promises'
import type { ProcedureHandlers } from '@enkaku/server'
import type {
  FetchParams,
  FetchResult,
  HubProtocol,
  HubStore,
  StoredMessage,
} from '@kumiai/hub-protocol'
import { HUB_ERROR_CODES } from '@kumiai/hub-protocol'
import { toB64 } from '@sozai/codec'
import { describe, expect, onTestFinished, test, vi } from 'vitest'

import type { AuthorizeRequest } from '../src/authorize.js'
import { createHandlers } from '../src/handlers.js'
import { createMemoryStore } from '../src/memoryStore.js'
import { HubClientRegistry } from '../src/registry.js'

type AuthorizeRequestAction = AuthorizeRequest['action']

const DID = 'did:key:receiver'

function receiveCtx(params: {
  did?: string
  after?: string
  acks: ReadableStream<{ ack: Array<string> }>
  signal?: AbortSignal
  writable: WritableStream<StoredMessage>
}) {
  return {
    message: {
      header: {},
      payload: { typ: 'channel', prc: 'hub/v1/receive', rid: '1', iss: params.did ?? DID },
    },
    param: params.after != null ? { after: params.after } : {},
    signal: params.signal ?? new AbortController().signal,
    writable: params.writable,
    readable: params.acks,
  } as never
}

function collectingWritable(sink: Array<unknown>): WritableStream {
  return new WritableStream({
    write(chunk) {
      sink.push(chunk)
    },
  })
}

function ackStream(acks: Array<{ ack: Array<string> }>): ReadableStream<{ ack: Array<string> }> {
  return new ReadableStream({
    start(controller) {
      for (const ack of acks) controller.enqueue(ack)
      controller.close()
    },
  })
}

describe('hub/v1/receive connect gate', () => {
  test('a receive deny rejects the channel and registers no state', async () => {
    const store = createMemoryStore()
    const registry = new HubClientRegistry()
    const handlers = createHandlers({
      serverDID: 'did:key:hub',
      registry,
      store,
      authorize: (req) => req.action !== 'receive',
    })

    const written: Array<unknown> = []
    await expect(
      handlers['hub/v1/receive'](
        receiveCtx({ acks: ackStream([]), writable: collectingWritable(written) }),
      ),
    ).rejects.toMatchObject({ code: HUB_ERROR_CODES.authorizationDenied })

    expect(registry.isWriterBound(DID)).toBe(false)
    expect(registry.getClient(DID)).toBeUndefined()
    expect(written).toEqual([])
  })

  test('a receive allow lets the channel open (empty backlog drains clean)', async () => {
    const store = createMemoryStore()
    const registry = new HubClientRegistry()
    const seen: Array<AuthorizeRequestAction> = []
    const handlers = createHandlers({
      serverDID: 'did:key:hub',
      registry,
      store,
      authorize: (req) => {
        seen.push(req.action)
        return true
      },
    })

    const controller = new AbortController()
    const done = handlers['hub/v1/receive'](
      receiveCtx({
        acks: ackStream([]),
        signal: controller.signal,
        writable: collectingWritable([]),
      }),
    )
    await new Promise((r) => setTimeout(r, 20))
    controller.abort()
    await done

    expect(seen).toContain('receive')
  })
})

describe('hub/v1/receive ack loop', () => {
  test('a store.ack failure does not stop later acks from being applied', async () => {
    const diagnostic = vi.spyOn(console, 'error').mockImplementation(() => {})
    onTestFinished(() => {
      const calls = diagnostic.mock.calls
      diagnostic.mockRestore()
      expect(calls.length).toBeGreaterThan(0)
    })
    const store = createMemoryStore()
    const applied: Array<Array<string>> = []
    let calls = 0
    vi.spyOn(store, 'ack').mockImplementation(async (params) => {
      calls++
      if (calls === 1) throw new Error('transient ack failure')
      applied.push(params.sequenceIDs)
    })
    const registry = new HubClientRegistry()
    const handlers = createHandlers({ serverDID: 'did:key:hub', registry, store })

    const controller = new AbortController()
    const written: Array<unknown> = []
    const done = handlers['hub/v1/receive'](
      receiveCtx({
        acks: ackStream([{ ack: ['000000000001'] }, { ack: ['000000000002'] }]),
        signal: controller.signal,
        writable: collectingWritable(written),
      }),
    )

    await new Promise((resolve) => setTimeout(resolve, 20))
    controller.abort()
    await done

    expect(applied).toEqual([['000000000002']])
  })
})

describe('hub/v1/receive pre-aborted signal', () => {
  test('an already-aborted signal runs cleanup and resolves without leaking the writer', async () => {
    const store = createMemoryStore()
    const registry = new HubClientRegistry()
    const handlers = createHandlers({ serverDID: 'did:key:hub', registry, store })

    const controller = new AbortController()
    controller.abort()

    const written: Array<unknown> = []
    const done = handlers['hub/v1/receive'](
      receiveCtx({
        acks: ackStream([]),
        signal: controller.signal,
        writable: collectingWritable(written),
      }),
    )

    await Promise.race([
      done,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('handler leaked: never resolved')), 100),
      ),
    ])

    expect(registry.isWriterBound(DID)).toBe(false)
    expect(registry.getClient(DID)).toBeUndefined()
  })
})

function drainGateStore(
  pages: Array<Array<StoredMessage>>,
  gate: Promise<void>,
): {
  store: HubStore
} {
  let call = 0
  const store = {
    ...createMemoryStore(),
    async fetch(_params: FetchParams): Promise<FetchResult> {
      const index = call++
      if (index === 0) await gate
      const messages = pages[index] ?? []
      const cursor = messages.at(-1)?.sequenceID ?? null
      const hasMore = index < pages.length - 1
      return hasMore ? { messages, cursor, hasMore: true } : { messages, cursor }
    },
  } as HubStore
  return { store }
}

function frame(seq: string, topic = 'topic:1'): StoredMessage {
  return {
    sequenceID: seq,
    senderDID: 'did:key:alice',
    topicID: topic,
    payload: new Uint8Array([1]),
  }
}

describe('hub/v1/receive delivery ordering (H1)', () => {
  test.each(['live', 'buffered flush'] as const)(
    'a lower notification delayed until %s after an empty fetch is delivered once',
    async (releasePhase) => {
      const base = createMemoryStore()
      const fetched = Promise.withResolvers<void>()
      const releaseFetch = Promise.withResolvers<void>()
      const committed = Promise.withResolvers<void>()
      const releaseNotification = Promise.withResolvers<void>()
      const higherWritten = Promise.withResolvers<void>()
      const releaseWrite = Promise.withResolvers<void>()
      const receivedAll = Promise.withResolvers<void>()
      let holdFetch = true
      let holdNotification = true
      const store: HubStore = {
        ...base,
        async fetch(params) {
          const result = await base.fetch(params)
          if (holdFetch) {
            holdFetch = false
            expect(result.messages).toEqual([])
            expect(result.hasMore).not.toBe(true)
            fetched.resolve()
            await releaseFetch.promise
          }
          return result
        },
        async getSubscribers(params) {
          if (holdNotification) {
            holdNotification = false
            committed.resolve()
            await releaseNotification.promise
          }
          return base.getSubscribers(params)
        },
      }
      const topicID = 'topic:empty-snapshot'
      await store.subscribe({ subscriberDID: DID, topicID })
      const handlers = createHandlers({
        authorize: () => true,
        serverDID: 'did:key:hub',
        registry: new HubClientRegistry(),
        store,
      })
      const controller = new AbortController()
      const written: Array<{ sequenceID: string }> = []
      const done = handlers['hub/v1/receive'](
        receiveCtx({
          acks: ackStream([]),
          signal: controller.signal,
          writable: new WritableStream({
            async write(message) {
              written.push(message)
              if (message.sequenceID === '000000000002') {
                higherWritten.resolve()
                if (releasePhase === 'buffered flush') await releaseWrite.promise
              }
              if (message.sequenceID === '000000000003') receivedAll.resolve()
            },
          }),
        }),
      )
      onTestFinished(async () => {
        releaseFetch.resolve()
        releaseNotification.resolve()
        releaseWrite.resolve()
        controller.abort()
        await done
      })
      const publish = () =>
        handlers['hub/v1/publish']({
          message: { payload: { iss: 'did:key:publisher' } },
          param: { topicID, payload: 'AQID' },
        } as never)

      await fetched.promise
      const delayed = publish()
      await committed.promise
      const higher = await publish()
      releaseFetch.resolve()
      await higherWritten.promise
      if (releasePhase === 'live') await setImmediate()
      releaseNotification.resolve()
      const lower = await delayed
      releaseWrite.resolve()
      const following = await publish()
      await receivedAll.promise
      await setImmediate()
      controller.abort()
      await done

      const published = [lower, higher, following].map((message) => message.sequenceID)
      expect(written.map((message) => message.sequenceID)).toEqual([
        higher.sequenceID,
        lower.sequenceID,
        following.sequenceID,
      ])
      expect(new Set(written.map((message) => message.sequenceID)).size).toBe(published.length)
      const replayed: Array<{ sequenceID: string }> = []
      const replayedAll = Promise.withResolvers<void>()
      const reconnect = new AbortController()
      const reconnected = handlers['hub/v1/receive'](
        receiveCtx({
          acks: ackStream([]),
          signal: reconnect.signal,
          writable: new WritableStream({
            write(message) {
              replayed.push(message)
              if (replayed.length === published.length) replayedAll.resolve()
            },
          }),
        }),
      )
      onTestFinished(async () => {
        reconnect.abort()
        await reconnected
      })
      await replayedAll.promise
      reconnect.abort()
      await reconnected
      expect(replayed.map((message) => message.sequenceID)).toEqual(published)
    },
  )

  test('a frame skipped by drain authorization can be delivered below a higher drained sequence', async () => {
    const base = createMemoryStore()
    const committed = Promise.withResolvers<void>()
    const releaseDrain = Promise.withResolvers<void>()
    const releaseNotification = Promise.withResolvers<void>()
    const higherWritten = Promise.withResolvers<void>()
    const receivedAll = Promise.withResolvers<void>()
    let holdNotification = true
    let denyLower = true
    const lowerTopicID = 'topic:authorization-hole'
    const higherTopicID = 'topic:allowed'
    const store: HubStore = {
      ...base,
      async listPendingChains(params) {
        await releaseDrain.promise
        return base.listPendingChains(params)
      },
      async getSubscribers(params) {
        if (holdNotification) {
          holdNotification = false
          committed.resolve()
          await releaseNotification.promise
        }
        return base.getSubscribers(params)
      },
    }
    await store.subscribe({ subscriberDID: DID, topicID: lowerTopicID })
    await store.subscribe({ subscriberDID: DID, topicID: higherTopicID })
    const handlers = createHandlers({
      serverDID: 'did:key:hub',
      registry: new HubClientRegistry(),
      store,
      receiveAuthCacheTTL: 0,
      authorize(req) {
        if (req.action === 'receive/deliver' && req.topicID === lowerTopicID && denyLower) {
          denyLower = false
          return false
        }
        return true
      },
    })
    const controller = new AbortController()
    const written: Array<{ sequenceID: string }> = []
    const done = handlers['hub/v1/receive'](
      receiveCtx({
        acks: ackStream([]),
        signal: controller.signal,
        writable: new WritableStream({
          write(message) {
            written.push(message)
            if (message.sequenceID === '000000000002') higherWritten.resolve()
            if (message.sequenceID === '000000000003') receivedAll.resolve()
          },
        }),
      }),
    )
    onTestFinished(async () => {
      releaseDrain.resolve()
      releaseNotification.resolve()
      controller.abort()
      await done
    })
    const publish = (topicID: string) =>
      handlers['hub/v1/publish']({
        message: { payload: { iss: 'did:key:publisher' } },
        param: { topicID, payload: 'AQID' },
      } as never)

    const delayed = publish(lowerTopicID)
    await committed.promise
    const higher = await publish(higherTopicID)
    releaseDrain.resolve()
    await higherWritten.promise
    await setImmediate()
    releaseNotification.resolve()
    const lower = await delayed
    const following = await publish(higherTopicID)
    await receivedAll.promise
    await setImmediate()
    controller.abort()
    await done
    expect(written.map((message) => message.sequenceID)).toEqual([
      higher.sequenceID,
      lower.sequenceID,
      following.sequenceID,
    ])
    expect(new Set(written.map((message) => message.sequenceID)).size).toBe(3)
  })

  test.each([false, true])(
    'a publish notification delayed past the drain is delivered once (acknowledged: %s)',
    async (acknowledged) => {
      const base = createMemoryStore()
      const committed = Promise.withResolvers<void>()
      const releaseNotification = Promise.withResolvers<void>()
      const drained = Promise.withResolvers<void>()
      const receivedAll = Promise.withResolvers<void>()
      const acked = Promise.withResolvers<void>()
      let holdNotification = true
      const store: HubStore = {
        ...base,
        async listPendingChains(params) {
          await committed.promise
          return base.listPendingChains(params)
        },
        async getSubscribers(params) {
          if (holdNotification) {
            holdNotification = false
            committed.resolve()
            await releaseNotification.promise
          }
          return base.getSubscribers(params)
        },
        async ack(params) {
          await base.ack(params)
          acked.resolve()
        },
      }
      const topicID = 'topic:delayed'
      await store.subscribe({ subscriberDID: DID, topicID })
      const handlers = createHandlers({
        authorize: () => true,
        serverDID: 'did:key:hub',
        registry: new HubClientRegistry(),
        store,
        receiveWindow: acknowledged ? 1 : 10,
      })
      const controller = new AbortController()
      const written: Array<{ sequenceID: string }> = []
      const acks = new TransformStream<{ ack: Array<string> }>()
      const ackWriter = acks.writable.getWriter()
      const done = handlers['hub/v1/receive']({
        message: { payload: { iss: DID } },
        param: {},
        readable: acks.readable,
        signal: controller.signal,
        writable: new WritableStream<{ sequenceID: string; payload: string }>({
          write(message) {
            written.push(message)
            if (acknowledged) void ackWriter.write({ ack: [message.sequenceID] })
            if (message.payload === toB64(new Uint8Array([0]))) drained.resolve()
            if (message.payload === toB64(new Uint8Array([4]))) receivedAll.resolve()
          },
        }),
      } as never)
      onTestFinished(async () => {
        releaseNotification.resolve()
        controller.abort()
        await done
      })
      const publish = (index: number) =>
        handlers['hub/v1/publish']({
          message: { payload: { iss: 'did:key:publisher' } },
          param: { topicID, payload: toB64(new Uint8Array([index])) },
        } as never)

      const publishing = publish(0)
      await drained.promise
      if (acknowledged) await acked.promise
      await setImmediate()
      releaseNotification.resolve()
      const published = [await publishing]
      for (let index = 1; index < 5; index++) published.push(await publish(index))
      await receivedAll.promise
      await setImmediate()
      controller.abort()
      await done

      expect(written.map((message) => message.sequenceID)).toEqual(
        published.map((message) => message.sequenceID),
      )
      expect(new Set(written.map((message) => message.sequenceID)).size).toBe(published.length)

      if (!acknowledged) {
        const replayed: Array<{ sequenceID: string }> = []
        const replayedAll = Promise.withResolvers<void>()
        const reconnect = new AbortController()
        const reconnected = handlers['hub/v1/receive'](
          receiveCtx({
            acks: ackStream([]),
            signal: reconnect.signal,
            writable: new WritableStream({
              write(message) {
                replayed.push(message)
                if (replayed.length === published.length) replayedAll.resolve()
              },
            }),
          }),
        )
        onTestFinished(async () => {
          reconnect.abort()
          await reconnected
        })
        await replayedAll.promise
        reconnect.abort()
        await reconnected
        expect(replayed.map((message) => message.sequenceID)).toEqual(
          published.map((message) => message.sequenceID),
        )
      }
    },
  )

  test('a distinct delayed live publication is delivered even after a higher live sequence', async () => {
    const base = createMemoryStore()
    const opened = Promise.withResolvers<void>()
    const committed = Promise.withResolvers<void>()
    const releaseNotification = Promise.withResolvers<void>()
    const receivedAll = Promise.withResolvers<void>()
    let holdNotification = true
    const store: HubStore = {
      ...base,
      async listPendingChains(params) {
        opened.resolve()
        return base.listPendingChains(params)
      },
      async getSubscribers(params) {
        if (holdNotification) {
          holdNotification = false
          committed.resolve()
          await releaseNotification.promise
        }
        return base.getSubscribers(params)
      },
    }
    const topicID = 'topic:delayed-live'
    await store.subscribe({ subscriberDID: DID, topicID })
    const handlers = createHandlers({
      authorize: () => true,
      serverDID: 'did:key:hub',
      registry: new HubClientRegistry(),
      store,
    })
    const controller = new AbortController()
    const written: Array<{ sequenceID: string }> = []
    const done = handlers['hub/v1/receive'](
      receiveCtx({
        acks: ackStream([]),
        signal: controller.signal,
        writable: new WritableStream({
          write(message) {
            written.push(message)
            if (message.sequenceID === '000000000003') receivedAll.resolve()
          },
        }),
      }),
    )
    onTestFinished(async () => {
      releaseNotification.resolve()
      controller.abort()
      await done
    })
    await opened.promise
    await setImmediate()
    const publish = () =>
      handlers['hub/v1/publish']({
        message: { payload: { iss: 'did:key:publisher' } },
        param: { topicID, payload: 'AQID' },
      } as never)
    const delayed = publish()
    await committed.promise
    const higher = await publish()
    releaseNotification.resolve()
    const lower = await delayed
    const following = await publish()
    await receivedAll.promise
    expect(written.map((message) => message.sequenceID)).toEqual([
      higher.sequenceID,
      lower.sequenceID,
      following.sequenceID,
    ])
  })

  test('a frame pushed live during the drain is delivered once, after the backlog, in order', async () => {
    let openGate: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      openGate = resolve
    })
    const { store } = drainGateStore([[frame('000000000001'), frame('000000000002')]], gate)
    const registry = new HubClientRegistry()
    const handlers = createHandlers({
      authorize: () => true,
      serverDID: 'did:key:hub',
      registry,
      store,
    })

    const controller = new AbortController()
    const written: Array<{ sequenceID: string }> = []
    const done = handlers['hub/v1/receive'](
      receiveCtx({
        acks: ackStream([]),
        signal: controller.signal,
        writable: collectingWritable(written) as WritableStream,
      }),
    )

    await new Promise((resolve) => setTimeout(resolve, 10))
    registry.getClient(DID)?.sendMessage?.(frame('000000000003'))
    openGate()

    await new Promise((resolve) => setTimeout(resolve, 30))
    controller.abort()
    await done

    expect(written.map((m) => m.sequenceID)).toEqual([
      '000000000001',
      '000000000002',
      '000000000003',
    ])
  })

  test('a live frame that is ALSO in the backlog is delivered once (deduped by lastServed)', async () => {
    let openGate: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      openGate = resolve
    })
    const { store } = drainGateStore([[frame('000000000001')], [frame('000000000002')]], gate)
    const registry = new HubClientRegistry()
    const handlers = createHandlers({
      authorize: () => true,
      serverDID: 'did:key:hub',
      registry,
      store,
    })

    const controller = new AbortController()
    const written: Array<{ sequenceID: string }> = []
    const done = handlers['hub/v1/receive'](
      receiveCtx({
        acks: ackStream([]),
        signal: controller.signal,
        writable: collectingWritable(written) as WritableStream,
      }),
    )

    await new Promise((resolve) => setTimeout(resolve, 10))
    registry.getClient(DID)?.sendMessage?.(frame('000000000002'))
    openGate()

    await new Promise((resolve) => setTimeout(resolve, 30))
    controller.abort()
    await done

    expect(written.map((m) => m.sequenceID)).toEqual(['000000000001', '000000000002'])
  })

  test('a live frame pushed during the flush write window is delivered, in order (not stranded)', async () => {
    let openDrain: () => void = () => {}
    const drainGate = new Promise<void>((resolve) => {
      openDrain = resolve
    })
    const { store } = drainGateStore([[frame('000000000001')]], drainGate)
    const registry = new HubClientRegistry()
    const handlers = createHandlers({
      authorize: () => true,
      serverDID: 'did:key:hub',
      registry,
      store,
    })

    let openFlushWrite: () => void = () => {}
    const flushWriteGate = new Promise<void>((resolve) => {
      openFlushWrite = resolve
    })
    let sawSeq3Pushed = false
    const written: Array<{ sequenceID: string }> = []
    const writable = new WritableStream<{ sequenceID: string }>({
      async write(chunk) {
        written.push(chunk)
        if (chunk.sequenceID === '000000000002') {
          registry.getClient(DID)?.sendMessage?.(frame('000000000003'))
          sawSeq3Pushed = true
          await flushWriteGate
        }
      },
    })

    const controller = new AbortController()
    const done = handlers['hub/v1/receive'](
      receiveCtx({
        acks: ackStream([]),
        signal: controller.signal,
        writable: writable as WritableStream,
      }),
    )

    await new Promise((resolve) => setTimeout(resolve, 10))
    registry.getClient(DID)?.sendMessage?.(frame('000000000002'))
    openDrain()
    await new Promise((resolve) => setTimeout(resolve, 10))
    expect(sawSeq3Pushed).toBe(true)
    openFlushWrite()

    await new Promise((resolve) => setTimeout(resolve, 20))
    controller.abort()
    await done

    expect(written.map((m) => m.sequenceID)).toEqual([
      '000000000001',
      '000000000002',
      '000000000003',
    ])
  })
})

describe('hub/v1/receive backpressure (H3)', () => {
  test('a stalled writer over the buffer limit tears down and releases the registry writer', async () => {
    const store = createMemoryStore()
    const registry = new HubClientRegistry()
    const handlers = createHandlers({
      serverDID: 'did:key:hub',
      registry,
      store,
      receiveBufferLimit: 4,
    })

    const controller = new AbortController()
    const stalled = new WritableStream({
      write() {
        return new Promise<void>(() => {})
      },
    })
    const done = handlers['hub/v1/receive'](
      receiveCtx({ acks: ackStream([]), signal: controller.signal, writable: stalled }),
    )

    await new Promise((resolve) => setTimeout(resolve, 10))
    for (let i = 1; i <= 8; i++) {
      registry.getClient(DID)?.sendMessage?.(frame(String(i).padStart(12, '0')))
    }

    await Promise.race([
      done,
      new Promise((_, reject) => setTimeout(() => reject(new Error('never tore down')), 200)),
    ])

    expect(registry.isWriterBound(DID)).toBe(false)
  })

  test('a stalled reader during the drain does not grow liveBuffer without bound (H3 during draining)', async () => {
    const { store } = drainGateStore([[frame('000000000001')]], Promise.resolve())
    const registry = new HubClientRegistry()
    const handlers = createHandlers({
      serverDID: 'did:key:hub',
      registry,
      store,
      receiveBufferLimit: 4,
    })

    const controller = new AbortController()
    const stalled = new WritableStream({
      write() {
        return new Promise<void>(() => {})
      },
    })
    void handlers['hub/v1/receive'](
      receiveCtx({ acks: ackStream([]), signal: controller.signal, writable: stalled }),
    )

    await new Promise((resolve) => setTimeout(resolve, 10))
    for (let i = 2; i <= 10; i++) {
      registry.getClient(DID)?.sendMessage?.(frame(String(i).padStart(12, '0')))
    }

    const deadline = Date.now() + 200
    while (registry.isWriterBound(DID) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }
    expect(registry.isWriterBound(DID)).toBe(false)
  })
})

function backlogStore(messages: Array<StoredMessage>): HubStore {
  let done = false
  return {
    ...createMemoryStore(),
    async fetch(): Promise<FetchResult> {
      if (done) return { messages: [], cursor: null }
      done = true
      const cursor = messages.at(-1)?.sequenceID ?? null
      return { messages, cursor }
    },
  } as HubStore
}

function msg(seq: string, topicID: string): StoredMessage {
  return { sequenceID: seq, senderDID: 'did:key:sender', topicID, payload: new Uint8Array([1]) }
}

async function runReceive(handlers: ProcedureHandlers<HubProtocol>, written: Array<unknown>) {
  const controller = new AbortController()
  const done = handlers['hub/v1/receive'](
    receiveCtx({
      acks: ackStream([]),
      signal: controller.signal,
      writable: collectingWritable(written),
    }),
  )
  await new Promise((r) => setTimeout(r, 20))
  return { controller, done }
}

describe('hub/v1/receive per-frame gate', () => {
  test.each(['rotation', 'handover', 'delegation'] as const)(
    'receive pushes transition on a rotation frame: %s',
    async (metadata) => {
      const rotation = new Uint8Array([251, 255, 1])
      const handover = metadata === 'handover' ? new Uint8Array([2, 3]) : null
      const delegation = metadata === 'delegation' ? new Uint8Array([4, 5]) : null
      const message = {
        ...msg('000000000001', 'commit'),
        transition: { rotation, handover, delegation },
        binding: null,
      }
      const registry = new HubClientRegistry()
      const handlers = createHandlers({
        authorize: () => true,
        serverDID: 'did:key:hub',
        registry,
        store: backlogStore([message]),
      })
      const written: Array<unknown> = []
      const controller = new AbortController()
      const done = handlers['hub/v1/receive'](
        receiveCtx({
          acks: ackStream([]),
          signal: controller.signal,
          writable: collectingWritable(written),
        }),
      )
      onTestFinished(async () => {
        controller.abort()
        await done
      })
      const expected = {
        rotation: toB64(rotation),
        ...(handover === null ? {} : { handover: toB64(handover) }),
        ...(delegation === null ? {} : { delegation: toB64(delegation) }),
      }
      await vi.waitFor(() => expect(written).toHaveLength(1))
      expect(written[0]).toHaveProperty('transition', expected)
      registry.getClient(DID)?.sendMessage?.({ ...message, sequenceID: '000000000002' })
      await vi.waitFor(() => expect(written).toHaveLength(2))
      expect(written[1]).toHaveProperty('transition', expected)
    },
  )

  test('the drain delivers 20 unbound frames without binding lookups or wire metadata', async () => {
    const messages = Array.from({ length: 20 }, (_, index) => ({
      ...msg(String(index).padStart(12, '0'), `topic:${index}`),
      binding: null,
    }))
    const store = backlogStore(messages)
    const lookup = vi.spyOn(store, 'getTopicBinding')
    const handlers = createHandlers({
      authorize: () => true,
      serverDID: 'did:key:hub',
      registry: new HubClientRegistry(),
      store,
    })
    const written: Array<StoredMessage> = []
    const { controller, done } = await runReceive(handlers, written)
    controller.abort()
    await done
    expect(written).toHaveLength(20)
    expect(written.every((frame) => !Object.hasOwn(frame, 'binding'))).toBe(true)
    expect(written.every((frame) => !Object.hasOwn(frame, 'transition'))).toBe(true)
    expect(lookup).not.toHaveBeenCalled()
  })

  test('a bound rendezvous frame with no node bypasses the host hook', async () => {
    const store = backlogStore([
      {
        ...msg('000000000001', 'rendezvous'),
        nodeID: null,
        binding: { chainID: 'bound-chain', kind: 'rendezvous' },
      },
    ])
    const authorize = vi.fn(() => true)
    const handlers = createHandlers({
      serverDID: 'did:key:hub',
      registry: new HubClientRegistry(),
      store,
      authorize,
    })
    const written: Array<unknown> = []
    const { controller, done } = await runReceive(handlers, written)
    controller.abort()
    await done
    expect(written).toEqual([])
    expect(authorize.mock.calls).toHaveLength(1)
    expect(authorize).toHaveBeenCalledWith({ action: 'receive', did: DID })
  })

  test('an unknown live binding is resolved before calling the host hook', async () => {
    const store = backlogStore([])
    const lookup = vi
      .spyOn(store, 'getTopicBinding')
      .mockResolvedValue({ chainID: 'bound-chain', kind: 'rendezvous' })
    const authorize = vi.fn(() => true)
    const registry = new HubClientRegistry()
    const handlers = createHandlers({ serverDID: 'did:key:hub', registry, store, authorize })
    const written: Array<unknown> = []
    const { controller, done } = await runReceive(handlers, written)
    onTestFinished(async () => {
      controller.abort()
      await done
    })
    registry.getClient(DID)?.sendMessage?.(msg('000000000001', 'rendezvous'))
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledWith({ topicID: 'rendezvous' }))
    controller.abort()
    await done
    expect(written).toEqual([])
    expect(authorize).toHaveBeenCalledTimes(1)
  })

  test.each(['receive window', 'writer readiness'])(
    'revocation while waiting for %s skips delivery without blocking a lower-sequence live frame',
    async (backpressure) => {
      const store = createMemoryStore()
      const registry = new HubClientRegistry()
      await store.subscribe({ subscriberDID: DID, topicID: 'topicX' })
      await store.subscribe({ subscriberDID: DID, topicID: 'topicY' })

      const first =
        backpressure === 'receive window'
          ? await store.publish({
              senderDID: 'did:key:sender',
              topicID: 'topicY',
              payload: new Uint8Array([1]),
            })
          : undefined
      const live = await store.publish({
        senderDID: 'did:key:sender',
        topicID: 'topicZ',
        payload: new Uint8Array([1]),
      })
      await store.publish({
        senderDID: 'did:key:sender',
        topicID: 'topicX',
        payload: new Uint8Array([1]),
      })

      let allowed = true
      const handlers = createHandlers({
        serverDID: 'did:key:hub',
        registry,
        store,
        receiveWindow: 1,
        receiveAuthCacheTTL: 0,
        authorize: (req) => req.action !== 'receive/deliver' || req.topicID !== 'topicX' || allowed,
      })
      const acks = new TransformStream<{ ack: Array<string> }>()
      const ackWriter = acks.writable.getWriter()
      const releaseWriter = Promise.withResolvers<void>()
      const written: Array<{ sequenceID: string; topicID: string }> = []
      const writable = new WritableStream({
        async write(chunk) {
          if (chunk.sequenceID === 'blocked') {
            await releaseWriter.promise
            return
          }
          written.push(chunk)
          if (chunk.sequenceID !== first?.sequenceID) {
            await ackWriter.write({ ack: [chunk.sequenceID] })
          }
        },
      })
      let blockedWrite: Promise<void> | undefined
      if (backpressure === 'writer readiness') {
        const writer = writable.getWriter()
        blockedWrite = writer.write({ sequenceID: 'blocked' })
        writer.releaseLock()
      }

      const controller = new AbortController()
      const done = handlers['hub/v1/receive'](
        receiveCtx({
          acks: acks.readable,
          signal: controller.signal,
          writable,
        }),
      )
      onTestFinished(async () => {
        releaseWriter.resolve()
        controller.abort()
        await done
        await blockedWrite
      })

      await vi.waitFor(() => expect(registry.isWriterBound(DID)).toBe(true))
      await setImmediate()
      expect(written.map((message) => message.topicID)).toEqual(first ? ['topicY'] : [])
      registry.getClient(DID)?.sendMessage?.(msg(live.sequenceID, 'topicZ'))
      allowed = false
      releaseWriter.resolve()
      if (first != null) await ackWriter.write({ ack: [first.sequenceID] })

      await vi.waitFor(() => {
        expect(written.length).toBeGreaterThan(first ? 1 : 0)
      })
      expect(written.map((message) => message.topicID)).toEqual(
        first ? ['topicY', 'topicZ'] : ['topicZ'],
      )
      expect(written.at(-1)?.sequenceID).toBe(live.sequenceID)
    },
  )

  test('the default drops unbound frames from the backlog drain', async () => {
    const store = backlogStore([msg('000000000001', 'topicX')])
    const handlers = createHandlers({
      serverDID: 'did:key:hub',
      registry: new HubClientRegistry(),
      store,
    })
    const written: Array<unknown> = []
    const { controller, done } = await runReceive(handlers, written)
    controller.abort()
    await done
    expect(written).toEqual([])
  })

  test('a receive/deliver deny drops that topic from the backlog drain', async () => {
    const store = backlogStore([msg('000000000001', 'topicX'), msg('000000000002', 'topicY')])
    const registry = new HubClientRegistry()
    const handlers = createHandlers({
      serverDID: 'did:key:hub',
      registry,
      store,
      authorize: (req) => !(req.action === 'receive/deliver' && req.topicID === 'topicX'),
    })
    const written: Array<{ topicID: string }> = []
    const { controller, done } = await runReceive(handlers, written)
    controller.abort()
    await done
    expect(written.map((f) => f.topicID)).toEqual(['topicY'])
  })

  test('topic isolation on a live stream: denied topic dropped, allowed topic delivered', async () => {
    const store = backlogStore([])
    const registry = new HubClientRegistry()
    const handlers = createHandlers({
      serverDID: 'did:key:hub',
      registry,
      store,
      authorize: (req) => !(req.action === 'receive/deliver' && req.topicID === 'topicX'),
    })
    const written: Array<{ topicID: string }> = []
    const { controller, done } = await runReceive(handlers, written)
    registry.getClient(DID)?.sendMessage?.(msg('000000000003', 'topicX') as never)
    registry.getClient(DID)?.sendMessage?.(msg('000000000004', 'topicY') as never)
    await new Promise((r) => setTimeout(r, 20))
    controller.abort()
    await done
    expect(written.map((f) => f.topicID)).toEqual(['topicY'])
  })

  test('a hook that rejects mid-stream fails closed and tears the channel down', async () => {
    const store = backlogStore([msg('000000000001', 'topicX')])
    const registry = new HubClientRegistry()
    const handlers = createHandlers({
      serverDID: 'did:key:hub',
      registry,
      store,
      authorize: (req) => {
        if (req.action === 'receive/deliver') throw new Error('hook exploded')
        return true
      },
    })
    const written: Array<unknown> = []
    const { done } = await runReceive(handlers, written)
    await done
    expect(registry.isWriterBound(DID)).toBe(false)
    expect(written).toEqual([])
  })

  test('a receive/deliver deny during the buffered-live-flush drops that topic', async () => {
    let openGate: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      openGate = resolve
    })
    const { store } = drainGateStore([[frame('000000000001', 'topicY')]], gate)
    const registry = new HubClientRegistry()
    const handlers = createHandlers({
      serverDID: 'did:key:hub',
      registry,
      store,
      authorize: (req) => !(req.action === 'receive/deliver' && req.topicID === 'topicX'),
    })
    const written: Array<{ topicID: string }> = []
    const controller = new AbortController()
    const done = handlers['hub/v1/receive'](
      receiveCtx({
        acks: ackStream([]),
        signal: controller.signal,
        writable: collectingWritable(written) as WritableStream,
      }),
    )

    await new Promise((resolve) => setTimeout(resolve, 10))
    registry.getClient(DID)?.sendMessage?.(frame('000000000002', 'topicX'))
    registry.getClient(DID)?.sendMessage?.(frame('000000000003', 'topicZ'))
    openGate()

    await new Promise((resolve) => setTimeout(resolve, 30))
    controller.abort()
    await done

    expect(written.map((f) => f.topicID)).toEqual(['topicY', 'topicZ'])
  })

  test('a denied high-seq frame does not advance lastServed past a later allowed lower-seq frame', async () => {
    let openGate: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      openGate = resolve
    })
    const { store } = drainGateStore([[frame('000000000005', 'topicX')]], gate)
    const registry = new HubClientRegistry()
    const handlers = createHandlers({
      serverDID: 'did:key:hub',
      registry,
      store,
      authorize: (req) => !(req.action === 'receive/deliver' && req.topicID === 'topicX'),
    })
    const written: Array<{ sequenceID: string; topicID: string }> = []
    const controller = new AbortController()
    const done = handlers['hub/v1/receive'](
      receiveCtx({
        acks: ackStream([]),
        signal: controller.signal,
        writable: collectingWritable(written) as WritableStream,
      }),
    )

    await new Promise((resolve) => setTimeout(resolve, 10))
    registry.getClient(DID)?.sendMessage?.(frame('000000000003', 'topicY'))
    openGate()

    await new Promise((resolve) => setTimeout(resolve, 30))
    controller.abort()
    await done

    expect(written.map((f) => f.sequenceID)).toEqual(['000000000003'])
  })
})

describe('receiveAuthCacheTTL', () => {
  test('within the TTL, repeated same-topic frames consult the hook once', async () => {
    const store = backlogStore([])
    const registry = new HubClientRegistry()
    let deliverCalls = 0
    const handlers = createHandlers({
      serverDID: 'did:key:hub',
      registry,
      store,
      receiveAuthCacheTTL: 5000,
      authorize: (req) => {
        if (req.action === 'receive/deliver') deliverCalls++
        return true
      },
    })
    const written: Array<unknown> = []
    const { controller, done } = await runReceive(handlers, written)
    registry.getClient(DID)?.sendMessage?.(msg('000000000001', 'topicX') as never)
    registry.getClient(DID)?.sendMessage?.(msg('000000000002', 'topicX') as never)
    await new Promise((r) => setTimeout(r, 20))
    controller.abort()
    await done
    expect(written.length).toBe(2)
    expect(deliverCalls).toBe(1)
  })

  test('TTL 0 disables reuse: every frame consults the hook', async () => {
    const store = backlogStore([])
    const registry = new HubClientRegistry()
    let deliverCalls = 0
    const handlers = createHandlers({
      serverDID: 'did:key:hub',
      registry,
      store,
      receiveAuthCacheTTL: 0,
      authorize: (req) => {
        if (req.action === 'receive/deliver') deliverCalls++
        return true
      },
    })
    const written: Array<unknown> = []
    const { controller, done } = await runReceive(handlers, written)
    registry.getClient(DID)?.sendMessage?.(msg('000000000001', 'topicX') as never)
    registry.getClient(DID)?.sendMessage?.(msg('000000000002', 'topicX') as never)
    await new Promise((r) => setTimeout(r, 20))
    controller.abort()
    await done
    expect(deliverCalls).toBe(2)
  })

  test('a negative TTL falls back to the default (caches, does not disable reuse)', async () => {
    const store = backlogStore([])
    const registry = new HubClientRegistry()
    let deliverCalls = 0
    const handlers = createHandlers({
      serverDID: 'did:key:hub',
      registry,
      store,
      receiveAuthCacheTTL: -1,
      authorize: (req) => {
        if (req.action === 'receive/deliver') deliverCalls++
        return true
      },
    })
    const written: Array<unknown> = []
    const { controller, done } = await runReceive(handlers, written)
    registry.getClient(DID)?.sendMessage?.(msg('000000000001', 'topicX') as never)
    registry.getClient(DID)?.sendMessage?.(msg('000000000002', 'topicX') as never)
    await new Promise((r) => setTimeout(r, 20))
    controller.abort()
    await done
    expect(deliverCalls).toBe(1)
  })

  test('Number.POSITIVE_INFINITY falls back to the default, not a permanent allow', async () => {
    const store = backlogStore([])
    const registry = new HubClientRegistry()
    let deliverCalls = 0
    const handlers = createHandlers({
      serverDID: 'did:key:hub',
      registry,
      store,
      receiveAuthCacheTTL: Number.POSITIVE_INFINITY,
      authorize: (req) => {
        if (req.action === 'receive/deliver') deliverCalls++
        return true
      },
    })
    const written: Array<unknown> = []
    const { controller, done } = await runReceive(handlers, written)
    registry.getClient(DID)?.sendMessage?.(msg('000000000001', 'topicX') as never)
    registry.getClient(DID)?.sendMessage?.(msg('000000000002', 'topicX') as never)
    await new Promise((r) => setTimeout(r, 20))
    controller.abort()
    await done
    expect(deliverCalls).toBe(1)
  })
})
