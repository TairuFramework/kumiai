// biome-ignore-all lint/suspicious/noExplicitAny: handlers are dispatched through a loosely-typed map in these tests
import type { RequestHandler } from '@enkaku/server'
import type { HubProtocol, HubStore, StoredMessage } from '@kumiai/hub-protocol'
import { toB64 } from '@sozai/codec'
import { getDefaultConfig, reset, setup } from '@sozai/log'
import { describe, expect, test, vi } from 'vitest'

import type { HubStoreErrorEvent } from '../src/handlers.js'
import { createHandlers, createStoreErrorReporter } from '../src/handlers.js'
import { createMemoryStore } from '../src/memoryStore.js'
import { HubClientRegistry } from '../src/registry.js'

const REQUESTER = 'did:key:requester'
const TARGET = 'did:key:target'
const RECEIVER = 'did:key:receiver'

type ReqCtxParams = {
  prc: string
  param: Record<string, unknown>
  did?: string
}

function reqCtx({ prc, param, did = REQUESTER }: ReqCtxParams) {
  return {
    message: { header: {}, payload: { typ: 'request', prc, rid: '1', iss: did } },
    param,
  } as never
}

type CapturedRecord = { category: ReadonlyArray<string>; level: string; message: string }

function setupCapture(records: Array<CapturedRecord>): void {
  setup({
    sinks: {
      capture: (record) => {
        records.push({
          category: record.category,
          level: record.level,
          message: record.message.join(''),
        })
      },
    },
    loggers: [
      { category: ['logtape', 'meta'], lowestLevel: 'error', sinks: [] },
      { category: ['kumiai'], lowestLevel: 'debug', sinks: ['capture'] },
    ],
  })
}

function failingStore(method: keyof HubStore, error: Error): HubStore {
  const store = createMemoryStore()
  return new Proxy(store, {
    get(target, property, receiver) {
      if (property === method) {
        return () => Promise.reject(error)
      }
      return Reflect.get(target, property, receiver)
    },
  })
}

describe('a store failure the hub declines to turn into a request failure is reported', () => {
  test('the swallowed last-resort top-up read reaches the hook', async () => {
    const boom = new Error('fetchLastResortKeyPackage is not a function')
    const store = failingStore('fetchLastResortKeyPackage', boom)
    const seen: Array<HubStoreErrorEvent> = []
    const handlers = createHandlers({
      serverDID: 'did:key:hub',
      store,
      registry: new HubClientRegistry(),
      onStoreError: (event) => void seen.push(event),
    })

    await (handlers['hub/v1/keypackage/upload'] as any)(
      reqCtx({ prc: 'hub/v1/keypackage/upload', param: { keyPackages: ['kp-1'] }, did: TARGET }),
    )
    const result = await (handlers['hub/v1/keypackage/fetch'] as any)(
      reqCtx({ prc: 'hub/v1/keypackage/fetch', param: { did: TARGET, count: 3 } }),
    )

    expect(result).toEqual({ keyPackages: ['kp-1'] })
    expect(seen).toEqual([{ method: 'fetchLastResortKeyPackage', did: TARGET, error: boom }])
  })

  test('with no hook wired, the failure reaches a default-configured logger', async () => {
    const boom = new Error('fetchLastResortKeyPackage is not a function')
    const store = failingStore('fetchLastResortKeyPackage', boom)
    const error = vi.fn()
    setup(getDefaultConfig({ console: { error } as unknown as Console }))
    try {
      const handlers = createHandlers({
        serverDID: 'did:key:hub',
        store,
        registry: new HubClientRegistry(),
      })
      await (handlers['hub/v1/keypackage/upload'] as any)(
        reqCtx({ prc: 'hub/v1/keypackage/upload', param: { keyPackages: ['kp-1'] }, did: TARGET }),
      )
      await (handlers['hub/v1/keypackage/fetch'] as any)(
        reqCtx({ prc: 'hub/v1/keypackage/fetch', param: { did: TARGET, count: 3 } }),
      )
      expect(error).toHaveBeenCalledOnce()
    } finally {
      reset()
    }
  })

  test('with no hook wired, the failure is reported under ["kumiai", "hub-server"] with the top-up consequence', async () => {
    const boom = new Error('fetchLastResortKeyPackage is not a function')
    const store = failingStore('fetchLastResortKeyPackage', boom)
    const records: Array<CapturedRecord> = []
    setupCapture(records)
    try {
      const handlers = createHandlers({
        serverDID: 'did:key:hub',
        store,
        registry: new HubClientRegistry(),
      })
      await (handlers['hub/v1/keypackage/upload'] as any)(
        reqCtx({ prc: 'hub/v1/keypackage/upload', param: { keyPackages: ['kp-1'] }, did: TARGET }),
      )
      await (handlers['hub/v1/keypackage/fetch'] as any)(
        reqCtx({ prc: 'hub/v1/keypackage/fetch', param: { did: TARGET, count: 3 } }),
      )
      expect(records).toHaveLength(1)
      expect(records[0]?.category).toEqual(['kumiai', 'hub-server'])
      expect(records[0]?.level).toBe('error')
      expect(records[0]?.message).toContain('without the last-resort top-up')
    } finally {
      reset()
    }
  })

  test('a hook that throws does not fail the request', async () => {
    const store = failingStore('fetchLastResortKeyPackage', new Error('boom'))
    const handlers = createHandlers({
      serverDID: 'did:key:hub',
      store,
      registry: new HubClientRegistry(),
      onStoreError: () => {
        throw new Error('the host reporting path is itself broken')
      },
    })

    await (handlers['hub/v1/keypackage/upload'] as any)(
      reqCtx({ prc: 'hub/v1/keypackage/upload', param: { keyPackages: ['kp-1'] }, did: TARGET }),
    )
    const result = await (handlers['hub/v1/keypackage/fetch'] as any)(
      reqCtx({ prc: 'hub/v1/keypackage/fetch', param: { did: TARGET, count: 3 } }),
    )
    expect(result).toEqual({ keyPackages: ['kp-1'] })
  })
})

