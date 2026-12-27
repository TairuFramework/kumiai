import { HTTPTransportErrors } from '@enkaku/http-fetch'
import { HubClientErrors } from '@kumiai/hub-client'
import { HubErrors } from '@kumiai/hub-protocol'
import type { HubProofFactory, LogHub } from '@kumiai/hub-tunnel'
import { expect, test, vi } from 'vitest'

import { DeviceErrors } from '../src/error-registry.js'
import { createGroupHub } from '../src/group-hub.js'

function fixture() {
  const pending = Promise.withResolvers<{ sequenceID: string }>()
  const returned = vi.fn()
  const hub: LogHub = {
    subscribe: vi.fn(async () => {}),
    unsubscribe: vi.fn(async () => {}),
    publish: vi.fn(() => pending.promise),
    fetchTopic: async () => ({ messages: [], head: null, oldest: null, gap: false }),
    receive: () => ({
      return: returned,
      [Symbol.asyncIterator]: () => ({ next: () => new Promise<never>(() => {}) }),
    }),
  }
  return { hub, pending, returned }
}

test('closing one group rejects its pending calls and leaves another view usable', async () => {
  const { hub, pending, returned } = fixture()
  const first = createGroupHub(hub)
  const second = createGroupHub(hub)
  const params = { senderDID: 'sender', topicID: 'topic', payload: new Uint8Array() }
  const sending = expect(first.hub.publish(params)).rejects.toThrow('disposed')
  const receiving = first.hub.receive({ subscriberDID: 'sender' })
  const reading = expect(receiving[Symbol.asyncIterator]().next()).rejects.toThrow('disposed')
  const surviving = second.hub.publish(params)
  await Promise.resolve()
  first.close()
  await sending
  await reading
  expect(returned).toHaveBeenCalledOnce()
  await expect(first.hub.publish(params)).rejects.toThrow('disposed')
  pending.resolve({ sequenceID: 'accepted' })
  await expect(surviving).resolves.toEqual({ sequenceID: 'accepted' })
  second.close()
})

test('subscription ownership remains scoped and late proof calls are rejected', async () => {
  const { hub } = fixture()
  let captured: HubProofFactory | undefined
  hub.publish = async (p) => {
    captured = p.proof
    return { sequenceID: 'accepted' }
  }
  const view = createGroupHub(hub)
  const owner = new AbortController()
  const request = { subscriberDID: 'sender', topicID: 'topic', ownerSignal: owner.signal }
  await view.hub.subscribe(request)
  const combined = vi.mocked(hub.subscribe).mock.calls[0]?.[0].ownerSignal
  expect(combined).not.toBe(owner.signal)
  await view.hub.unsubscribe?.({ ...request, ownerSignal: new AbortController().signal })
  expect(hub.unsubscribe).not.toHaveBeenCalled()
  await view.hub.unsubscribe?.(request)
  expect(hub.unsubscribe).toHaveBeenCalledWith({ ...request, ownerSignal: combined })
  const factory = vi.fn(async () => 'proof')
  await view.hub.publish({
    senderDID: 'sender',
    topicID: 'topic',
    payload: new Uint8Array(),
    proof: factory,
  })
  expect(await captured?.()).toBe('proof')
  view.close()
  expect(combined?.aborted).toBe(true)
  await expect(captured?.()).rejects.toThrow('disposed')
  expect(factory).toHaveBeenCalledOnce()
  expect('info' in view.hub).toBe(false)
  expect('events' in view.hub).toBe(false)
  expect('chain' in view.hub).toBe(false)
  expect('connectionGate' in view.hub).toBe(false)
  expect(view.hub.chain).toBeUndefined()
  expect(view.hub.connectionGate).toBeUndefined()
})

test('chain and connection gate identities are stable and pending calls cancel', async () => {
  const { hub } = fixture()
  const never = new Promise<never>(() => {})
  hub.connectionGate = { expectedStoreID: 'store', ready: () => never, drained: () => never }
  hub.chain = {
    audience: 'audience',
    register: () => never,
    bind: () => never,
    prove: () => never,
    info: () => never,
    control: () => never,
  }
  const view = createGroupHub(hub)
  const chain = view.hub.chain
  const gate = view.hub.connectionGate
  expect(chain).toBe(view.hub.chain)
  expect(gate).toBe(view.hub.connectionGate)
  expect(chain?.audience).toBe('audience')
  expect(gate?.expectedStoreID).toBe('store')
  const ready = expect(gate?.ready()).rejects.toThrow('disposed')
  const drained = expect(gate?.drained()).rejects.toThrow('disposed')
  const info = expect(chain?.info({ chainID: 'chain' })).rejects.toThrow('disposed')
  view.close()
  await Promise.all([ready, drained, info])
})

