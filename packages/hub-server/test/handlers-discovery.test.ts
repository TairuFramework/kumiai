import { discoveryTopic } from '@kumiai/hub-protocol'
import { expect, test, vi } from 'vitest'

import type { CreateHandlersParams } from '../src/handlers.js'
import { createHandlers } from '../src/handlers.js'
import { createMemoryStore } from '../src/memoryStore.js'
import { HubClientRegistry } from '../src/registry.js'
import { createTopicPolicy } from '../src/topic-policy.js'
import { deviceIdentity } from './fixtures/device.js'
import { publicHubError } from './public-hub-error.js'

const OWNER = 'did:key:owner'
const OTHER = 'did:key:other'
const topicID = discoveryTopic(OWNER)

function context(param: Record<string, unknown>, did = OWNER): never {
  return { param, message: { payload: { iss: did } } } as never
}

function setup(options: Partial<CreateHandlersParams> = {}) {
  const store = createMemoryStore()
  const handlers = createHandlers({
    serverDID: 'did:key:hub',
    store,
    registry: new HubClientRegistry(),
    discovery: {},
    ...options,
  })
  const subscribe = (did = OWNER) => handlers['hub/v1/subscribe'](context({ topicID }, did))
  const publish = (extra: Record<string, unknown> = {}, did = OTHER) =>
    handlers['hub/v1/publish'](context({ topicID, payload: 'YQ==', ...extra }, did))
  return { store, handlers, subscribe, publish }
}

const denied = publicHubError({
  code: 'KM04',
  reason: 'AUTHORIZATION_DENIED',
  message: 'Not authorized to publish to topic',
})

test('owner bypasses a denying hook and excludes other readers permanently', async () => {
  const authorize = vi.fn(() => false)
  const { store, handlers, subscribe, publish } = setup({ authorize })
  await subscribe()
  await expect(handlers['hub/v1/topic/fetch'](context({ topicID }))).resolves.toBeDefined()
  await expect(subscribe(OTHER)).rejects.toSatisfy(
    publicHubError({
      code: 'KM04',
      reason: 'TOPIC_DENIED',
      message: 'Not authorized to subscribe to topic',
    }),
  )
  await expect(handlers['hub/v1/topic/fetch'](context({ topicID }, OTHER))).rejects.toSatisfy(
    publicHubError({
      code: 'KM04',
      reason: 'TOPIC_DENIED',
      message: 'Not authorized to fetch topic',
    }),
  )
  await expect(publish()).resolves.toHaveProperty('sequenceID')
  await store.unsubscribe({ subscriberDID: OWNER, topicID })
  await expect(subscribe(OTHER)).rejects.toSatisfy(
    publicHubError({ code: 'KM04', reason: 'TOPIC_DENIED' }),
  )
  await expect(publish()).rejects.toSatisfy(denied)
  expect(authorize).not.toHaveBeenCalled()
})

test('permissive hook decides until ownership is recorded; discovery off ignores ownership', async () => {
  const authorize = vi.fn(() => true)
  const { store, subscribe, publish } = setup({ authorize })
  await subscribe(OTHER)
  await publish({ retain: 'log' })
  expect(authorize).toHaveBeenCalled()
  authorize.mockClear()
  await subscribe()
  expect(await store.getSubscribers({ topicID })).toEqual([OWNER])
  await expect(publish({ retain: 'log' })).rejects.toSatisfy(denied)
  expect(authorize).not.toHaveBeenCalled()
  const lookup = vi.spyOn(store, 'getDiscoveryOwner')
  const off = setup({ store, discovery: undefined, authorize }).handlers
  await off['hub/v1/subscribe'](context({ topicID }, OTHER))
  expect(lookup).not.toHaveBeenCalled()
})

test.each([false, 'throw'] as const)('sender refusal %s spends no quota', async (result) => {
  const error = new Error('sender failed')
  const onStoreError = vi.fn()
  const allowSender = vi.fn(() => {
    if (result === 'throw') throw error
    return false
  })
  const { store, subscribe, publish } = setup({ discovery: { allowSender }, onStoreError })
  await subscribe()
  const quota = vi.spyOn(store, 'consumeQuota')
  await expect(publish()).rejects.toSatisfy(denied)
  expect(quota).not.toHaveBeenCalled()
  expect(allowSender).toHaveBeenCalledWith({ senderDID: OTHER, ownerDID: OWNER })
  if (result === 'throw')
    expect(onStoreError).toHaveBeenCalledWith({ method: 'allowSender', did: OTHER, error })
  await expect(publish({}, OWNER)).resolves.toHaveProperty('sequenceID')
  expect(quota).not.toHaveBeenCalled()
})

