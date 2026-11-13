import { setImmediate as nextTurn } from 'node:timers/promises'
import { RetentionExceededError, type StoredMessage } from '@kumiai/hub-protocol'
import type { HubReceiveSubscription, LogHub, MailboxHubEvents } from '@kumiai/hub-tunnel'
import { createMemorySourceWireAuthority } from '@kumiai/rpc-conformance'
import { EventEmitter } from '@sozai/event'
import { type LogRecord, reset, setup as setupLogging } from '@sozai/log'
import { afterEach, describe, expect, onTestFinished, test, vi } from 'vitest'

import { PeerDisposedError } from '../src/errors.js'
import type { HubMux, SubscribeFailure } from '../src/hub-mux.js'
import * as muxModule from '../src/hub-mux.js'
import type { PeerMailbox } from '../src/index.js'
import {
  DEFAULT_APP_LOG_RETENTION_SECONDS,
  DEFAULT_COMMIT_LOG_RETENTION_SECONDS,
} from '../src/peer.js'
import { createPeerMailbox } from '../src/peer-mailbox.js'
import type { SourceWireGate } from '../src/source-wire.js'
import { APP_TOPIC_LABEL, commitTopic, protocolTopic } from '../src/topic.js'
import { publishCommit } from './fixtures/commits.js'
import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import { fakeEpochSecret } from './fixtures/fake-crypto.js'
import { hubWithAckOverride } from './fixtures/hub-with-ack-override.js'
import { memoryAuthenticator } from './fixtures/memory-group-mls.js'
import { makeMLSPeer, type TestPeer } from './fixtures/peer.js'

const secret = new Uint8Array(32).fill(0x73)
const topicID = 'topic:peer-mailbox'
const members: Array<TestPeer> = []

