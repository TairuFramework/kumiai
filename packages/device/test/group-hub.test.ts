import type { HubProofFactory, LogHub } from '@kumiai/hub-tunnel'
import { expect, test, vi } from 'vitest'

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