test('quota is spent before the subscription and retention checks', async () => {
  const { store, subscribe, publish } = setup()
  await subscribe()
  await store.unsubscribe({ subscriberDID: OWNER, topicID })
  const quota = vi.spyOn(store, 'consumeQuota')
  await expect(publish()).rejects.toSatisfy(denied)
  expect(quota).toHaveBeenCalledExactlyOnceWith({
    charges: [
      { scope: 'discovery/sender', key: OTHER, amount: 1, limit: 30, windowMs: 60_000 },
      { scope: 'discovery/target', key: OWNER, amount: 1, limit: 60, windowMs: 60_000 },
      {
        scope: 'discovery/target-bytes',
        key: OWNER,
        amount: 1,
        limit: 16 * 1024 * 1024,
        windowMs: 60_000,
      },
    ],
  })
})

test.each(['maxPerSender', 'maxPerTarget', 'maxTargetBytes'] as const)(
  'enforces %s',
  async (field) => {
    const { subscribe, publish } = setup({ discovery: { limits: { [field]: 1 } } })
    await subscribe()
    await publish()
    await expect(publish()).rejects.toSatisfy(
      publicHubError({
        code: 'KM07',
        reason: 'RATE_LIMITED',
        message: 'Discovery publish rate limit exceeded',
      }),
    )
  },
)

test('empty payload omits the byte charge and owner remains mailbox only', async () => {
  const { subscribe, publish } = setup({ discovery: { limits: { maxTargetBytes: 0 } } })
  await subscribe()
  await expect(publish({ payload: '' })).resolves.toHaveProperty('sequenceID')
  await expect(publish({ retain: 'log' }, OWNER)).rejects.toSatisfy(denied)
})

test.each([-1, 0.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN, Number.POSITIVE_INFINITY])(
  'rejects invalid limits %s at creation',
  (value) => {
    for (const field of ['maxPerSender', 'maxPerTarget', 'maxTargetBytes', 'windowMs'])
      expect(() => setup({ discovery: { limits: { [field]: value } } })).toThrow(TypeError)
  },
)

test('long form peer issuer claims the topic of its normalised DID', async () => {
  const identity = await deviceIdentity()
  if (identity.longForm === undefined) throw new Error('Missing long form')
  const { store, handlers } = setup({ authorize: () => false })
  const topicID = discoveryTopic(identity.id)
  await handlers['hub/v1/subscribe'](context({ topicID }, identity.longForm))
  expect(await store.getDiscoveryOwner({ topicID })).toBe(identity.id)
})

test('wake owner bypasses hook and lookup; other readers are refused and errors reported', async () => {
  const { store, subscribe } = setup()
  await subscribe()
  const authorize = vi.fn(() => true)
  const reportStoreError = vi.fn()
  const policy = createTopicPolicy({
    serverDID: 'did:key:hub',
    store,
    registry: new HubClientRegistry(),
    discovery: {},
    authorize,
    reportStoreError,
  })
  const lookup = vi.spyOn(store, 'getDiscoveryOwner')
  expect(await policy.canWake({ did: OWNER, topicID, sequenceID: '1' })).toBe(true)
  expect(lookup).not.toHaveBeenCalled()
  expect(await policy.canWake({ did: OTHER, topicID, sequenceID: '1' })).toBe(false)
  const error = new Error('lookup failed')
  lookup.mockRejectedValue(error)
  expect(await policy.canWake({ did: OTHER, topicID, sequenceID: '1' })).toBe(false)
  expect(reportStoreError).toHaveBeenCalledWith({ method: 'wake', did: OTHER, error })
  expect(authorize).not.toHaveBeenCalled()
})