async function setup(
  hub: LogHub = new DurableFakeHub(),
  localDID = 'bob',
  beforeStartup?: (mailbox: PeerMailbox) => void,
  networkAllowed?: () => boolean,
  sourceWire?: SourceWireGate,
) {
  // Capture the real peer's mux for internal/public ownership interaction tests.
  const receive = vi.spyOn(hub, 'receive')
  const originalCreateMux = muxModule.createHubMux
  const createMux = vi.spyOn(muxModule, 'createHubMux').mockImplementation((params) => {
    return originalCreateMux({
      ...params,
      networkAllowed: () => (params.networkAllowed?.() ?? true) && (networkAllowed?.() ?? true),
    })
  })
  const onSubscribeFailed = vi.fn<(failure: SubscribeFailure) => void>()
  const member = makeMLSPeer(hub, localDID, secret, {
    members: ['alice', localDID],
    onSubscribeFailed,
    sourceWire,
  })
  members.push(member)
  const mux = createMux.mock.results.at(-1)?.value as HubMux
  createMux.mockRestore()
  const mailbox = member.peer.mailbox
  beforeStartup?.(mailbox)
  await expect.poll(() => receive.mock.calls.length).toBe(1)
  await expect.poll(() => member.peer.anchorEpoch()).toBe(1)
  return { member, mux, mailbox, createPeerMailbox, onSubscribeFailed }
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
  test("GroupPeer.mailbox is the peer's PeerMailbox for its lifetime", async () => {
    const hub = new DurableFakeHub()
    const receive = vi.spyOn(hub, 'receive')
    const member = makeMLSPeer(hub, 'bob', secret, { members: ['alice', 'bob'] })
    members.push(member)
    const { peer } = member
    expect(peer.mailbox).toBeDefined()
    const mailbox = peer.mailbox
    expect(peer.mailbox).toBe(mailbox)
    expect(Reflect.set(peer, 'mailbox', { ...mailbox })).toBe(false)

    await mailbox.subscribe({ subscriberDID: 'bob', topicID })
    const received = mailbox.receive({ subscriberDID: 'bob', topicID })
    const iterator = received[Symbol.asyncIterator]()
    await hub.publish({ senderDID: 'alice', topicID, payload: new Uint8Array([7]) })
    expect((await iterator.next()).value.payload).toEqual(new Uint8Array([7]))
    expect(receive).toHaveBeenCalledExactlyOnceWith({ subscriberDID: 'bob' })
    await advance(hub, member)
    expect(peer.mailbox).toBe(mailbox)

    await peer.dispose()
    expect(peer.mailbox).toBe(mailbox)
    await expectDone(iterator.next())
    await expect(
      mailbox.publish({ senderDID: 'bob', topicID, payload: new Uint8Array([1]) }),
    ).rejects.toBeInstanceOf(PeerDisposedError)
  })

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

  test.each([
    {
      topic: 'commit',
      peerTopic: commitTopic(secret),
      retention: DEFAULT_COMMIT_LOG_RETENTION_SECONDS,
    },
    {
      topic: 'app-log',
      peerTopic: protocolTopic({
        secret: fakeEpochSecret(1, APP_TOPIC_LABEL),
        epoch: 1,
        protocol: 'chat',
      }),
      retention: DEFAULT_APP_LOG_RETENTION_SECONDS,
    },
  ])(
    'internal $topic retention overrides a public default requested before startup',
    async (row) => {
      const hub = new DurableFakeHub()
      const subscribe = vi.spyOn(hub, 'subscribe')
      let admission: Promise<void> | undefined
      const { mailbox, member } = await setup(hub, 'bob', (mailbox) => {
        admission = Promise.resolve(
          mailbox.subscribe({ subscriberDID: 'bob', topicID: row.peerTopic }),
        )
      })
      await admission
      const requests = () =>
        subscribe.mock.calls.filter(([request]) => request.topicID === row.peerTopic)
      await expect
        .poll(requests, { message: 'the peer must send its own explicit retention to the hub' })
        .toEqual([
          [{ subscriberDID: 'bob', topicID: row.peerTopic }],
          [{ subscriberDID: 'bob', topicID: row.peerTopic, retention: row.retention }],
        ])
      const before = requests()
      await mailbox.subscribe({ subscriberDID: 'bob', topicID: row.peerTopic, retention: 60 })
      expect(requests(), 'a later public request must not lower the peer retention').toEqual(before)
      await advance(hub, member)
    },
  )

  test.each(
    (['held', 'asking'] as const).flatMap((state) => [
      { state, initial: 'default', retention: undefined, expected: 120 },
      { state, initial: 'lower', retention: 60, expected: 120 },
      { state, initial: 'higher', retention: 240, expected: 240 },
    ]),
  )('internal retention respects a $state public $initial admission', async (row) => {
    const inner = new DurableFakeHub()
    const entered = Promise.withResolvers<void>()
    const admission = Promise.withResolvers<void>()
    const subscribe = vi.fn(async (request: Parameters<LogHub['subscribe']>[0]) => {
      if (request.topicID === topicID && request.retention === row.retention) {
        entered.resolve()
        if (row.state === 'asking') await admission.promise
      }
      inner.subscribe(request)
    })
    const hub: LogHub = {
      ...hubWithAckOverride(inner, (subscription, id) => subscription.ack?.(id)),
      subscribe,
    }
    const { mailbox, mux, member } = await setup(hub)
    const subscribed = mailbox.subscribe({
      subscriberDID: 'bob',
      topicID,
      retention: row.retention,
    })
    await entered.promise
    if (row.state === 'held') await subscribed
    const requests = () => subscribe.mock.calls.filter(([request]) => request.topicID === topicID)
    try {
      mux.retainTopic(topicID, { retention: 120 })
      if (row.state === 'asking') {
        expect(
          requests(),
          'the internal upgrade must wait for the in-flight admission',
        ).toHaveLength(1)
      }
    } finally {
      admission.resolve()
    }
    await subscribed
    const initial = { subscriberDID: 'bob', topicID, retention: row.retention }
    await expect
      .poll(requests, { message: 'internal retention must upgrade default or lower admissions' })
      .toEqual(
        row.expected === 240
          ? [[initial]]
          : [[initial], [{ subscriberDID: 'bob', topicID, retention: 120 }]],
      )
    const before = requests()
    await mailbox.subscribe({ subscriberDID: 'bob', topicID, retention: 60 })
    expect(requests()).toEqual(before)
    await advance(hub, member)
  })

  test.each([
    { window: 'default', retention: undefined },
    { window: 'admitted', retention: 120 },
    { window: 'refused', retention: 2_592_001 },
  ])(
    'a refused public first subscribe preserves a waiting internal $window request',
    async (row) => {
      const inner = new DurableFakeHub()
      const entered = Promise.withResolvers<void>()
      const finish = Promise.withResolvers<void>()
      const publicRefusal = new RetentionExceededError('public window exceeds the maximum')
      const subscribe = vi.fn(async (request: Parameters<LogHub['subscribe']>[0]) => {
        if (request.topicID === topicID && request.retention === 2_592_002) {
          entered.resolve()
          await finish.promise
          throw publicRefusal
        }
        inner.subscribe(request)
      })
      const hub: LogHub = {
        ...hubWithAckOverride(inner, (subscription, id) => subscription.ack?.(id)),
        subscribe,
      }
      const { mailbox, mux, member, onSubscribeFailed } = await setup(hub)
      const rejected = expect(
        mailbox.subscribe({ subscriberDID: 'bob', topicID, retention: 2_592_002 }),
      ).rejects.toBe(publicRefusal)
      await entered.promise
      try {
        mux.retainTopic(topicID, { retention: row.retention })
        expect(subscribe.mock.calls.filter(([request]) => request.topicID === topicID)).toEqual([
          [{ subscriberDID: 'bob', topicID, retention: 2_592_002 }],
        ])
      } finally {
        finish.resolve()
      }
      await rejected
      await expect
        .poll(() => subscribe.mock.calls.filter(([request]) => request.topicID === topicID), {
          message: 'the internal request must reach the hub after the public refusal',
        })
        .toEqual([
          [{ subscriberDID: 'bob', topicID, retention: 2_592_002 }],
          [{ subscriberDID: 'bob', topicID, retention: row.retention }],
        ])
      if (row.window === 'refused') {
        await expect.poll(() => onSubscribeFailed.mock.calls.length).toBe(1)
        const failure = onSubscribeFailed.mock.calls[0]?.[0]
        expect(failure).toMatchObject({ topicID, permanent: true })
        expect(failure?.error).toBeInstanceOf(RetentionExceededError)
        expect(failure?.error, 'only the internal refusal belongs to the host').not.toBe(
          publicRefusal,
        )
        await expect(mux.fetchTopic({ topicID })).rejects.toBe(failure?.error)
      } else {
        await expect(mux.fetchTopic({ topicID })).resolves.toHaveProperty('messages')
        expect(
          onSubscribeFailed,
          'a public refusal must not notify the peer host',
        ).not.toHaveBeenCalled()
        await mailbox.unsubscribe?.({ subscriberDID: 'bob', topicID })
        await expect(
          mux.publish({ topicID, payload: new Uint8Array([8]), retain: 'log' }),
        ).resolves.toHaveProperty('sequenceID')
      }
      await advance(hub, member)
    },
  )

  test.each(['held', 'asking'] as const)(
    'a refused internal upgrade of a public $0 default notifies the host and preserves admission',
    async (state) => {
      const inner = new DurableFakeHub()
      const entered = Promise.withResolvers<void>()
      const finish = Promise.withResolvers<void>()
      const subscribe = vi.fn(async (request: Parameters<LogHub['subscribe']>[0]) => {
        if (request.topicID === topicID && request.retention == null) {
          entered.resolve()
          if (state === 'asking') await finish.promise
        }
        inner.subscribe(request)
      })
      const hub: LogHub = {
        ...hubWithAckOverride(inner, (subscription, id) => subscription.ack?.(id)),
        subscribe,
      }
      const { mailbox, mux, member, onSubscribeFailed } = await setup(hub)
      const subscribed = mailbox.subscribe({ subscriberDID: 'bob', topicID })
      await entered.promise
      if (state === 'held') await subscribed
      try {
        mux.retainTopic(topicID, { retention: 2_592_001 })
      } finally {
        finish.resolve()
      }
      await subscribed
      await expect
        .poll(() => onSubscribeFailed.mock.calls, {
          message: 'the refused internal upgrade must notify the host exactly once',
        })
        .toEqual([[{ topicID, error: expect.any(RetentionExceededError), permanent: true }]])
      expect(subscribe.mock.calls.filter(([request]) => request.topicID === topicID)).toEqual([
        [{ subscriberDID: 'bob', topicID }],
        [{ subscriberDID: 'bob', topicID, retention: 2_592_001 }],
      ])
      await mailbox.unsubscribe?.({ subscriberDID: 'bob', topicID })
      await expect(
        mux.publish({ topicID, payload: new Uint8Array([5]), retain: 'log' }),
      ).resolves.toHaveProperty('sequenceID')
      await expect(mux.fetchTopic({ topicID })).resolves.toHaveProperty('messages')
      await advance(hub, member)
      expect(onSubscribeFailed).toHaveBeenCalledTimes(1)
    },
  )

  test('a public subscribe waits for the peer to resume its deferred request', async () => {
    const hub = new DurableFakeHub()
    const subscribe = vi.spyOn(hub, 'subscribe')
    let allowed = true
    const { mailbox, mux, member, onSubscribeFailed } = await setup(
      hub,
      'bob',
      undefined,
      () => allowed,
    )
    allowed = false
    mux.retainTopic(topicID, { retention: 120 })
    allowed = true
    let settled = false
    const subscribed = Promise.resolve(
      mailbox.subscribe({ subscriberDID: 'bob', topicID, retention: 60 }),
    ).then(() => {
      settled = true
    })
    try {
      await Promise.resolve()
      await Promise.resolve()
      expect(
        subscribe.mock.calls.filter(([request]) => request.topicID === topicID),
        'a public caller cannot drive a deferred internal subscribe',
      ).toEqual([])
      expect(settled, 'only peer resume can restart its deferred request').toBe(false)
    } finally {
      mux.resume()
      await subscribed
    }
    expect(subscribe.mock.calls.filter(([request]) => request.topicID === topicID)).toEqual([
      [{ subscriberDID: 'bob', topicID, retention: 120 }],
    ])
    expect(onSubscribeFailed).not.toHaveBeenCalled()
    await advance(hub, member)
  })

  test('a public subscribe cannot lift the peer refusal with a different retention', async () => {
    const hub = new DurableFakeHub()
    const subscribe = vi.spyOn(hub, 'subscribe')
    const { mailbox, mux, member, onSubscribeFailed } = await setup(hub)
    mux.retainTopic(topicID, { retention: 2_592_001 })
    await expect.poll(() => onSubscribeFailed.mock.calls.length).toBe(1)
    const failure = onSubscribeFailed.mock.calls[0]?.[0]
    expect(failure).toMatchObject({ topicID, permanent: true })
    expect(failure?.error).toBeInstanceOf(RetentionExceededError)
    await expect(mux.fetchTopic({ topicID })).rejects.toBe(failure?.error)

    await expect(
      mailbox.subscribe({ subscriberDID: 'bob', topicID, retention: 60 }),
      'a public request must reject with the peer refusal even when its window is admissible',
    ).rejects.toBe(failure?.error)
    expect(
      subscribe.mock.calls.filter(([request]) => request.topicID === topicID),
      'a public request cannot re-ask a peer refusal',
    ).toEqual([[{ subscriberDID: 'bob', topicID, retention: 2_592_001 }]])
    await expect(mux.fetchTopic({ topicID })).rejects.toBe(failure?.error)
    await expect(
      mux.publish({ topicID, payload: new Uint8Array([4]), retain: 'log' }),
    ).rejects.toBe(failure?.error)
    expect(onSubscribeFailed).toHaveBeenCalledTimes(1)
    await advance(hub, member)
  })

  test.each(
    (['held', 'asking'] as const).flatMap((state) =>
      [undefined, 60].flatMap((retention) => [
        { state, retention, nextRetention: 120 },
        { state, retention, nextRetention: 2_592_001 },
      ]),
    ),
  )(
    'an internal-only $state admission at $retention ignores later retention $nextRetention',
    async (row) => {
      const inner = new DurableFakeHub()
      const entered = Promise.withResolvers<void>()
      const finish = Promise.withResolvers<void>()
      const subscribe = vi.fn(async (request: Parameters<LogHub['subscribe']>[0]) => {
        if (request.topicID === topicID && request.retention === row.retention) {
          entered.resolve()
          await finish.promise
        }
        inner.subscribe(request)
      })
      const hub: LogHub = {
        ...hubWithAckOverride(inner, (subscription, id) => subscription.ack?.(id)),
        subscribe,
      }
      const { mux, member, onSubscribeFailed } = await setup(hub)
      mux.retainTopic(topicID, { retention: row.retention })
      await entered.promise
      try {
        if (row.state === 'held') {
          finish.resolve()
          await mux.fetchTopic({ topicID })
        }
        mux.retainTopic(topicID, { retention: row.nextRetention })
      } finally {
        finish.resolve()
      }
      await mux.fetchTopic({ topicID })
      // Drain continuations registered by the second retain before asserting their effects.
      await mux.fetchTopic({ topicID })
      expect(
        subscribe.mock.calls.filter(([request]) => request.topicID === topicID),
        'internal admission keeps the first retention without sending an upgrade',
      ).toEqual([[{ subscriberDID: 'bob', topicID, retention: row.retention }]])
      expect(
        onSubscribeFailed,
        'an ignored internal retain cannot notify the host',
      ).not.toHaveBeenCalled()
      await advance(hub, member)
    },
  )

  test('an internal-only asking refusal ignores a later admissible retain', async () => {
    const inner = new DurableFakeHub()
    const entered = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const subscribe = vi.fn(async (request: Parameters<LogHub['subscribe']>[0]) => {
      if (request.topicID === topicID && request.retention === 2_592_001) {
        entered.resolve()
        await finish.promise
      }
      inner.subscribe(request)
    })
    const hub: LogHub = {
      ...hubWithAckOverride(inner, (subscription, id) => subscription.ack?.(id)),
      subscribe,
    }
    const { mux, member, onSubscribeFailed } = await setup(hub)
    mux.retainTopic(topicID, { retention: 2_592_001 })
    await entered.promise
    try {
      mux.retainTopic(topicID, { retention: 60 })
    } finally {
      finish.resolve()
    }
    await expect.poll(() => onSubscribeFailed.mock.calls.length).toBe(1)
    const failure = onSubscribeFailed.mock.calls[0]?.[0]
    expect(failure).toMatchObject({ topicID, permanent: true })
    expect(failure?.error).toBeInstanceOf(RetentionExceededError)
    await expect(
      mux.fetchTopic({ topicID }),
      'a retain during internal admission cannot replace its eventual refusal',
    ).rejects.toBe(failure?.error)
    expect(
      subscribe.mock.calls.filter(([request]) => request.topicID === topicID),
      'an internal asking request has no post-admission continuation',
    ).toEqual([[{ subscriberDID: 'bob', topicID, retention: 2_592_001 }]])
    await advance(hub, member)
  })

  test('a public refusal preserves the peer refusal and its host notification', async () => {
    const hub = new DurableFakeHub()
    const { mailbox, mux, member, onSubscribeFailed } = await setup(hub)
    mux.retainTopic(topicID, { retention: 2_592_001 })
    await expect.poll(() => onSubscribeFailed.mock.calls.length).toBe(1)
    const failure = onSubscribeFailed.mock.calls[0]?.[0]
    await expect(mux.fetchTopic({ topicID })).rejects.toBe(failure?.error)
    await expect(
      mailbox.subscribe({ subscriberDID: 'bob', topicID, retention: 2_592_002 }),
    ).rejects.toBeInstanceOf(RetentionExceededError)
    expect(
      onSubscribeFailed,
      'a public refusal cannot add a host notification',
    ).toHaveBeenCalledTimes(1)
    await expect(
      mux.fetchTopic({ topicID }),
      'the internal refusal must remain the reason the peer cannot fetch',
    ).rejects.toBe(failure?.error)
    await advance(hub, member)
  })

  test.each(['released peer hold', 'closing public hold'] as const)(
    'a public replacement after a $0 keeps its own refusal',
    async (origin) => {
      const inner = new DurableFakeHub()
      const entered = Promise.withResolvers<void>()
      const finish = Promise.withResolvers<void>()
      const subscribe = vi.fn((request: Parameters<LogHub['subscribe']>[0]) => {
        if (
          origin === 'released peer hold' &&
          request.topicID === topicID &&
          request.retention === 120
        ) {
          entered.resolve()
          return finish.promise.then(() => {
            throw new Error('the released peer request lost its connection')
          })
        }
        inner.subscribe(request)
      })
      const hub: LogHub = {
        ...hubWithAckOverride(inner, (subscription, id) => subscription.ack?.(id)),
        subscribe,
        unsubscribe: async (request) => {
          entered.resolve()
          await finish.promise
          inner.unsubscribe(request)
        },
      }
      const { mailbox, mux, member, onSubscribeFailed } = await setup(hub)
      let closing: Promise<void> | undefined
      if (origin === 'released peer hold') {
        const release = mux.onInbound(topicID, () => {}, { retention: 120 })
        release()
      } else {
        await mailbox.subscribe({ subscriberDID: 'bob', topicID, retention: 120 })
        closing = Promise.resolve(mailbox.unsubscribe?.({ subscriberDID: 'bob', topicID }))
      }
      await entered.promise
      const rejected = expect(
        mailbox.subscribe({ subscriberDID: 'bob', topicID, retention: 2_592_001 }),
      ).rejects.toBeInstanceOf(RetentionExceededError)
      finish.resolve()
      await rejected
      await closing
      expect(subscribe.mock.calls.filter(([request]) => request.topicID === topicID)).toEqual([
        [{ subscriberDID: 'bob', topicID, retention: 120 }],
        [{ subscriberDID: 'bob', topicID, retention: 2_592_001 }],
      ])
      expect(
        onSubscribeFailed,
        'the replacement public refusal must not notify the peer host',
      ).not.toHaveBeenCalled()
      await advance(hub, member)
    },
  )

  test('a synchronous public refusal stays with its hold and leaves the peer usable', async () => {
    const inner = new DurableFakeHub()
    const unsubscribe = vi.spyOn(inner, 'unsubscribe')
    const refusal = new RetentionExceededError('the first policy snapshot refuses 120s')
    let refuseOnce = true
    const subscribe = vi.fn((request: Parameters<LogHub['subscribe']>[0]) => {
      if (request.topicID === topicID && refuseOnce) {
        refuseOnce = false
        throw refusal
      }
      inner.subscribe(request)
    })
    const hub: LogHub = {
      ...hubWithAckOverride(inner, (subscription, id) => subscription.ack?.(id)),
      subscribe,
    }
    const { mailbox, mux, member, onSubscribeFailed } = await setup(hub)
    await expect(mailbox.subscribe({ subscriberDID: 'bob', topicID, retention: 120 })).rejects.toBe(
      refusal,
    )
    expect(subscribe.mock.calls.filter(([request]) => request.topicID === topicID)).toHaveLength(1)
    expect(
      unsubscribe,
      'a refused public hold never acquired a hub subscription',
    ).not.toHaveBeenCalled()
    expect(onSubscribeFailed, 'only the public caller owns this refusal').not.toHaveBeenCalled()
    await expect(
      mux.publish({ topicID, payload: new Uint8Array([3]), retain: 'log' }),
      'a public refusal cannot latch the peer topic',
    ).resolves.toHaveProperty('sequenceID')
    mux.retainTopic(topicID, { retention: 120 })
    await expect(mux.fetchTopic({ topicID })).resolves.toHaveProperty('messages')
    expect(subscribe.mock.calls.filter(([request]) => request.topicID === topicID)).toEqual([
      [{ subscriberDID: 'bob', topicID, retention: 120 }],
      [{ subscriberDID: 'bob', topicID, retention: 120 }],
    ])
    await advance(hub, member)
  })

  test.each([false, true])(
    'peer disposal unsubscribes only public topics, with late release=%s',
    async (lateRelease) => {
      const hub = new DurableFakeHub()
      const unsubscribe = vi.spyOn(hub, 'unsubscribe')
      const { mailbox, member } = await setup(hub)
      const peerTopic = commitTopic(secret)
      await mailbox.subscribe({ subscriberDID: 'bob', topicID })
      await mailbox.subscribe({ subscriberDID: 'bob', topicID: peerTopic })
      expect(hub.subscriberCount(topicID)).toBe(1)
      await member.peer.dispose()
      if (lateRelease) {
        await mailbox.unsubscribe?.({ subscriberDID: 'bob', topicID })
        await mailbox.unsubscribe?.({ subscriberDID: 'bob', topicID: peerTopic })
        await mailbox.unsubscribe?.({ subscriberDID: 'bob', topicID })
        await member.peer.dispose()
      }
      expect(unsubscribe).toHaveBeenCalledExactlyOnceWith({ subscriberDID: 'bob', topicID })
      expect(hub.subscriberCount(topicID)).toBe(0)
      expect(hub.subscriberCount(peerTopic)).toBe(1)
    },
  )

  test('peer disposal does not await a stalled public unsubscribe', async () => {
    const hub: LogHub = new DurableFakeHub()
    const { mailbox, member } = await setup(hub)
    await mailbox.subscribe({ subscriberDID: 'bob', topicID })
    const finish = Promise.withResolvers<void>()
    const unsubscribe = vi.spyOn(hub, 'unsubscribe').mockReturnValue(finish.promise)
    const disposal = member.peer.dispose()
    try {
      expect(
        await Promise.race([
          disposal.then(() => 'disposed'),
          nextTurn().then(() => 'still waiting'),
        ]),
        'peer disposal must finish while the hub unsubscribe remains pending',
      ).toBe('disposed')
      expect(unsubscribe).toHaveBeenCalledExactlyOnceWith({ subscriberDID: 'bob', topicID })
    } finally {
      // Release the fault after observation so even the RED run can finish teardown.
      finish.resolve()
      await disposal
    }
  })

  test('public release on a live peer refuses a revoked source', async () => {
    const hub = new DurableFakeHub()
    const source = createMemorySourceWireAuthority({ groupID: 'mailbox-source', incarnation: 1 })
    const { mailbox } = await setup(hub, 'bob', undefined, undefined, source.gate)
    await mailbox.subscribe({ subscriberDID: 'bob', topicID })
    const unsubscribe = vi.spyOn(hub, 'unsubscribe')
    const revoked = new Error('mailbox source revoked')
    source.revoke(revoked)
    await expect(mailbox.unsubscribe?.({ subscriberDID: 'bob', topicID })).rejects.toBe(revoked)
    expect(unsubscribe, 'a live release cannot bypass source authority').not.toHaveBeenCalled()
    expect(hub.subscriberCount(topicID)).toBe(1)
  })

  test('peer disposal releases public topics after source revocation', async () => {
    const hub = new DurableFakeHub()
    const source = createMemorySourceWireAuthority({ groupID: 'mailbox-source', incarnation: 1 })
    const { mailbox, member } = await setup(hub, 'bob', undefined, undefined, source.gate)
    await mailbox.subscribe({ subscriberDID: 'bob', topicID })
    const unsubscribe = vi.spyOn(hub, 'unsubscribe')
    source.revoke(new Error('mailbox source revoked'))
    await expect(member.peer.dispose()).resolves.toBeUndefined()
    await expect(mailbox.unsubscribe?.({ subscriberDID: 'bob', topicID })).resolves.toBeUndefined()
    expect(unsubscribe).toHaveBeenCalledExactlyOnceWith({ subscriberDID: 'bob', topicID })
    expect(hub.subscriberCount(topicID)).toBe(0)
  })

  test('peer disposal skips public unsubscribe while network is not allowed', async () => {
    const hub = new DurableFakeHub()
    let allowed = true
    const { mailbox, member } = await setup(hub, 'bob', undefined, () => allowed)
    await mailbox.subscribe({ subscriberDID: 'bob', topicID })
    const unsubscribe = vi.spyOn(hub, 'unsubscribe')
    allowed = false
    await member.peer.dispose()
    await mailbox.unsubscribe?.({ subscriberDID: 'bob', topicID })
    expect(unsubscribe, 'background disposal must send no unsubscribe').not.toHaveBeenCalled()
    expect(hub.subscriberCount(topicID)).toBe(1)
  })

  test('a source safety hold blocks admission without blocking disposed session cleanup', async () => {
    const hub = new DurableFakeHub()
    const { mailbox, member, mux } = await setup(hub)
    await mailbox.subscribe({ subscriberDID: 'bob', topicID })
    const subscribe = vi.spyOn(hub, 'subscribe')
    const unsubscribe = vi.spyOn(hub, 'unsubscribe')
    vi.spyOn(member.mls, 'sendAdmission').mockReturnValue({
      epoch: 1,
      admissible: false,
      reason: 'fork-halted',
    })
    mux.resume()
    const admission = Promise.resolve(
      mailbox.subscribe({ subscriberDID: 'bob', topicID: 'topic:source-held' }),
    ).then(
      () => null,
      (error: unknown) => error,
    )
    try {
      expect(subscribe, 'the source hold still blocks new wire admission').not.toHaveBeenCalled()
      await member.peer.dispose()
      expect(await admission).toBeInstanceOf(PeerDisposedError)
      expect(unsubscribe).toHaveBeenCalledExactlyOnceWith({ subscriberDID: 'bob', topicID })
      expect(hub.subscriberCount(topicID)).toBe(0)
    } finally {
      await member.peer.dispose()
      await admission
    }
  })

  test('standalone mux disposal obeys its network gate for public unsubscribe', async () => {
    const hub = new DurableFakeHub()
    const source = createMemorySourceWireAuthority({ groupID: 'mailbox-source', incarnation: 1 })
    let allowed = true
    const mux = muxModule.createHubMux({
      hub,
      localDID: 'bob',
      sourceWire: source.gate,
      networkAllowed: () => allowed,
    })
    try {
      const hold = mux.subscribeMailbox(topicID)
      await hold.ready
      const unsubscribe = vi.spyOn(hub, 'unsubscribe')
      allowed = false
      await mux.dispose()
      await hold.release()
      expect(
        unsubscribe,
        'a standalone mux must also respect the network gate',
      ).not.toHaveBeenCalled()
      expect(hub.subscriberCount(topicID)).toBe(1)
    } finally {
      await mux.dispose()
    }
  })

  test('public admission finishing after disposal releases its session subscription', async () => {
    const inner = new DurableFakeHub()
    const entered = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const unsubscribe = vi.spyOn(inner, 'unsubscribe')
    const hub: LogHub = {
      ...hubWithAckOverride(inner, (subscription, id) => subscription.ack?.(id)),
      subscribe: async (request) => {
        if (request.topicID === topicID) {
          entered.resolve()
          await finish.promise
        }
        inner.subscribe(request)
      },
    }
    const { mailbox, member } = await setup(hub)
    const refused = expect(
      mailbox.subscribe({ subscriberDID: 'bob', topicID }),
    ).rejects.toBeInstanceOf(PeerDisposedError)
    await entered.promise
    await member.peer.dispose()
    finish.resolve()
    await refused
    await mailbox.unsubscribe?.({ subscriberDID: 'bob', topicID })
    expect(unsubscribe).toHaveBeenCalledExactlyOnceWith({ subscriberDID: 'bob', topicID })
    expect(inner.subscriberCount(topicID)).toBe(0)
  })

  test.each(['throw', 'reject'] as const)(
    'disposal reports a public unsubscribe %s without failing or repeating it',
    async (mode) => {
      const records: Array<LogRecord> = []
      setupLogging({
        sinks: { capture: (record) => records.push(record) },
        loggers: [
          { category: ['logtape', 'meta'], lowestLevel: 'error', sinks: [] },
          { category: ['kumiai'], lowestLevel: 'debug', sinks: ['capture'] },
        ],
      })
      onTestFinished(() => reset())
      const error = new Error('unsubscribe failed')
      const hub = new DurableFakeHub()
      const { mailbox, member, onSubscribeFailed } = await setup(hub)
      const unsubscribe = vi.spyOn(hub, 'unsubscribe').mockImplementation(() => {
        if (mode === 'throw') throw error
        return Promise.reject(error)
      })
      await mailbox.subscribe({ subscriberDID: 'bob', topicID })
      await expect(member.peer.dispose()).resolves.toBeUndefined()
      await mailbox.unsubscribe?.({ subscriberDID: 'bob', topicID })
      expect(unsubscribe).toHaveBeenCalledExactlyOnceWith({ subscriberDID: 'bob', topicID })
      expect(records.filter((record) => record.level === 'error')).toHaveLength(1)
      expect(onSubscribeFailed).not.toHaveBeenCalled()
    },
  )

  test('a disposed mux cancels a fetch without awaiting an abandoned admission', async () => {
    const inner = new DurableFakeHub()
    const entered = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const hub: LogHub = {
      ...hubWithAckOverride(inner, (subscription, id) => subscription.ack?.(id)),
      subscribe: async (request) => {
        if (request.topicID === topicID) {
          entered.resolve()
          await finish.promise
        }
        inner.subscribe(request)
      },
    }
    const { mailbox, mux, member } = await setup(hub)
    const subscribed = Promise.resolve(mailbox.subscribe({ subscriberDID: 'bob', topicID })).catch(
      (error) => error,
    )
    await entered.promise
    await member.peer.dispose()
    const aborted = new Error('fetch cancelled at shutdown')
    const outcome = mux
      .fetchTopic({ topicID, signal: AbortSignal.abort(aborted) })
      .catch((error: unknown) => error)
    try {
      expect(await Promise.race([outcome, nextTurn().then(() => 'still waiting')])).toBe(aborted)
    } finally {
      finish.resolve()
      await subscribed
    }
  })

  test('peer fetch awaits internal admission behind a public asking barrier', async () => {
    const inner = new DurableFakeHub()
    const publicEntered = Promise.withResolvers<void>()
    const publicFinish = Promise.withResolvers<void>()
    const internalEntered = Promise.withResolvers<void>()
    const internalFinish = Promise.withResolvers<void>()
    const refusal = new RetentionExceededError('public retention refused')
    const hub: LogHub = {
      ...hubWithAckOverride(inner, (subscription, id) => subscription.ack?.(id)),
      subscribe: async (request) => {
        if (request.topicID === topicID) {
          if (request.retention === 2_592_001) {
            publicEntered.resolve()
            await publicFinish.promise
            throw refusal
          }
          internalEntered.resolve()
          await internalFinish.promise
        }
        inner.subscribe(request)
      },
    }
    const { mailbox, mux, onSubscribeFailed } = await setup(hub)
    const rejected = expect(
      mailbox.subscribe({ subscriberDID: 'bob', topicID, retention: 2_592_001 }),
    ).rejects.toBe(refusal)
    await publicEntered.promise
    mux.retainTopic(topicID, { retention: 120 })
    const fetching = expect(mux.fetchTopic({ topicID })).resolves.toHaveProperty('messages')
    try {
      publicFinish.resolve()
      await internalEntered.promise
      await Promise.resolve()
      await Promise.resolve()
    } finally {
      internalFinish.resolve()
    }
    await rejected
    await fetching
    expect(onSubscribeFailed).not.toHaveBeenCalled()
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
