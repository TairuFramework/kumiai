import { HubErrors, type StoredMessage } from '@kumiai/hub-protocol'
import type {
  HubChainCapability,
  HubFetchTopicParams,
  HubPublishParams,
  LogHub,
} from '@kumiai/hub-tunnel'
import { FakeHub } from '@kumiai/rpc-testing'
import { fromUTF, toUTF } from '@sozai/codec'
import { describe, expect, test } from 'vitest'

import { createHubMux } from '../src/hub-mux.js'
import { InstalledProofUnavailableError } from '../src/proof-readiness.js'
import { DurableFakeHub } from './fixtures/durable-fake-hub.js'

const flush = () => new Promise((r) => setTimeout(r, 10))

describe('createHubMux', () => {
  test('disposal before startup never opens the receive lane', async () => {
    const base = new FakeHub()
    let receiveCalls = 0
    const mux = createHubMux({
      localDID: 'bob',
      hub: {
        subscribe: (request) => base.subscribe(request),
        publish: (request) => base.publish(request),
        fetchTopic: (request) => base.fetchTopic(request),
        receive: (request) => {
          receiveCalls++
          return base.receive(request)
        },
      },
    })
    await mux.dispose()
    mux.start()
    expect(receiveCalls).toBe(0)
  })

  test('registrations before startup are served by one receive pump', async () => {
    const base = new FakeHub()
    const hubCalls: Array<string> = []
    const mux = createHubMux({
      localDID: 'bob',
      hub: {
        subscribe: (request) => {
          hubCalls.push('subscribe')
          return base.subscribe(request)
        },
        publish: (request) => base.publish(request),
        fetchTopic: (request) => base.fetchTopic(request),
        receive: (request) => {
          hubCalls.push('receive')
          return base.receive(request)
        },
      },
    })
    const delivered = new Promise<StoredMessage>((resolve) => {
      mux.onInbound({
        topicID: 'topic:deferred',
        listener: (message, ack) => {
          ack()
          resolve(message)
        },
      })
    })
    mux.retainTopic('topic:retained')
    try {
      expect(hubCalls).toEqual([])
      mux.start()
      mux.start()
      await base.publish({
        senderDID: 'alice',
        topicID: 'topic:deferred',
        payload: fromUTF('early listener'),
      })
      expect((await delivered).payload).toEqual(fromUTF('early listener'))
      expect(hubCalls).toEqual(['receive', 'subscribe', 'subscribe'])
    } finally {
      await mux.dispose()
    }
  })

  test('waiting for an answer ends while the subscription still waits for a proof', async () => {
    const base = new FakeHub()
    let hasProof = false
    const armed = Promise.withResolvers<void>()
    let failure: Error = HubErrors.create('AUTHORIZATION_DENIED', { message: 'refused' })
    const mux = createHubMux({
      localDID: 'bob',
      onSubscribeFailed: () => {},
      hub: {
        subscribe: async (request) => {
          if (!hasProof) throw failure
          await base.subscribe(request)
        },
        publish: (request) => base.publish(request),
        fetchTopic: (request) => base.fetchTopic(request),
        receive: (request) => base.receive(request),
      },
    })
    mux.start()
    try {
      mux.retainTopic('topic:proof')
      await mux.waitForSubscription('topic:proof')
      failure = new InstalledProofUnavailableError({
        wait: () => armed.promise,
        isPending: () => !hasProof,
      })
      mux.rearmTopic('topic:proof')
      let isHeld = false
      const held = mux.waitForSubscription('topic:proof')?.then(() => {
        isHeld = true
      })
      await mux.waitForAnswer('topic:proof')
      await mux.waitForAnswer('topic:proof')
      expect(isHeld).toBe(false)
      hasProof = true
      armed.resolve()
      await held
      expect(isHeld).toBe(true)
      expect(mux.waitForAnswer('topic:proof')).toBeUndefined()
    } finally {
      await mux.dispose()
    }
  })

  test('waiting for an answer ends when the mux is disposed', async () => {
    const base = new FakeHub()
    const released = Promise.withResolvers<void>()
    const mux = createHubMux({
      localDID: 'bob',
      hub: {
        subscribe: () => released.promise,
        publish: (request) => base.publish(request),
        fetchTopic: (request) => base.fetchTopic(request),
        receive: (request) => base.receive(request),
      },
    })
    mux.start()
    mux.retainTopic('topic:held')
    const answered = mux.waitForAnswer('topic:held')
    expect(answered).toBeDefined()
    await mux.dispose()
    await answered
    released.resolve()
  })

  test('waiting for an answer ends when the subscription is released', async () => {
    const base = new FakeHub()
    const released = Promise.withResolvers<void>()
    const mux = createHubMux({
      localDID: 'bob',
      hub: {
        subscribe: () => released.promise,
        publish: (request) => base.publish(request),
        fetchTopic: (request) => base.fetchTopic(request),
        receive: (request) => base.receive(request),
      },
    })
    mux.start()
    const stop = mux.onInbound({ topicID: 'topic:held', listener: () => {} })
    const answered = mux.waitForAnswer('topic:held')
    expect(answered).toBeDefined()
    stop()
    await answered
    released.resolve()
    await mux.dispose()
  })

  test('mailbox view preserves store identity', async () => {
    const hub = new DurableFakeHub()
    const mux = createHubMux({ hub, localDID: 'bob' })
    mux.start()
    try {
      expect(await mux.mailbox.info?.()).toEqual(await hub.info())
    } finally {
      mux.dispose()
    }
  })

  test('forwards node without selecting one', async () => {
    const base = new FakeHub()
    let published: HubPublishParams | undefined
    let fetched: HubFetchTopicParams | undefined
    const rejected = new Error('recording hub refuses publication')
    const hub: LogHub = {
      subscribe: (params) => base.subscribe(params),
      receive: (params) => base.receive(params),
      publish: async (params) => {
        published = params
        throw rejected
      },
      fetchTopic: async (params) => {
        fetched = params
        return base.fetchTopic(params)
      },
    }
    const mux = createHubMux({ hub, localDID: 'bob' })
    mux.start()
    mux.retainTopic('topic:chain')
    mux.retainTopic('topic:plain')
    const transition = {
      rotation: new Uint8Array([1, 2]),
      handover: new Uint8Array([3, 4]),
      delegation: new Uint8Array([5, 6]),
    }
    const proof = async () => 'signed-proof'
    const payload = fromUTF('commit')
    try {
      await expect(
        mux.publish({
          topicID: 'topic:chain',
          node: 'P'.repeat(43),
          payload,
          retain: 'log',
          expectedHead: null,
          publishID: 'chain-commit',
          transition,
          proof,
        }),
      ).rejects.toBe(rejected)
      expect(published).toEqual({
        senderDID: 'bob',
        topicID: 'topic:chain',
        node: 'P'.repeat(43),
        payload,
        retain: 'log',
        expectedHead: null,
        publishID: 'chain-commit',
        transition,
        proof,
      })
      expect(published?.transition).toBe(transition)
      expect(published?.proof).toBe(proof)
      await expect(
        mux.fetchTopic({
          topicID: 'topic:chain',
          node: 'P'.repeat(43),
          after: '0000000000000001',
          limit: 2,
          proof,
          liveHead: true,
          bound: true,
        }),
      ).rejects.toThrow('This double does not support chain fetches')
      expect(fetched).toEqual({
        subscriberDID: 'bob',
        topicID: 'topic:chain',
        node: 'P'.repeat(43),
        after: '0000000000000001',
        limit: 2,
        proof,
        liveHead: true,
        bound: true,
      })
      expect(fetched?.proof).toBe(proof)
      await expect(mux.publish({ topicID: 'topic:plain', payload })).rejects.toBe(rejected)
      expect(published).toEqual({ senderDID: 'bob', topicID: 'topic:plain', payload })
      await mux.fetchTopic({ topicID: 'topic:plain' })
      expect(fetched).toEqual({ subscriberDID: 'bob', topicID: 'topic:plain' })
    } finally {
      await mux.dispose()
    }
  })

  test('listeners and mailbox sinks preserve node transition logPosition and acknowledgements', async () => {
    const base = new DurableFakeHub()
    const transition = { rotation: new Uint8Array([1]), handover: null, delegation: null }
    let delivered: StoredMessage | undefined
    const hub: LogHub = {
      subscribe: (params) => base.subscribe(params),
      publish: (params) => base.publish(params),
      fetchTopic: (params) => base.fetchTopic(params),
      receive: (params) => {
        const subscription = base.receive(params)
        return {
          ...subscription,
          async *[Symbol.asyncIterator]() {
            for await (const message of subscription) {
              delivered = { ...message, nodeID: 'P'.repeat(43), transition, logPosition: '42' }
              yield delivered
            }
          },
        }
      },
    }
    const mux = createHubMux({ hub, localDID: 'bob' })
    mux.start()
    let seen: StoredMessage | undefined
    let listenerAck: (() => void) | undefined
    mux.onInbound({
      topicID: 'topic:node',
      listener: (message, ack) => {
        seen = message
        listenerAck = ack
      },
    })
    const sink = mux.mailbox.receive({ subscriberDID: 'bob', topicID: 'topic:node' })
    try {
      const next = sink[Symbol.asyncIterator]().next()
      const published = await base.publish({
        senderDID: 'alice',
        topicID: 'topic:node',
        payload: new Uint8Array([2]),
      })
      const received = (await next).value
      expect(received).toBe(delivered)
      expect(seen).toBe(delivered)
      expect(received).toMatchObject({ nodeID: 'P'.repeat(43), transition, logPosition: '42' })
      listenerAck?.()
      expect(base.ackedCount('bob')).toBe(0)
      await sink.ack?.(published.sequenceID)
      expect(base.ackedCount('bob')).toBe(1)
    } finally {
      sink.return?.()
      await mux.dispose()
    }
  })

  test('chain is exposed from the hub', async () => {
    const unavailable = async (): Promise<never> => {
      throw new Error('unused chain operation')
    }
    const chain: HubChainCapability = {
      audience: 'did:example:hub',
      register: unavailable,
      bind: unavailable,
      prove: unavailable,
      info: unavailable,
      control: unavailable,
    }
    const hub = new FakeHub()
    const anchoredHub: LogHub = {
      chain,
      subscribe: (params) => hub.subscribe(params),
      receive: (params) => hub.receive(params),
      publish: (params) => hub.publish(params),
      fetchTopic: (params) => hub.fetchTopic(params),
    }
    const mux = createHubMux({ hub: anchoredHub, localDID: 'bob' })
    mux.start()
    const plain = createHubMux({ hub, localDID: 'carol' })
    plain.start()
    try {
      expect(mux.chain).toBe(chain)
      expect(plain.chain).toBeUndefined()
    } finally {
      await mux.dispose()
      await plain.dispose()
    }
  })

  test('bus.subscribe receives payloads published to the topic (one real subscribe)', async () => {
    const hub = new FakeHub()
    const mux = createHubMux({ hub, localDID: 'bob' })
    mux.start()
    const got: Array<string> = []
    const unsub = mux.bus.subscribe({
      topicID: 'topic:x',
      onMessage: (bytes) => got.push(toUTF(bytes)),
    })
    expect(hub.subscriberCount('topic:x')).toBe(1)

    await hub.publish({ senderDID: 'alice', topicID: 'topic:x', payload: fromUTF('m1') })
    await flush()
    expect(got).toEqual(['m1'])

    unsub()
    expect(hub.subscriberCount('topic:x')).toBe(1)
    await mux.dispose()
  })

  test('the last listener leaving does not unsubscribe', async () => {
    const hub = new FakeHub()
    const mux = createHubMux({ hub, localDID: 'bob' })
    mux.start()
    const a = mux.bus.subscribe({ topicID: 'topic:y', onMessage: () => {} })
    const b = mux.onInbound({ topicID: 'topic:y', listener: () => {} })
    expect(hub.subscriberCount('topic:y')).toBe(1)
    a()
    b()
    expect(hub.subscriberCount('topic:y')).toBe(1)
    await mux.dispose()
  })

  test('retainTopic subscribes with no listener and passes its options to the hub', async () => {
    const hub = new FakeHub()
    const mux = createHubMux({ hub, localDID: 'bob' })
    mux.start()
    mux.retainTopic('topic:r', { retention: 4321 })
    expect(hub.subscriberCount('topic:r')).toBe(1)
    expect(hub.requestedRetention('topic:r')).toBe(4321)
    await mux.dispose()
  })

  test('onInbound fires before sinks receive, exposing senderDID', async () => {
    const hub = new FakeHub()
    const mux = createHubMux({ hub, localDID: 'bob' })
    mux.start()
    const order: Array<string> = []
    const senders: Array<string> = []
    mux.onInbound({
      topicID: 'topic:z',
      listener: (msg: StoredMessage) => {
        order.push('onInbound')
        senders.push(msg.senderDID)
      },
    })
    const sub = mux.mailbox.receive({ subscriberDID: 'bob' })
    void (async () => {
      for await (const _msg of sub) order.push('sink')
    })()
    await flush()

    await hub.publish({ senderDID: 'alice', topicID: 'topic:z', payload: fromUTF('m') })
    await flush()
    expect(order).toEqual(['onInbound', 'sink'])
    expect(senders).toEqual(['alice'])
    sub.return?.()
    await mux.dispose()
  })

  test('hubLike.publish forwards the provided senderDID', async () => {
    const hub = new FakeHub()
    const mux = createHubMux({ hub, localDID: 'bob' })
    mux.start()
    const other = createHubMux({ hub, localDID: 'carol' })
    other.start()
    let seen: StoredMessage | undefined
    other.onInbound({
      topicID: 'topic:p',
      listener: (msg) => {
        seen = msg
      },
    })
    await mux.mailbox.publish({ senderDID: 'bob', topicID: 'topic:p', payload: fromUTF('hey') })
    await flush()
    expect(seen?.senderDID).toBe('bob')
    expect(toUTF(seen?.payload ?? new Uint8Array())).toBe('hey')
    await mux.dispose()
    await other.dispose()
  })

  test('dispose stops the drain and leaves the subscriptions standing', async () => {
    const hub = new FakeHub()
    const mux = createHubMux({ hub, localDID: 'bob' })
    mux.start()
    const got: Array<string> = []
    mux.bus.subscribe({ topicID: 'topic:q', onMessage: (bytes) => got.push(toUTF(bytes)) })
    expect(hub.subscriberCount('topic:q')).toBe(1)

    await mux.dispose()

    await hub.publish({ senderDID: 'alice', topicID: 'topic:q', payload: fromUTF('m1') })
    await flush()
    expect(got).toEqual([])

    expect(hub.subscriberCount('topic:q')).toBe(1)
  })

  test('a sink created inside an onInbound listener receives the triggering message (lazy-accept race)', async () => {
    const hub = new FakeHub()
    const mux = createHubMux({ hub, localDID: 'bob' })
    mux.start()
    const got: Array<string> = []
    let started = false
    mux.onInbound({
      topicID: 'topic:lazy',
      listener: () => {
        if (started) return
        started = true
        const sub = mux.mailbox.receive({ subscriberDID: 'bob' })
        void (async () => {
          for await (const msg of sub) got.push(toUTF(msg.payload))
        })()
      },
    })

    await hub.publish({ senderDID: 'alice', topicID: 'topic:lazy', payload: fromUTF('first') })
    await flush()
    expect(got).toEqual(['first'])
    await mux.dispose()
  })
})