test('failed owner lookup never falls back to the hook for requests', async () => {
  const authorize = vi.fn(() => true)
  const { store, handlers, subscribe, publish } = setup({ authorize })
  const error = new Error('lookup failed')
  vi.spyOn(store, 'getDiscoveryOwner').mockRejectedValue(error)
  await expect(subscribe(OTHER)).rejects.toThrow('lookup failed')
  await expect(publish()).rejects.toThrow('lookup failed')
  await expect(handlers['hub/v1/topic/fetch'](context({ topicID }, OTHER))).rejects.toThrow(
    'lookup failed',
  )
  expect(authorize).not.toHaveBeenCalled()
})

test.each([0, 3_600_001])('rejects out of range window %s', (windowMs) => {
  expect(() => setup({ discovery: { limits: { windowMs } } })).toThrow(TypeError)
})

test('existing limiters run after sender admission and before discovery quota', async () => {
  const allowSender = vi.fn(() => true)
  const { store, subscribe, publish } = setup({
    discovery: { allowSender },
    rateLimits: { perDID: { rate: 0, burst: 1 } },
  })
  await subscribe()
  const quota = vi.spyOn(store, 'consumeQuota')
  await publish()
  await expect(publish()).rejects.toHaveProperty('message', 'Publish rate limit exceeded for DID')
  expect(allowSender).toHaveBeenCalledTimes(2)
  expect(quota).toHaveBeenCalledTimes(1)
})

test('claim stops live delivery to a removed reader', async () => {
  const { handlers, subscribe, publish } = setup({ authorize: () => true })
  await subscribe(OTHER)
  const written: Array<unknown> = []
  const controller = new AbortController()
  const done = handlers['hub/v1/receive']({
    param: {},
    message: { payload: { iss: OTHER } },
    signal: controller.signal,
    writable: new WritableStream({
      write: (frame) => {
        written.push(frame)
      },
    }),
    readable: new ReadableStream(),
  } as never)
  try {
    await publish({}, 'did:key:third')
    await vi.waitFor(() => expect(written).toHaveLength(1))
    await subscribe()
    await publish({}, 'did:key:third')
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(written).toHaveLength(1)
  } finally {
    controller.abort()
    await done
  }
})

test.each([OWNER, OTHER])(
  'queued delivery follows discovery ownership for %s despite host hook',
  async (did) => {
    const authorize = vi.fn(
      (request: { action: string }) => request.action === 'receive' || did === OTHER,
    )
    const { store, handlers, subscribe, publish } = setup({ authorize })
    await subscribe()
    await store.subscribe({ subscriberDID: OTHER, topicID })
    await publish({}, 'did:key:third')
    expect((await store.fetch({ recipientDID: did })).messages).toHaveLength(1)
    const written: Array<unknown> = []
    const controller = new AbortController()
    const done = handlers['hub/v1/receive']({
      param: {},
      message: { payload: { iss: did } },
      signal: controller.signal,
      writable: new WritableStream({
        write: (frame) => {
          written.push(frame)
        },
      }),
      readable: new ReadableStream(),
    } as never)
    try {
      if (did === OWNER) {
        await vi.waitFor(() => expect(written).toHaveLength(1))
      } else {
        await new Promise((resolve) => setTimeout(resolve, 20))
        expect(written).toHaveLength(0)
      }
      expect(authorize).toHaveBeenCalledExactlyOnceWith({ action: 'receive', did })
    } finally {
      controller.abort()
      await done
    }
  },
)

test.each(['subscribe', 'topic/fetch'] as const)(
  'unbound %s hook refusal preserves its default message and reason',
  async (action) => {
    for (const reason of [undefined, 'host policy refusal']) {
      const { handlers } = setup({
        discovery: undefined,
        authorize: () => ({ allow: false, reason }),
      })
      const request = context({ topicID: 'unbound' })
      const call =
        action === 'subscribe'
          ? handlers['hub/v1/subscribe'](request)
          : handlers['hub/v1/topic/fetch'](request)
      await expect(call).rejects.toSatisfy(
        publicHubError({
          code: 'KM04',
          reason: 'TOPIC_DENIED',
          message:
            reason ??
            (action === 'subscribe'
              ? 'Not authorized to subscribe to topic'
              : 'Not authorized to fetch topic'),
        }),
      )
    }
  },
)