test('temporary subscription failures keep growing capped pauses and reset after success', async () => {
  vi.useFakeTimers()
  const random = vi.spyOn(Math, 'random').mockReturnValue(0.5)
  const { hub } = fixture()
  const subscribe = vi
    .mocked(hub.subscribe)
    .mockRejectedValue(HubClientErrors.create('HUB_UNREACHABLE'))
  const view = createGroupHub(hub)
  const request = { subscriberDID: 'sender', topicID: 'topic' }
  const result = Promise.resolve(view.hub.subscribe(request)).catch((error: unknown) => error)
  try {
    await vi.advanceTimersByTimeAsync(0)
    expect(subscribe).toHaveBeenCalledTimes(1)
    for (const [index, delay] of [
      250, 500, 1000, 2000, 4000, 8000, 16000, 20000, 20000,
    ].entries()) {
      await vi.advanceTimersByTimeAsync(delay - 1)
      expect(subscribe).toHaveBeenCalledTimes(index + 1)
      await vi.advanceTimersByTimeAsync(1)
      expect(subscribe).toHaveBeenCalledTimes(index + 2)
    }
    subscribe.mockResolvedValue(undefined)
    await vi.advanceTimersByTimeAsync(20000)
    await result
    expect(vi.getTimerCount()).toBe(0)
    subscribe.mockRejectedValueOnce(HubClientErrors.create('HUB_UNREACHABLE'))
    const next = view.hub.subscribe(request)
    await vi.advanceTimersByTimeAsync(249)
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    await next
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    view.close()
    await result
    random.mockRestore()
    vi.useRealTimers()
  }
})

test('manual retry resets a subscription pause and group disposal cancels it independently', async () => {
  vi.useFakeTimers()
  const random = vi.spyOn(Math, 'random').mockReturnValue(0.5)
  const { hub } = fixture()
  const subscribe = vi
    .mocked(hub.subscribe)
    .mockRejectedValue(HubClientErrors.create('HUB_UNREACHABLE'))
  const first = createGroupHub(hub)
  const second = createGroupHub(hub)
  const request = { subscriberDID: 'sender', topicID: 'topic' }
  const a = Promise.resolve(first.hub.subscribe(request)).catch((error: unknown) => error)
  const b = Promise.resolve(second.hub.subscribe(request)).catch((error: unknown) => error)
  try {
    await vi.advanceTimersByTimeAsync(250)
    expect(subscribe).toHaveBeenCalledTimes(4)
    first.retry()
    await vi.advanceTimersByTimeAsync(0)
    expect(subscribe).toHaveBeenCalledTimes(5)
    await vi.advanceTimersByTimeAsync(250)
    expect(subscribe).toHaveBeenCalledTimes(6)
    first.close()
    await a
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(250)
    expect(subscribe).toHaveBeenCalledTimes(7)
    second.close()
    await b
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    first.close()
    second.close()
    await Promise.all([a, b])
    random.mockRestore()
    vi.useRealTimers()
  }
})

test.each(['TOPIC_DENIED', 'AUTHORIZATION_DENIED', 'RETENTION_EXCEEDED'] as const)(
  'a final subscription refusal remains final: %s',
  async (reason) => {
    const { hub } = fixture()
    const error = HubErrors.create(reason)
    const subscribe = vi.mocked(hub.subscribe).mockRejectedValue(error)
    const view = createGroupHub(hub)
    try {
      await expect(view.hub.subscribe({ subscriberDID: 'sender', topicID: 'topic' })).rejects.toBe(
        error,
      )
      expect(subscribe).toHaveBeenCalledOnce()
    } finally {
      view.close()
    }
  },
)

test('subscription pauses use jitter and an owner abort removes the timer', async () => {
  vi.useFakeTimers()
  const random = vi.spyOn(Math, 'random').mockReturnValue(0)
  const { hub } = fixture()
  const subscribe = vi
    .mocked(hub.subscribe)
    .mockRejectedValue(HubClientErrors.create('HUB_UNREACHABLE'))
  const view = createGroupHub(hub)
  const owner = new AbortController()
  const error = new Error('left')
  const result = view.hub.subscribe({
    subscriberDID: 'sender',
    topicID: 'topic',
    ownerSignal: owner.signal,
  })
  const checked = expect(result).rejects.toBe(error)
  try {
    await vi.advanceTimersByTimeAsync(199)
    expect(subscribe).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1)
    expect(subscribe).toHaveBeenCalledTimes(2)
    owner.abort(error)
    await checked
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(60000)
    expect(subscribe).toHaveBeenCalledTimes(2)
  } finally {
    owner.abort(error)
    await checked
    view.close()
    random.mockRestore()
    vi.useRealTimers()
  }
})

test('a proof factory refusal stays final', async () => {
  const { hub } = fixture()
  const error = new Error('proof denied')
  vi.mocked(hub.subscribe).mockImplementation(async (params) => {
    await params.proof?.()
  })
  const view = createGroupHub(hub)
  try {
    await expect(
      view.hub.subscribe({
        subscriberDID: 'sender',
        topicID: 'topic',
        proof: async () => {
          throw error
        },
      }),
    ).rejects.toBe(error)
    expect(hub.subscribe).toHaveBeenCalledOnce()
  } finally {
    view.close()
  }
})