test('all publication views check the gate at dispatch and preserve supplied nodes', async () => {
  const base = new FakeHub()
  const sent: Array<HubPublishParams> = []
  const hub: LogHub = {
    subscribe: (params) => base.subscribe(params),
    receive: (params) => base.receive(params),
    fetchTopic: (params) => base.fetchTopic(params),
    publish: async (params) => {
      sent.push(params)
      return { sequenceID: '1' }
    },
  }
  let gated = false
  const checked: Array<string | undefined> = []
  const mux = createHubMux({
    hub,
    localDID: 'alice',
    assertPublishing: (publication) => {
      checked.push(publication.node)
      if (gated) throw new Error('gated')
    },
  })
  mux.start()
  const frame = { topicID: 'app', payload: new Uint8Array([1]), node: 'parent' }
  try {
    await mux.bus.publish(frame)
    await mux.mailbox.publish({ senderDID: 'alice', ...frame })
    await mux.publish({ ...frame, retain: 'log' })
    expect(sent.map((publication) => publication.node)).toEqual(['parent', 'parent', 'parent'])
    gated = true
    await expect(mux.bus.publish(frame)).rejects.toThrow('gated')
    await expect(mux.mailbox.publish({ senderDID: 'alice', ...frame })).rejects.toThrow('gated')
    await expect(mux.publish({ ...frame, retain: 'log' })).rejects.toThrow('gated')
    expect(sent).toHaveLength(3)
    gated = false
    await mux.publish({ topicID: 'commit', payload: new Uint8Array([2]) })
    await mux.publish({ topicID: 'recovery', payload: new Uint8Array([3]) })
    expect(checked.slice(-2)).toEqual([undefined, undefined])
  } finally {
    await mux.dispose()
  }
})
