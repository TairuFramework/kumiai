import { RetentionExceededError, type StoredMessage } from '@kumiai/hub-protocol'
import type {
  HubReceiveSubscription,
  LogHub,
  MailboxHub,
  MailboxHubEvents,
} from '@kumiai/hub-tunnel'
import { EventEmitter } from '@sozai/event'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { PeerDisposedError } from '../src/errors.js'
import type { HubMux } from '../src/hub-mux.js'
import * as muxModule from '../src/hub-mux.js'
import { commitTopic } from '../src/topic.js'
import { publishCommit } from './fixtures/commits.js'
import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import { hubWithAckOverride } from './fixtures/hub-with-ack-override.js'
import { memoryAuthenticator } from './fixtures/memory-group-mls.js'
import { makeMLSPeer, type TestPeer } from './fixtures/peer.js'

type PeerMailbox = MailboxHub & { readonly events: MailboxHubEvents }
type CreatePeerMailbox = (params: { mux: HubMux; localDID: string }) => PeerMailbox
const secret = new Uint8Array(32).fill(0x73)
const topicID = 'topic:peer-mailbox'
const members: Array<TestPeer> = []

async function setup(
  hub: LogHub = new DurableFakeHub(),
  localDID = 'bob',
  beforeStartup?: (mailbox: PeerMailbox) => void,
  networkAllowed?: () => boolean,
) {
  const path = '../src/peer-mailbox.js'
  const module = await import(path).catch(() => ({}))
  expect(typeof module.createPeerMailbox).toBe('function')
  const createPeerMailbox = module.createPeerMailbox as CreatePeerMailbox
  // Capture the real peer's mux until the public peer accessor is installed.
  const receive = vi.spyOn(hub, 'receive')
  const originalCreateMux = muxModule.createHubMux
  const createMux = vi.spyOn(muxModule, 'createHubMux').mockImplementation((params) => {
    return originalCreateMux({
      ...params,
      networkAllowed: () => (params.networkAllowed?.() ?? true) && (networkAllowed?.() ?? true),
    })
  })
  const member = makeMLSPeer(hub, localDID, secret, {
    members: ['alice', localDID],
    onSubscribeFailed: () => {},
  })
  members.push(member)
  const mux = createMux.mock.results.at(-1)?.value as HubMux
  createMux.mockRestore()
  const mailbox = createPeerMailbox({ mux, localDID })
  beforeStartup?.(mailbox)
  await expect.poll(() => receive.mock.calls.length).toBe(1)
  await expect.poll(() => member.peer.anchorEpoch()).toBe(1)
  return { member, mux, mailbox, createPeerMailbox }
}

async function advance(hub: LogHub, member: TestPeer) {
  await publishCommit({
    hub,
    senderDID: 'alice',
    recoverySecret: secret,
    epoch: 1,
    authenticator: memoryAuthenticator(member.mls),
    adds: ['carol'],
  })
  await expect.poll(() => member.peer.anchorEpoch()).toBe(2)
  expect(member.mls.leaves()).toContain('carol')
}

async function expectDone(next: Promise<IteratorResult<StoredMessage>>) {
  let result: IteratorResult<StoredMessage> | undefined
  void next.then((value) => {
    result = value
  })
  await expect.poll(() => result?.done).toBe(true)
  expect(result).toMatchObject({ done: true })
}

afterEach(async () => {
  await Promise.all(members.splice(0).map(({ peer }) => peer.dispose()))
  vi.restoreAllMocks()
})