describe('an ack the store refused is reported without stopping the loop', () => {
  function receiveCtx(params: {
    acks: ReadableStream<{ ack: Array<string> }>
    writable: WritableStream<StoredMessage>
    signal: AbortSignal
  }) {
    return {
      message: {
        header: {},
        payload: { typ: 'channel', prc: 'hub/v1/receive', rid: '1', iss: RECEIVER },
      },
      param: {},
      signal: params.signal,
      writable: params.writable,
      readable: params.acks,
    } as never
  }

  test('the hook fires and the next ack is still attempted', async () => {
    const boom = new Error('ack column is gone')
    const store = createMemoryStore()
    const acked: Array<Array<string>> = []
    const failingAck: HubStore = new Proxy(store, {
      get(target, property, receiver) {
        if (property === 'ack') {
          return (params: { recipientDID: string; sequenceIDs: Array<string> }) => {
            acked.push(params.sequenceIDs)
            return Promise.reject(boom)
          }
        }
        return Reflect.get(target, property, receiver)
      },
    })
    const seen: Array<HubStoreErrorEvent> = []
    const handlers = createHandlers({
      serverDID: 'did:key:hub',
      store: failingAck,
      registry: new HubClientRegistry(),
      onStoreError: (event) => void seen.push(event),
    })

    const acks = new ReadableStream<{ ack: Array<string> }>({
      start(controller) {
        controller.enqueue({ ack: ['seq-1'] })
        controller.enqueue({ ack: ['seq-2'] })
        controller.close()
      },
    })
    const writable = new WritableStream<StoredMessage>({
      write() {},
    })

    const controller = new AbortController()
    const done = (handlers['hub/v1/receive'] as any)(
      receiveCtx({ acks, writable, signal: controller.signal }),
    )
    await new Promise((resolve) => setTimeout(resolve, 20))
    controller.abort()
    await done

    expect(acked).toEqual([['seq-1'], ['seq-2']])
    expect(seen).toEqual([
      { method: 'ack', did: RECEIVER, error: boom },
      { method: 'ack', did: RECEIVER, error: boom },
    ])
  })

  test('with no hook wired, an ack failure is reported under ["kumiai", "hub-server"] with the ack consequence', async () => {
    const boom = new Error('ack column is gone')
    const store = createMemoryStore()
    const failingAck: HubStore = new Proxy(store, {
      get(target, property, receiver) {
        if (property === 'ack') {
          return () => Promise.reject(boom)
        }
        return Reflect.get(target, property, receiver)
      },
    })
    const records: Array<CapturedRecord> = []
    setupCapture(records)
    try {
      const handlers = createHandlers({
        serverDID: 'did:key:hub',
        store: failingAck,
        registry: new HubClientRegistry(),
      })
      const acks = new ReadableStream<{ ack: Array<string> }>({
        start(controller) {
          controller.enqueue({ ack: ['seq-1'] })
          controller.close()
        },
      })
      const writable = new WritableStream<StoredMessage>({ write() {} })
      const controller = new AbortController()
      const done = (handlers['hub/v1/receive'] as any)(
        receiveCtx({ acks, writable, signal: controller.signal }),
      )
      await new Promise((resolve) => setTimeout(resolve, 20))
      controller.abort()
      await done

      expect(records).toHaveLength(1)
      expect(records[0]?.category).toEqual(['kumiai', 'hub-server'])
      expect(records[0]?.level).toBe('error')
      expect(records[0]?.message).toContain('redelivers every frame forever')
      expect(records[0]?.message).toContain(`for ${RECEIVER}`)
    } finally {
      reset()
    }
  })
})

