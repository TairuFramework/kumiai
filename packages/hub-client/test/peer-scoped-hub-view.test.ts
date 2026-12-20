import { randomIdentity } from '@kokuin/token'
import type { HubBaseUnsubscribeParams, MailboxHub } from '@kumiai/hub-tunnel'
import { expect, test, vi } from 'vitest'

import { createBufferedPeerHubView } from '../src/buffered-peer-hub-view.js'
import { createPeerScopedHubView } from '../src/peer-scoped-hub-view.js'
import { createRequestPacer } from '../src/request-pacer.js'
import { TopicSubscriptions } from '../src/topic-subscriptions.js'

test.each(['plain', 'buffered'] as const)(
  '%s view forwards replacement and overlapping owner registrations',
  async (kind) => {
    const subscribe = vi.fn(async () => {})
    const hub: MailboxHub = {
      publishSignal: new AbortController().signal,
      subscribe,
      publish: async () => ({ sequenceID: '1' }),
      receive: () => ({ async *[Symbol.asyncIterator]() {} }),
    }
    const params = { hub, peerDID: randomIdentity().id }
    const view =
      kind === 'plain'
        ? createPeerScopedHubView(params)
        : createBufferedPeerHubView({
            ...params,
            groupID: 'group',
            monotonicNow: () => 0,
            epochs: {
              inspectEpoch: () => undefined,
              currentEpoch: () => null,
              onEpochChanged: () => () => {},
            },
          })
    expect(view.publishSignal).toBe(hub.publishSignal)
    const request = { subscriberDID: params.peerDID, topicID: 'topic' }
    const a = new AbortController()
    const b = new AbortController()
    const c = new AbortController()
    const proof = async () => 'B'
    await view.subscribe({ ...request, ownerSignal: a.signal })
    await view.subscribe({ ...request, ownerSignal: b.signal, proof })
    expect(subscribe).toHaveBeenLastCalledWith({ ...request, ownerSignal: b.signal, proof })
    a.abort()
    b.abort()
    await view.subscribe({ ...request, ownerSignal: c.signal })
    expect(subscribe).toHaveBeenCalledTimes(3)
    await expect(view.subscribe({ ...request, ownerSignal: a.signal })).rejects.toBe(
      a.signal.reason,
    )
    expect(subscribe).toHaveBeenCalledTimes(3)
    await view.subscribe(request)
    await view.subscribe(request)
    expect(subscribe).toHaveBeenCalledTimes(4)
    if ('dispose' in view) view.dispose()
  },
)

test.each(['plain', 'buffered'] as const)(
  '%s view keeps the live proof across owner replacement and explicit release',
  async (kind) => {
    const topics = new TopicSubscriptions({
      pacer: createRequestPacer({ rate: 18, burst: 40, monotonicNow: () => 0 }),
      signal: new AbortController().signal,
      getClient: () => null,
      getConnection: () => 1,
      isDisposed: () => false,
    })
    const proofs: Array<string | undefined> = []
    const unsubscribe = vi.fn(({ topicID, ownerSignal }: HubBaseUnsubscribeParams) => {
      topics.release(topicID, ownerSignal)
    })
    const hub: MailboxHub = {
      subscribe: async ({ topicID, ...options }) => {
        topics.retain(topicID, options)
        proofs.push(await options.proof?.())
      },
      unsubscribe,
      publish: async () => ({ sequenceID: '1' }),
      receive: () => ({ async *[Symbol.asyncIterator]() {} }),
    }
    const params = { hub, peerDID: randomIdentity().id }
    const view =
      kind === 'plain'
        ? createPeerScopedHubView(params)
        : createBufferedPeerHubView({
            ...params,
            groupID: 'group',
            monotonicNow: () => 0,
            epochs: {
              inspectEpoch: () => undefined,
              currentEpoch: () => null,
              onEpochChanged: () => () => {},
            },
          })
    const request = { subscriberDID: params.peerDID, topicID: 'topic' }
    const a = new AbortController()
    const b = new AbortController()
    await view.subscribe({ ...request, ownerSignal: a.signal, proof: async () => 'A' })
    a.abort()
    await view.subscribe({ ...request, ownerSignal: b.signal, proof: async () => 'B' })
    expect(topics.has('topic')).toBe(true)
    expect(proofs).toEqual(['A', 'B'])
    await view.unsubscribe?.({ ...request, ownerSignal: b.signal })
    expect(unsubscribe).toHaveBeenCalledWith({ ...request, ownerSignal: b.signal })
    expect(topics.has('topic')).toBe(false)
    if ('dispose' in view) view.dispose()
  },
)