describe('peer mailbox', () => {
  test('subscribe settles after admission and propagates refusal', async () => {
    const inner = new DurableFakeHub()
    const admission = Promise.withResolvers<void>()
    const entered = Promise.withResolvers<void>()
    const refusal = new RetentionExceededError('mailbox retention refused')
    const hub: LogHub = {
      ...hubWithAckOverride(inner, (subscription, id) => subscription.ack?.(id)),
      subscribe: async (params) => {
        if (params.topicID === topicID) {
          entered.resolve()
          await admission.promise
        }
        if (params.topicID === 'topic:refused') throw refusal
        inner.subscribe(params)
      },
    }
    const { mailbox } = await setup(hub)
    let settled = false
    const subscribed = Promise.resolve(mailbox.subscribe({ subscriberDID: 'bob', topicID })).then(
      () => {
        settled = true
      },
    )
    await entered.promise
    // Flush promise continuations at the admission barrier, without a wall-clock sleep.
    await Promise.resolve()
    await Promise.resolve()
    expect(settled, 'subscription must remain pending before hub admission').toBe(false)
    admission.resolve()
    await subscribed
    expect(settled).toBe(true)
    await expect(
      mailbox.subscribe({ subscriberDID: 'bob', topicID: 'topic:refused' }),
    ).rejects.toBe(refusal)
  })

  test('a mailbox subscription requested before startup awaits admission', async () => {
    const hub = new DurableFakeHub()
    const receive = vi.spyOn(hub, 'receive')
    let admitted = false
    const { mailbox } = await setup(hub, 'bob', (mailbox) => {
      expect(receive).not.toHaveBeenCalled()
      void Promise.resolve(mailbox.subscribe({ subscriberDID: 'bob', topicID })).then(
        () => {
          admitted = true
        },
        () => {},
      )
    })
    await expect.poll(() => admitted).toBe(true)
    const subscription = mailbox.receive({ subscriberDID: 'bob', topicID })
    await hub.publish({ senderDID: 'alice', topicID, payload: new Uint8Array([6]) })
    expect((await subscription[Symbol.asyncIterator]().next()).value.payload).toEqual(
      new Uint8Array([6]),
    )
  })

  test('retention passes through and never downgrades peer topics', async () => {
    const hub = new DurableFakeHub()
    const subscribe = vi.spyOn(hub, 'subscribe')
    const unsubscribe = vi.spyOn(hub, 'unsubscribe')
    const { mailbox, member } = await setup(hub)
    const groupTopic = commitTopic(secret)
    await mailbox.subscribe({ subscriberDID: 'bob', topicID: groupTopic, retention: 2_592_000 })
    expect(subscribe).toHaveBeenCalledWith({
      subscriberDID: 'bob',
      topicID: groupTopic,
      retention: 2_592_000,
    })
    const calls = subscribe.mock.calls.filter(([request]) => request.topicID === groupTopic).length
    await mailbox.subscribe({ subscriberDID: 'bob', topicID: groupTopic, retention: 60 })
    expect(subscribe.mock.calls.filter(([request]) => request.topicID === groupTopic)).toHaveLength(
      calls,
    )
    await mailbox.unsubscribe?.({ subscriberDID: 'bob', topicID: groupTopic })
    await mailbox.unsubscribe?.({ subscriberDID: 'bob', topicID: groupTopic })
    await mailbox.unsubscribe?.({ subscriberDID: 'bob', topicID: groupTopic })
    expect(unsubscribe).not.toHaveBeenCalled()
    await advance(hub, member)
  })

  test('an explicit retention request preserves a subscription held at the hub default', async () => {
    const hub = new DurableFakeHub()
    const subscribe = vi.spyOn(hub, 'subscribe')
    const { mailbox, member } = await setup(hub)
    await mailbox.subscribe({ subscriberDID: 'bob', topicID })
    expect(subscribe.mock.calls.filter(([request]) => request.topicID === topicID)).toEqual([
      [{ subscriberDID: 'bob', topicID }],
    ])
    await mailbox.subscribe({ subscriberDID: 'bob', topicID, retention: 60 })
    expect(
      subscribe.mock.calls.filter(([request]) => request.topicID === topicID),
      'an unknown hub default must not be replaced by explicit retention',
    ).toEqual([[{ subscriberDID: 'bob', topicID }]])
    await advance(hub, member)
  })

  test('unsubscribe releases only the caller holds', async () => {
    const hub = new DurableFakeHub()
    const unsubscribe = vi.spyOn(hub, 'unsubscribe')
    const { mailbox, mux, createPeerMailbox } = await setup(hub)
    const other = createPeerMailbox({ mux, localDID: 'bob' })
    await mailbox.subscribe({ subscriberDID: 'bob', topicID })
    await other.subscribe({ subscriberDID: 'bob', topicID })
    await mailbox.unsubscribe?.({ subscriberDID: 'bob', topicID })
    await mailbox.unsubscribe?.({ subscriberDID: 'bob', topicID })
    expect(unsubscribe).not.toHaveBeenCalled()
    const received = other.receive({ subscriberDID: 'bob', topicID })
    await hub.publish({ senderDID: 'alice', topicID, payload: new Uint8Array([3]) })
    expect((await received[Symbol.asyncIterator]().next()).value.payload).toEqual(
      new Uint8Array([3]),
    )
    await other.unsubscribe?.({ subscriberDID: 'bob', topicID })
    expect(unsubscribe).toHaveBeenCalledExactlyOnceWith({ subscriberDID: 'bob', topicID })
  })

  test('resubscribe waits for an in-flight final unsubscribe', async () => {
    const inner = new DurableFakeHub()
    const entered = Promise.withResolvers<void>()
    const released = Promise.withResolvers<void>()
    const subscribe = vi.fn(inner.subscribe.bind(inner))
    const hub: LogHub = {
      ...hubWithAckOverride(inner, (subscription, id) => subscription.ack?.(id)),
      subscribe,
      unsubscribe: async (params) => {
        entered.resolve()
        await released.promise
        inner.unsubscribe(params)
      },
    }
    const { mailbox } = await setup(hub)
    await mailbox.subscribe({ subscriberDID: 'bob', topicID })
    const closing = mailbox.unsubscribe?.({ subscriberDID: 'bob', topicID })
    await entered.promise
    const reopening = mailbox.subscribe({ subscriberDID: 'bob', topicID })
    try {
      expect(
        subscribe.mock.calls.filter(([request]) => request.topicID === topicID),
        'readmission must follow the final unsubscribe',
      ).toHaveLength(1)
    } finally {
      released.resolve()
      await closing
      await reopening
    }
    const subscription = mailbox.receive({ subscriberDID: 'bob', topicID })
    await hub.publish({ senderDID: 'alice', topicID, payload: new Uint8Array([9]) })
    expect((await subscription[Symbol.asyncIterator]().next()).value.payload).toEqual(
      new Uint8Array([9]),
    )
  })

  test('a refused retention upgrade leaves the peer subscription usable', async () => {
    const hub = new DurableFakeHub()
    const { mailbox, member } = await setup(hub)
    await expect(
      mailbox.subscribe({
        subscriberDID: 'bob',
        topicID: commitTopic(secret),
        retention: 2_592_001,
      }),
    ).rejects.toBeInstanceOf(RetentionExceededError)
    await advance(hub, member)
  })

  test('a deferred refused upgrade leaves the peer subscription usable', async () => {
    const hub = new DurableFakeHub()
    const subscribe = vi.spyOn(hub, 'subscribe')
    let allowed = true
    const { mailbox, member, mux } = await setup(hub, 'bob', undefined, () => allowed)
    const groupTopic = commitTopic(secret)
    const before = subscribe.mock.calls.filter(([request]) => request.topicID === groupTopic)
    expect(before).toHaveLength(1)
    allowed = false
    const refused = expect(
      mailbox.subscribe({ subscriberDID: 'bob', topicID: groupTopic, retention: 2_592_001 }),
    ).rejects.toBeInstanceOf(RetentionExceededError)
    expect(subscribe.mock.calls.filter(([request]) => request.topicID === groupTopic)).toEqual(
      before,
    )
    allowed = true
    mux.resume()
    await refused
    expect(subscribe.mock.calls.filter(([request]) => request.topicID === groupTopic)).toEqual([
      ...before,
      [{ subscriberDID: 'bob', topicID: groupTopic, retention: 2_592_001 }],
    ])
    await expect(
      mux.publish({ topicID: groupTopic, payload: new Uint8Array([9]), retain: 'log' }),
      'the admitted topic must remain publishable after a deferred upgrade refusal',
    ).resolves.toHaveProperty('sequenceID')
    await expect(
      mux.fetchTopic({ topicID: groupTopic }),
      'the admitted topic must remain fetchable after a deferred upgrade refusal',
    ).resolves.toHaveProperty('messages')
    await advance(hub, member)
  })

  test('unsubscribe during admission preserves the admission result', async () => {
    const inner = new DurableFakeHub()
    const entered = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const refusal = new RetentionExceededError('admission refused while closing')
    const hub: LogHub = {
      ...hubWithAckOverride(inner, (subscription, id) => subscription.ack?.(id)),
      subscribe: async (params) => {
        if (params.topicID === topicID) {
          entered.resolve()
          await finish.promise
          throw refusal
        }
        inner.subscribe(params)
      },
    }
    const { mailbox } = await setup(hub)
    const subscribed = mailbox.subscribe({ subscriberDID: 'bob', topicID })
    await entered.promise
    const closing = mailbox.unsubscribe?.({ subscriberDID: 'bob', topicID })
    const rejected = expect(subscribed).rejects.toBe(refusal)
    finish.resolve()
    await rejected
    await closing
  })

  test('a refused concurrent upgrade does not refuse a different retention request', async () => {
    const inner = new DurableFakeHub()
    const entered = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const hub: LogHub = {
      ...hubWithAckOverride(inner, (subscription, id) => subscription.ack?.(id)),
      subscribe: async (params) => {
        if (params.topicID === topicID && params.retention === 2_592_001) {
          entered.resolve()
          await finish.promise
        }
        inner.subscribe(params)
      },
    }
    const { mailbox } = await setup(hub)
    await mailbox.subscribe({ subscriberDID: 'bob', topicID, retention: 60 })
    const rejected = expect(
      mailbox.subscribe({
        subscriberDID: 'bob',
        topicID,
        retention: 2_592_001,
      }),
    ).rejects.toBeInstanceOf(RetentionExceededError)
    await entered.promise
    const admitted = expect(
      mailbox.subscribe({
        subscriberDID: 'bob',
        topicID,
        retention: 120,
      }),
    ).resolves.toBeUndefined()
    finish.resolve()
    await rejected
    await admitted
  })

  test('receive shares the lane', async () => {
    const hub = new DurableFakeHub()
    const receive = vi.spyOn(hub, 'receive')
    const { mailbox, member } = await setup(hub)
    await mailbox.subscribe({ subscriberDID: 'bob', topicID })
    const received = mailbox.receive({ subscriberDID: 'bob', topicID })
    await hub.publish({ senderDID: 'alice', topicID, payload: new Uint8Array([7]) })
    expect((await received[Symbol.asyncIterator]().next()).value.payload).toEqual(
      new Uint8Array([7]),
    )
    expect(receive).toHaveBeenCalledExactlyOnceWith({ subscriberDID: 'bob' })
    await advance(hub, member)
  })

  test('lane end and dispose end mailbox receives', async () => {
    const inner = new DurableFakeHub()
    let upstream: HubReceiveSubscription | undefined
    const hub: LogHub = {
      ...hubWithAckOverride(inner, (subscription, id) => subscription.ack?.(id)),
      receive: (params) => {
        upstream = inner.receive(params)
        return upstream
      },
    }
    const { mailbox, member } = await setup(hub)
    const pending = mailbox
      .receive({ subscriberDID: 'bob', topicID })
      [Symbol.asyncIterator]()
      .next()
    upstream?.return?.()
    await expectDone(pending)
    const afterEnd = mailbox.receive({ subscriberDID: 'bob', topicID })
    await expectDone(afterEnd[Symbol.asyncIterator]().next())
    await member.peer.dispose()
    const afterDispose = mailbox.receive({ subscriberDID: 'bob', topicID })
    await expectDone(afterDispose[Symbol.asyncIterator]().next())
    await expect(
      mailbox.publish({ senderDID: 'bob', topicID, payload: new Uint8Array([1]) }),
    ).rejects.toBeInstanceOf(PeerDisposedError)

    const live = await setup()
    const waiting = live.mailbox
      .receive({ subscriberDID: 'bob', topicID })
      [Symbol.asyncIterator]()
      .next()
    await live.member.peer.dispose()
    await expectDone(waiting)
    await expectDone(
      live.mailbox.receive({ subscriberDID: 'bob', topicID })[Symbol.asyncIterator]().next(),
    )
  })

  test('wrong DID and unscoped receive are refused', async () => {
    const { mailbox } = await setup()
    await expect(
      Promise.resolve().then(() => mailbox.subscribe({ subscriberDID: 'alice', topicID })),
    ).rejects.toBeInstanceOf(TypeError)
    await expect(
      Promise.resolve().then(() => mailbox.unsubscribe?.({ subscriberDID: 'alice', topicID })),
    ).rejects.toBeInstanceOf(TypeError)
    expect(() => mailbox.receive({ subscriberDID: 'alice', topicID })).toThrow(TypeError)
    expect(() => mailbox.receive({ subscriberDID: 'bob' })).toThrow(TypeError)
  })

  test('subscriber DID aliases normalize to the peer identity', async () => {
    const hub = new DurableFakeHub()
    const short = 'did:peer:4zBobShort'
    const long = 'did:peer:4zBobShort:eyLongFormSuffix'
    const { mailbox } = await setup(hub, long)
    await expect(
      Promise.resolve(mailbox.subscribe({ subscriberDID: short, topicID })),
    ).resolves.toBeUndefined()
    const received = mailbox.receive({ subscriberDID: long, topicID })
    await hub.publish({ senderDID: 'alice', topicID, payload: new Uint8Array([4]) })
    expect((await received[Symbol.asyncIterator]().next()).value.payload).toEqual(
      new Uint8Array([4]),
    )
    await mailbox.unsubscribe?.({ subscriberDID: short, topicID })
  })

  test('publish refuses a sender DID outside the peer identity', async () => {
    const hub = new DurableFakeHub()
    const publish = vi.spyOn(hub, 'publish')
    const { mailbox } = await setup(hub)
    const before = publish.mock.calls.length
    await expect(
      Promise.resolve().then(() => {
        return mailbox.publish({ senderDID: 'alice', topicID, payload: new Uint8Array([1]) })
      }),
      'publish must validate the sender before invoking the hub',
    ).rejects.toBeInstanceOf(TypeError)
    expect(publish).toHaveBeenCalledTimes(before)
  })

  test('sender DID aliases normalize to the peer identity', async () => {
    const hub = new DurableFakeHub()
    const publish = vi.spyOn(hub, 'publish')
    const short = 'did:peer:4zBobShort'
    const long = 'did:peer:4zBobShort:eyLongFormSuffix'
    const { mailbox } = await setup(hub, long)
    for (const senderDID of [short, long]) {
      await expect(
        mailbox.publish({ senderDID, topicID, payload: new Uint8Array([4]) }),
      ).resolves.toHaveProperty('sequenceID')
      expect(publish).toHaveBeenLastCalledWith({
        senderDID,
        topicID,
        payload: new Uint8Array([4]),
      })
    }
  })

  test('sink overflow abandons without stalling the group', async () => {
    const inner = new DurableFakeHub()
    const acked: Array<string> = []
    const hub = hubWithAckOverride(inner, (subscription, id) => {
      acked.push(id)
      return subscription.ack?.(id)
    })
    const report = vi.spyOn(console, 'error').mockImplementation(() => {})
    const { mailbox, member, mux } = await setup(hub)
    await mailbox.subscribe({ subscriberDID: 'bob', topicID })
    const slow = mailbox.receive({ subscriberDID: 'bob', topicID })
    const secondSlow = mailbox.receive({ subscriberDID: 'bob', topicID })
    // Another holder releases after the overflow, exercising abandonment across shared claims.
    const peerAcks: Array<() => void> = []
    mux.onInbound(topicID, (_message, ack) => {
      peerAcks.push(ack)
    })
    const positions: Array<string> = []
    for (let i = 0; i < 1001; i++) {
      positions.push(
        (await hub.publish({ senderDID: 'alice', topicID, payload: new Uint8Array([1]) }))
          .sequenceID,
      )
    }
    await expect.poll(() => peerAcks.length).toBe(1001)
    expect(report).toHaveBeenCalledTimes(2)
    positions.push(
      (await hub.publish({ senderDID: 'alice', topicID, payload: new Uint8Array([2]) })).sequenceID,
    )
    await advance(hub, member)
    expect(peerAcks).toHaveLength(1002)
    for (const ack of peerAcks) ack()
    expect(report).toHaveBeenCalledTimes(2)
    for (const subscription of [slow, secondSlow]) {
      const iterator = subscription[Symbol.asyncIterator]()
      for (let i = 0; i < 1000; i++) {
        const next = await iterator.next()
        expect(next.done).toBe(false)
        expect(next.value.sequenceID).toBe(positions[i])
        await subscription.ack?.(next.value.sequenceID)
      }
      let extra: IteratorResult<StoredMessage> | undefined
      const next = iterator.next().then((result) => {
        extra = result
        return result
      })
      await Promise.resolve()
      expect(extra, 'the sink must queue at most 1000 messages').toBeUndefined()
      subscription.return?.()
      await expectDone(next)
    }
    expect(acked.filter((id) => positions.includes(id))).toEqual(positions.slice(0, 1000))
    expect(acked).not.toContain(positions[1000])
    expect(acked).not.toContain(positions[1001])
  })

  test('upstream events are forwarded', async () => {
    const inner = new DurableFakeHub()
    const events: MailboxHubEvents = new EventEmitter()
    const hub: LogHub = {
      ...hubWithAckOverride(inner, (subscription, id) => subscription.ack?.(id)),
      events,
    }
    const { mailbox } = await setup(hub)
    const observed: Array<unknown> = []
    mailbox.events.on('status', (event) => {
      observed.push(event)
    })
    for (const type of ['reconnecting', 'connected', 'disconnected'] as const) {
      await events.emit('status', { type })
    }
    expect(observed).toEqual([
      { type: 'reconnecting' },
      { type: 'connected' },
      { type: 'disconnected' },
    ])
  })
})