describe('a publish whose fan-out cannot read its subscribers still succeeds', () => {
  const payload = toB64(new TextEncoder().encode('hello'))

  test('the failure reaches the hook and the frame stays readable', async () => {
    const boom = new Error('subscriber index is gone')
    const store = failingStore('getSubscribers', boom)
    const seen: Array<HubStoreErrorEvent> = []
    const handlers = createHandlers({
      authorize: () => true,
      serverDID: 'did:key:hub',
      store,
      registry: new HubClientRegistry(),
      onStoreError: (event) => void seen.push(event),
    })

    await (handlers['hub/v1/subscribe'] as any)(
      reqCtx({ prc: 'hub/v1/subscribe', param: { topicID: 'topic-1' }, did: RECEIVER }),
    )
    const result = await (handlers['hub/v1/publish'] as any)(
      reqCtx({
        prc: 'hub/v1/publish',
        param: { topicID: 'topic-1', payload: payload, retain: 'log' },
      }),
    )

    expect(result).toMatchObject({ sequenceID: expect.any(String) })
    expect(seen).toEqual([{ method: 'getSubscribers', topicID: 'topic-1', error: boom }])

    const fetched = await (handlers['hub/v1/topic/fetch'] as any)(
      reqCtx({ prc: 'hub/v1/topic/fetch', param: { topicID: 'topic-1' }, did: RECEIVER }),
    )
    expect(fetched.messages).toHaveLength(1)
    expect(fetched.messages[0]).toMatchObject({ senderDID: REQUESTER, payload: payload })
  })

  test('a hook that throws does not fail the publish', async () => {
    const store = failingStore('getSubscribers', new Error('subscriber index is gone'))
    const handlers = createHandlers({
      authorize: () => true,
      serverDID: 'did:key:hub',
      store,
      registry: new HubClientRegistry(),
      onStoreError: () => {
        throw new Error('the host reporting path is itself broken')
      },
    })

    const result = await (handlers['hub/v1/publish'] as any)(
      reqCtx({
        prc: 'hub/v1/publish',
        param: { topicID: 'topic-1', payload: payload, retain: 'log' },
      }),
    )
    expect(result).toMatchObject({ sequenceID: expect.any(String) })
  })
})

describe('the purge consequence, exercised directly against the exported reporter', () => {
  test('with no hook wired, a purge failure is reported under ["kumiai", "hub-server"] with the purge consequence', () => {
    const boom = new Error('purge column is gone')
    const records: Array<CapturedRecord> = []
    setupCapture(records)
    try {
      const report = createStoreErrorReporter()
      report({ method: 'purge', error: boom })

      expect(records).toHaveLength(1)
      expect(records[0]?.category).toEqual(['kumiai', 'hub-server'])
      expect(records[0]?.level).toBe('error')
      expect(records[0]?.message).toContain('grows without bound')
    } finally {
      reset()
    }
  })
})

describe('the publish fan-out consequence, exercised directly against the exported reporter', () => {
  test('with no hook wired, a getSubscribers failure names the topic and the push-to-pull consequence', () => {
    const boom = new Error('subscriber index is gone')
    const records: Array<CapturedRecord> = []
    setupCapture(records)
    try {
      const report = createStoreErrorReporter()
      report({ method: 'getSubscribers', topicID: 'topic-1', error: boom })

      expect(records).toHaveLength(1)
      expect(records[0]?.category).toEqual(['kumiai', 'hub-server'])
      expect(records[0]?.level).toBe('error')
      expect(records[0]?.message).toContain('on topic topic-1')
      expect(records[0]?.message).toContain('degraded from push to pull')
    } finally {
      reset()
    }
  })
})

describe('key package counter failures', () => {
  test.each([1, 2])(
    'a counter failure on call %i refuses the fetch and consumes nothing',
    async (failedCall) => {
      const base = createMemoryStore()
      const boom = new Error('Counter unavailable')
      let calls = 0
      const store: HubStore = {
        ...base,
        consumeQuota: async (input) => {
          calls++
          if (calls === failedCall) throw boom
          return base.consumeQuota(input)
        },
      }
      await store.storeKeyPackage({ ownerDID: TARGET, keyPackage: 'ordinary' })
      await store.storeLastResortKeyPackage({ ownerDID: TARGET, keyPackage: 'last-resort' })
      const handlers = createHandlers({
        serverDID: 'did:key:hub',
        store,
        registry: new HubClientRegistry(),
      })
      await expect(
        (
          handlers['hub/v1/keypackage/fetch'] as RequestHandler<
            HubProtocol,
            'hub/v1/keypackage/fetch'
          >
        )(reqCtx({ prc: 'hub/v1/keypackage/fetch', param: { did: TARGET, count: 1 } })),
      ).rejects.toBe(boom)
      expect(calls).toBe(failedCall)
      expect(await store.countKeyPackages({ ownerDID: TARGET })).toBe(1)
    },
  )
})