test.each(['TOPIC_NOT_BOUND', 'NODE_UNKNOWN'] as const)(
  'subscription reply %s reaches the binding caller without a retry',
  async (reason) => {
    vi.useFakeTimers()
    const { hub } = fixture()
    const error = HubErrors.create(reason)
    const subscribe = vi.mocked(hub.subscribe).mockRejectedValue(error)
    const view = createGroupHub(hub)
    const settled = vi.fn()
    const result = Promise.resolve(
      view.hub.subscribe({ subscriberDID: 'sender', topicID: 'topic', requireBound: 'chain' }),
    ).catch((error: unknown) => error)
    void result.then(settled)
    try {
      await vi.advanceTimersByTimeAsync(0)
      expect(settled).toHaveBeenCalledWith(error)
      expect(subscribe).toHaveBeenCalledOnce()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      view.close()
      await result
      vi.useRealTimers()
    }
  },
)

test.each([
  DeviceErrors.create('HUB_IDENTITY_MISMATCH', { message: 'Another hub answered' }),
  new Error('unclassified'),
  HubClientErrors.create('HUB_REPLY_INVALID'),
])('a failure that is not known to be temporary is passed on at once: %s', async (error) => {
  const { hub } = fixture()
  const subscribe = vi.mocked(hub.subscribe).mockRejectedValue(error)
  const view = createGroupHub(hub)
  await expect(
    view.hub.subscribe({ subscriberDID: 'did:key:zAlice', topicID: 'topic' }),
  ).rejects.toBe(error)
  expect(subscribe).toHaveBeenCalledOnce()
  view.close()
})

test('rate limited subscriptions retry with a pause', async () => {
  vi.useFakeTimers()
  const random = vi.spyOn(Math, 'random').mockReturnValue(0.5)
  const { hub } = fixture()
  const subscribe = vi.mocked(hub.subscribe).mockRejectedValueOnce(HubErrors.create('RATE_LIMITED'))
  const view = createGroupHub(hub)
  const result = Promise.resolve(
    view.hub.subscribe({ subscriberDID: 'sender', topicID: 'topic' }),
  ).then(
    () => 'accepted',
    (error: unknown) => error,
  )
  try {
    await vi.advanceTimersByTimeAsync(249)
    expect(subscribe).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1)
    expect(await result).toBe('accepted')
    expect(subscribe).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    view.close()
    random.mockRestore()
    vi.useRealTimers()
  }
})

test('subscription pauses remain jittered at the cap', async () => {
  vi.useFakeTimers()
  const random = vi.spyOn(Math, 'random').mockReturnValue(0.5)
  const { hub } = fixture()
  const subscribe = vi
    .mocked(hub.subscribe)
    .mockRejectedValue(HubClientErrors.create('HUB_UNREACHABLE'))
  const view = createGroupHub(hub)
  const result = Promise.resolve(
    view.hub.subscribe({ subscriberDID: 'sender', topicID: 'topic' }),
  ).catch((error: unknown) => error)
  try {
    await vi.advanceTimersByTimeAsync(31750)
    expect(subscribe).toHaveBeenCalledTimes(8)
    random.mockReturnValue(0)
    await vi.advanceTimersByTimeAsync(20000)
    expect(subscribe).toHaveBeenCalledTimes(9)
    await vi.advanceTimersByTimeAsync(15999)
    expect(subscribe).toHaveBeenCalledTimes(9)
    await vi.advanceTimersByTimeAsync(1)
    expect(subscribe).toHaveBeenCalledTimes(10)
  } finally {
    view.close()
    await result
    random.mockRestore()
    vi.useRealTimers()
  }
})

test('a stalled subscription is reported once and cleared when it succeeds', async () => {
  vi.useFakeTimers()
  const { hub } = fixture()
  const error = HTTPTransportErrors.create('HTTP_LIMITED')
  const subscribe = vi.mocked(hub.subscribe).mockRejectedValue(error)
  const onStalled = vi.fn()
  const view = createGroupHub(hub, onStalled)
  const first = view.hub.subscribe({ subscriberDID: 'sender', topicID: 'first' })
  const second = view.hub.subscribe({ subscriberDID: 'sender', topicID: 'second' })
  try {
    await vi.advanceTimersByTimeAsync(60_000)
    expect(onStalled.mock.calls).toEqual([[error]])
    subscribe.mockResolvedValue(undefined)
    await vi.advanceTimersByTimeAsync(25_000)
    await Promise.all([first, second])
    expect(onStalled.mock.calls).toEqual([[error], [null]])
  } finally {
    view.close()
    vi.useRealTimers()
  }
})
