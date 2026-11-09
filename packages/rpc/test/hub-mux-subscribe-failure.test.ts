import {
  AuthorizationDeniedError,
  NotSubscribedError,
  RetentionExceededError,
} from '@kumiai/hub-protocol'
import { createMemorySourceWire } from '@kumiai/rpc-conformance'
import { fromUTF } from '@sozai/codec'
import { describe, expect, test, vi } from 'vitest'

import { createHubMux, type SubscribeFailure } from '../src/hub-mux.js'
import {
  createGroupPeer,
  DEFAULT_APP_LOG_RETENTION_SECONDS,
  DEFAULT_COMMIT_LOG_RETENTION_SECONDS,
} from '../src/peer.js'
import { defineGroupProtocol } from '../src/protocol.js'
import { APP_TOPIC_LABEL, commitTopic, inboxTopic, protocolTopic } from '../src/topic.js'
import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import { createFakeCrypto, createTestCompletion } from './fixtures/fake-crypto.js'
import { DEFAULT_MAX_RETENTION, FakeHub } from './fixtures/fake-hub.js'
import { deferred } from './fixtures/single-connection-host.js'

const flush = () => new Promise((r) => setTimeout(r, 30))

/** Fast enough to finish inside a test, long enough to be a real schedule rather than a no-op. */
const FAST_RETRIES = [1, 1, 1]

test.each(['topic', 'all'] as const)(
  'direct %s rearm obeys networkAllowed at attempt zero',
  async (path) => {
    const hub = new FakeHub({ maxRetention: 100 })
    let allowed = true
    const mux = createHubMux({
      sourceWire: createMemorySourceWire(),
      hub,
      localDID: 'bob',
      networkAllowed: () => allowed,
      onSubscribeFailed: () => {},
    })
    try {
      mux.retainTopic('topic:held', { retention: 101 })
      await flush()
      expect(hub.subscribeAttempts('topic:held')).toBe(1)
      allowed = false
      const subscribe = vi.spyOn(hub, 'subscribe')
      if (path === 'topic') mux.rearmTopic('topic:held')
      else mux.rearmRefusedTopics()
      await flush()
      expect(subscribe).not.toHaveBeenCalled()
      await expect(mux.fetchTopic({ topicID: 'topic:held' })).rejects.toThrow(
        RetentionExceededError,
      )
    } finally {
      await mux.dispose()
    }
  },
)

test('delayed subscribe retry obeys a live halt', async () => {
  const hub = new FakeHub()
  let allowed = true
  const subscribe = vi.spyOn(hub, 'subscribe').mockRejectedValue(new Error('connection lost'))
  const mux = createHubMux({
    sourceWire: createMemorySourceWire(),
    hub,
    localDID: 'bob',
    networkAllowed: () => allowed,
    subscribeRetryDelaysMs: [20],
    onSubscribeFailed: () => {},
  })
  try {
    mux.retainTopic('topic:retry')
    expect(subscribe).toHaveBeenCalledOnce()
    allowed = false
    await flush()
    expect(subscribe).toHaveBeenCalledOnce()
    mux.retainTopic('topic:new')
    expect(subscribe).toHaveBeenCalledOnce()
  } finally {
    await mux.dispose()
  }
})

test('deferred start is gated and idempotent', async () => {
  const hub = new FakeHub()
  const receive = vi.spyOn(hub, 'receive')
  const subscribe = vi.spyOn(hub, 'subscribe')
  let allowed = false
  const mux = createHubMux({
    sourceWire: createMemorySourceWire(),
    hub,
    localDID: 'bob',
    deferredStart: true,
    networkAllowed: () => allowed,
  })
  try {
    mux.start()
    mux.retainTopic('topic:before-start')
    expect(receive).not.toHaveBeenCalled()
    expect(subscribe).not.toHaveBeenCalled()
    allowed = true
    mux.start()
    mux.start()
    mux.retainTopic('topic:after-start')
    expect(receive).toHaveBeenCalledOnce()
    expect(subscribe).toHaveBeenCalledExactlyOnceWith({
      subscriberDID: 'bob',
      topicID: 'topic:after-start',
    })
  } finally {
    await mux.dispose()
  }
})

test('dispose before deferred start completes without receiving', async () => {
  const hub = new FakeHub()
  const receive = vi.spyOn(hub, 'receive')
  const mux = createHubMux({
    sourceWire: createMemorySourceWire(),
    hub,
    localDID: 'bob',
    deferredStart: true,
  })
  await mux.dispose()
  mux.start()
  expect(receive).not.toHaveBeenCalled()
})

describe('a subscribe the hub refuses', () => {
  test('a first control-log fetch waits for its subscription to be accepted', async () => {
    const topicID = commitTopic(new Uint8Array(32).fill(0x41))
    const gate = deferred<void>()
    const hub = new FakeHub()
    const subscribe = hub.subscribe.bind(hub)
    hub.subscribe = async ({ subscriberDID, topicID: topic, ...options }) => {
      await gate.promise
      subscribe({ subscriberDID, topicID: topic, ...options })
    }
    const mux = createHubMux({ sourceWire: createMemorySourceWire(), hub, localDID: 'bob' })
    mux.retainTopic(topicID)

    const fetch = mux.fetchTopic({ topicID })
    let settled = false
    void fetch.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      },
    )
    await Promise.resolve()
    expect(settled).toBe(false)

    gate.resolve()
    await expect(fetch).resolves.toMatchObject({ messages: [] })
    await mux.dispose()
  })

  test('a first control-log fetch surfaces a delayed hub refusal', async () => {
    const topicID = commitTopic(new Uint8Array(32).fill(0x42))
    const gate = deferred<void>()
    const hub = new FakeHub()
    hub.subscribe = async () => {
      await gate.promise
      throw new AuthorizationDeniedError('policy says no')
    }
    const mux = createHubMux({
      sourceWire: createMemorySourceWire(),
      hub,
      localDID: 'bob',
      onSubscribeFailed: () => {},
    })
    mux.retainTopic(topicID)

    const fetch = mux.fetchTopic({ topicID })
    gate.resolve()
    await expect(fetch).rejects.toThrow(AuthorizationDeniedError)
    await mux.dispose()
  })

  test('the refusal reaches the host instead of being swallowed', async () => {
    const hub = new FakeHub({ maxRetention: 100 })
    const failures: Array<SubscribeFailure> = []
    const mux = createHubMux({
      sourceWire: createMemorySourceWire(),
      hub,
      localDID: 'bob',
      onSubscribeFailed: (failure) => failures.push(failure),
      subscribeRetryDelaysMs: FAST_RETRIES,
    })

    mux.retainTopic('topic:refused', { retention: 101 })
    await flush()

    // The peer is NOT a subscriber of it — the hub said no.
    expect(hub.subscriberCount('topic:refused')).toBe(0)

    // Surface 1, the notice: the only thing that can reach a host that merely READS a topic.
    expect(failures).toHaveLength(1)
    expect(failures[0]?.topicID).toBe('topic:refused')
    expect(failures[0]?.permanent).toBe(true)
    expect(failures[0]?.error).toBeInstanceOf(RetentionExceededError)

    // Surface 2, the enforcement, which needs no host wiring at all: every operation on the topic
    // fails with the REASON. Before the fix a fetch died of NotSubscribedError — the mux's own
    // unreported failure reported as the caller's mistake — and a publish carried on regardless,
    // so a peer that could receive nothing looked entirely healthy from the outside.
    await expect(mux.fetchTopic({ topicID: 'topic:refused' })).rejects.toThrow(
      RetentionExceededError,
    )
    await expect(
      mux.publish({ topicID: 'topic:refused', payload: fromUTF('x'), retain: 'log' }),
    ).rejects.toThrow(RetentionExceededError)
    await expect(
      mux.bus.publish({ topicID: 'topic:refused', payload: fromUTF('x') }),
    ).rejects.toThrow(RetentionExceededError)
    await expect(
      mux.mailbox.publish({ senderDID: 'bob', topicID: 'topic:refused', payload: fromUTF('x') }),
    ).rejects.toThrow(RetentionExceededError)

    await mux.dispose()
  })

  test('a refusal leaves no phantom refcount: a later retain asks again', async () => {
    const hub = new FakeHub({ maxRetention: 100 })
    const mux = createHubMux({
      sourceWire: createMemorySourceWire(),
      hub,
      localDID: 'bob',
      subscribeRetryDelaysMs: FAST_RETRIES,
      // Silenced on purpose: this case is about the refcount/attempt behaviour, not the notice,
      // and an explicit handler is how a caller says the condition is handled. Left off, the
      // mux warns to the console — which is the point of the default and not wanted here.
      onSubscribeFailed: () => {},
    })

    mux.retainTopic('topic:again', { retention: 101 })
    await flush()
    expect(hub.subscribeAttempts('topic:again')).toBe(1)
    expect(hub.subscriberCount('topic:again')).toBe(0)

    // The old gate was the refcount, which a refused subscribe had already bumped, so this second
    // retain was a no-op forever. The topic is not held, so it is asked for again — and with THIS
    // caller's options, which may be the ones that fit.
    mux.retainTopic('topic:again', { retention: 50 })
    await flush()
    expect(hub.subscribeAttempts('topic:again')).toBe(2)
    expect(hub.subscriberCount('topic:again')).toBe(1)
    expect(hub.requestedRetention('topic:again')).toBe(50)

    // And the latch is cleared with it: the topic works again.
    await expect(mux.fetchTopic({ topicID: 'topic:again' })).resolves.toMatchObject({
      messages: [],
    })

    await mux.dispose()
  })

  test('a transient failure is retried until it succeeds, and is not reported', async () => {
    const hub = new FakeHub()
    const failures: Array<SubscribeFailure> = []
    const mux = createHubMux({
      sourceWire: createMemorySourceWire(),
      hub,
      localDID: 'bob',
      onSubscribeFailed: (failure) => failures.push(failure),
      subscribeRetryDelaysMs: FAST_RETRIES,
    })

    // A hub that is unreachable, not one that has answered: two attempts fail, the third lands.
    hub.failSubscribeOnce('topic:flaky', 2)
    mux.retainTopic('topic:flaky', { retention: 60 })
    await flush()

    expect(hub.subscribeAttempts('topic:flaky')).toBe(3)
    expect(hub.subscriberCount('topic:flaky')).toBe(1)
    // A blip that healed is not a host's problem, and reporting it would train hosts to ignore it.
    expect(failures).toEqual([])
    await expect(mux.fetchTopic({ topicID: 'topic:flaky' })).resolves.toMatchObject({
      messages: [],
    })

    await mux.dispose()
  })

  test('a permanent refusal is asked exactly once — no spin against a settled answer', async () => {
    const hub = new FakeHub({ maxRetention: 100 })
    const mux = createHubMux({
      sourceWire: createMemorySourceWire(),
      hub,
      localDID: 'bob',
      subscribeRetryDelaysMs: FAST_RETRIES,
      // Silenced on purpose: this case is about the refcount/attempt behaviour, not the notice,
      // and an explicit handler is how a caller says the condition is handled. Left off, the
      // mux warns to the console — which is the point of the default and not wanted here.
      onSubscribeFailed: () => {},
    })

    mux.retainTopic('topic:settled', { retention: 101 })
    await flush()

    // The retry schedule has three entries and none of them is used: the hub has answered, and
    // the answer will not change for the asking.
    expect(hub.subscribeAttempts('topic:settled')).toBe(1)

    await mux.dispose()
  })

  test('a later retain with no window does not quietly settle for the hub default', async () => {
    const hub = new FakeHub({ maxRetention: 100 })
    const mux = createHubMux({
      sourceWire: createMemorySourceWire(),
      hub,
      localDID: 'bob',
      subscribeRetryDelaysMs: FAST_RETRIES,
      // Silenced on purpose: this case is about the refcount/attempt behaviour, not the notice,
      // and an explicit handler is how a caller says the condition is handled. Left off, the
      // mux warns to the console — which is the point of the default and not wanted here.
      onSubscribeFailed: () => {},
    })

    mux.retainTopic('topic:downgrade', { retention: 101 })
    await flush()
    expect(hub.subscribeAttempts('topic:downgrade')).toBe(1)

    // A listener registering on the same topic carries no window — a caller with no opinion about
    // retention. Re-asking on its behalf would subscribe at the hub's DEFAULT and clear the latch,
    // leaving the peer subscribed for far less than it asked for and told nothing: precisely the
    // silent downgrade `RetentionExceededError` exists to refuse to perform. So it does not.
    mux.onInbound('topic:downgrade', () => {})
    await flush()
    expect(hub.subscribeAttempts('topic:downgrade')).toBe(1)
    expect(hub.subscriberCount('topic:downgrade')).toBe(0)
    await expect(mux.fetchTopic({ topicID: 'topic:downgrade' })).rejects.toThrow(
      RetentionExceededError,
    )

    // Re-asking for the SAME window is equally pointless — the hub already answered it.
    mux.retainTopic('topic:downgrade', { retention: 101 })
    await flush()
    expect(hub.subscribeAttempts('topic:downgrade')).toBe(1)

    await mux.dispose()
  })

  test('a transient failure that never heals ends as a reported failure, not a silent loop', async () => {
    const hub = new FakeHub()
    const failures: Array<SubscribeFailure> = []
    const mux = createHubMux({
      sourceWire: createMemorySourceWire(),
      hub,
      localDID: 'bob',
      onSubscribeFailed: (failure) => failures.push(failure),
      subscribeRetryDelaysMs: [1, 1],
    })

    hub.failSubscribeOnce('topic:dead', 99)
    mux.retainTopic('topic:dead', { retention: 60 })
    await flush()

    // The schedule is exhausted and then it stops: one first attempt plus two retries.
    expect(hub.subscribeAttempts('topic:dead')).toBe(3)
    expect(failures).toHaveLength(1)
    // Reported as NOT permanent — the hub never answered, the retries ran out.
    expect(failures[0]?.permanent).toBe(false)
    await expect(mux.fetchTopic({ topicID: 'topic:dead' })).rejects.toThrow(/injected transport/)

    await mux.dispose()
  })

  test('disposing releases a retry backoff rather than leaving its timer to run', async () => {
    // The timer is the whole observable. `dispose` does not await the retry, so neither how long
    // it takes nor how many attempts follow can see this: a backoff left running holds the process
    // open with nothing to report, and only the timer count says so.
    vi.useFakeTimers()
    try {
      const hub = new FakeHub()
      const mux = createHubMux({
        sourceWire: createMemorySourceWire(),
        hub,
        localDID: 'bob',
        subscribeRetryDelaysMs: [30_000],
      })

      hub.failSubscribeOnce('topic:slow', 99)
      mux.retainTopic('topic:slow', { retention: 60 })
      await vi.advanceTimersByTimeAsync(0)

      expect(hub.subscribeAttempts('topic:slow')).toBe(1)
      expect(vi.getTimerCount()).toBe(1)

      await mux.dispose()
      expect(vi.getTimerCount()).toBe(0)

      // Ended, not merely dropped: the retry woke into a disposed mux and stopped there, rather
      // than staying suspended on a promise that can never settle.
      await vi.advanceTimersByTimeAsync(60_000)
      expect(hub.subscribeAttempts('topic:slow')).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  test('an authorization refusal is permanent — no retry storm, latched as answered', async () => {
    const hub = new FakeHub({ maxRetention: 100 })
    const failures: Array<SubscribeFailure> = []
    const mux = createHubMux({
      sourceWire: createMemorySourceWire(),
      hub,
      localDID: 'bob',
      onSubscribeFailed: (failure) => failures.push(failure),
      subscribeRetryDelaysMs: FAST_RETRIES,
    })

    hub.refuseSubscribeWith('topic:authz', new AuthorizationDeniedError('policy says no'))
    mux.retainTopic('topic:authz', { retention: 50 })
    await flush()

    expect(hub.subscriberCount('topic:authz')).toBe(0)
    // Exactly one attempt: a permanent refusal is not re-driven through the retry schedule.
    expect(hub.subscribeAttempts('topic:authz')).toBe(1)
    expect(failures).toHaveLength(1)
    expect(failures[0]?.permanent).toBe(true)
    expect(failures[0]?.error).toBeInstanceOf(AuthorizationDeniedError)
  })

  test('a refusal carrying only the authz name (not the class) is still permanent (two-copies tunnel path)', async () => {
    const hub = new FakeHub({ maxRetention: 100 })
    const failures: Array<SubscribeFailure> = []
    const mux = createHubMux({
      sourceWire: createMemorySourceWire(),
      hub,
      localDID: 'bob',
      onSubscribeFailed: (failure) => failures.push(failure),
      subscribeRetryDelaysMs: FAST_RETRIES,
    })

    // Simulate a hub reached over the tunnel whose error is NOT `instanceof` our
    // AuthorizationDeniedError (two bundled hub-protocol copies): only the name carries. If the
    // name branch of isPermanentSubscribeFailure were removed, this would latch transient and retry.
    const nameOnly = new Error('policy says no')
    nameOnly.name = 'AuthorizationDeniedError'
    hub.refuseSubscribeWith('topic:authz2', nameOnly)
    mux.retainTopic('topic:authz2', { retention: 50 })
    await flush()

    expect(hub.subscribeAttempts('topic:authz2')).toBe(1)
    expect(failures).toHaveLength(1)
    expect(failures[0]?.permanent).toBe(true)
  })
})

describe('rearming a latched refusal', () => {
  test('an authorization refusal, latched permanent, is re-asked and cleared once the peer is authorized', async () => {
    const hub = new FakeHub({ maxRetention: 100 })
    const mux = createHubMux({
      sourceWire: createMemorySourceWire(),
      hub,
      localDID: 'bob',
      subscribeRetryDelaysMs: FAST_RETRIES,
      onSubscribeFailed: () => {},
    })

    // `refuseSubscribeWith` is one-shot: the first subscribe throws authz, the next succeeds — the
    // exact shape of "not yet a member, then admitted".
    hub.refuseSubscribeWith('topic:authz', new AuthorizationDeniedError('not yet a member'))
    mux.retainTopic('topic:authz', { retention: 50 })
    await flush()
    expect(hub.subscribeAttempts('topic:authz')).toBe(1)
    expect(hub.subscriberCount('topic:authz')).toBe(0)
    // Latched: a plain retain for the same window does not re-ask (the pre-fix behaviour that poisons
    // a freshly-paired peer's own sync engine).
    mux.retainTopic('topic:authz', { retention: 50 })
    await flush()
    expect(hub.subscribeAttempts('topic:authz')).toBe(1)
    await expect(mux.fetchTopic({ topicID: 'topic:authz' })).rejects.toThrow(
      AuthorizationDeniedError,
    )

    // The host learns the peer is now authorized and rearms: re-asked exactly once, with the SAME
    // options the hub refused, and now held.
    mux.rearmTopic('topic:authz')
    await flush()
    expect(hub.subscribeAttempts('topic:authz')).toBe(2)
    expect(hub.subscriberCount('topic:authz')).toBe(1)
    expect(hub.requestedRetention('topic:authz')).toBe(50)
    await expect(mux.fetchTopic({ topicID: 'topic:authz' })).resolves.toMatchObject({
      messages: [],
    })

    await mux.dispose()
  })

  test('rearm is single-shot: a topic the hub still refuses re-latches after exactly one more ask, never a loop', async () => {
    // A retention above the ceiling refuses PERSISTENTLY (not one-shot), so the rearm re-ask is
    // refused again — proving rearm asks once and stops rather than spinning.
    const hub = new FakeHub({ maxRetention: 100 })
    const mux = createHubMux({
      sourceWire: createMemorySourceWire(),
      hub,
      localDID: 'bob',
      subscribeRetryDelaysMs: FAST_RETRIES,
      onSubscribeFailed: () => {},
    })

    mux.retainTopic('topic:still', { retention: 101 })
    await flush()
    expect(hub.subscribeAttempts('topic:still')).toBe(1)

    mux.rearmTopic('topic:still')
    await flush()
    // Exactly one additional attempt, then re-latched — no retry storm against the settled answer.
    expect(hub.subscribeAttempts('topic:still')).toBe(2)
    await expect(mux.fetchTopic({ topicID: 'topic:still' })).rejects.toThrow(RetentionExceededError)

    await mux.dispose()
  })

  test('rearm is a no-op on a held topic, an unknown topic, and a topic nothing retains', async () => {
    const hub = new FakeHub({ maxRetention: 100 })
    const mux = createHubMux({
      sourceWire: createMemorySourceWire(),
      hub,
      localDID: 'bob',
      onSubscribeFailed: () => {},
    })

    // Held: rearm must not disturb a working subscription (no second attempt).
    mux.retainTopic('topic:held', { retention: 50 })
    await flush()
    expect(hub.subscribeAttempts('topic:held')).toBe(1)
    mux.rearmTopic('topic:held')
    await flush()
    expect(hub.subscribeAttempts('topic:held')).toBe(1)

    // Unknown: nothing to rearm, nothing happens.
    mux.rearmTopic('topic:never-seen')
    await flush()
    expect(hub.subscribeAttempts('topic:never-seen')).toBe(0)

    await mux.dispose()
  })

  test('rearmRefusedTopics re-asks every refused topic at once and leaves held ones untouched', async () => {
    const hub = new FakeHub({ maxRetention: 100 })
    const mux = createHubMux({
      sourceWire: createMemorySourceWire(),
      hub,
      localDID: 'bob',
      subscribeRetryDelaysMs: FAST_RETRIES,
      onSubscribeFailed: () => {},
    })

    hub.refuseSubscribeWith('topic:a', new AuthorizationDeniedError('no'))
    hub.refuseSubscribeWith('topic:b', new AuthorizationDeniedError('no'))
    mux.retainTopic('topic:a', { retention: 50 })
    mux.retainTopic('topic:b', { retention: 50 })
    mux.retainTopic('topic:ok', { retention: 50 })
    await flush()
    expect(hub.subscriberCount('topic:a')).toBe(0)
    expect(hub.subscriberCount('topic:b')).toBe(0)
    expect(hub.subscriberCount('topic:ok')).toBe(1)
    const okAttempts = hub.subscribeAttempts('topic:ok')

    mux.rearmRefusedTopics()
    await flush()
    // Both refused topics re-asked and now held; the already-held one was not asked again.
    expect(hub.subscriberCount('topic:a')).toBe(1)
    expect(hub.subscriberCount('topic:b')).toBe(1)
    expect(hub.subscribeAttempts('topic:ok')).toBe(okAttempts)

    await mux.dispose()
  })

  test('rearm after dispose is a no-op', async () => {
    const hub = new FakeHub({ maxRetention: 100 })
    const mux = createHubMux({
      sourceWire: createMemorySourceWire(),
      hub,
      localDID: 'bob',
      onSubscribeFailed: () => {},
    })
    hub.refuseSubscribeWith('topic:z', new AuthorizationDeniedError('no'))
    mux.retainTopic('topic:z', { retention: 50 })
    await flush()
    expect(hub.subscribeAttempts('topic:z')).toBe(1)

    await mux.dispose()
    mux.rearmTopic('topic:z')
    mux.rearmRefusedTopics()
    await flush()
    expect(hub.subscribeAttempts('topic:z')).toBe(1)
  })
})

const room = defineGroupProtocol({
  'room/typing': { type: 'event', data: { type: 'object' } },
})

type Protocols = { room: typeof room }

describe('a peer whose app-topic subscribe is refused', () => {
  test('cannot report itself healthy: the host is told and the lane fails loudly', async () => {
    const hub = new FakeHub({ maxRetention: 100 })
    const failures: Array<SubscribeFailure> = []
    const crypto = createFakeCrypto({ epoch: 1, localDID: 'bob' })
    const peer = createGroupPeer<Protocols>({
      sourceWire: createMemorySourceWire(),
      completion: createTestCompletion(),
      hub,
      crypto,
      localDID: 'bob',
      protocols: { room },
      handlers: { room: {} } as never,
      // Above the operator's cap. A hub refuses this rather than clamping it, and before the fix
      // the peer went on as though it held the topic: no frame would ever reach it, and nothing
      // anywhere said so.
      appLogRetentionSeconds: 101,
      onSubscribeFailed: (failure) => failures.push(failure),
    })
    await flush()

    const { secret } = await crypto.exportSecret({ label: APP_TOPIC_LABEL })
    const topicID = protocolTopic({ secret, epoch: 1, protocol: 'room' })

    expect(hub.subscriberCount(topicID)).toBe(0)
    const selfInbox = inboxTopic({ secret, epoch: 1, memberDID: 'bob' })
    expect(hub.subscriberCount(selfInbox)).toBe(0)
    expect(failures.map((f) => f.topicID)).toEqual([topicID, selfInbox])
    for (const failure of failures) {
      expect(failure.error).toBeInstanceOf(RetentionExceededError)
    }

    // And a host that wired no callback still cannot mistake this peer for a working one: the
    // lane it cannot receive on is a lane it cannot transmit on either.
    await expect(
      peer.protocol('room').dispatch('room/typing', { data: { text: 'hi' } }),
    ).rejects.toThrow(RetentionExceededError)

    await peer.dispose()
  })
})

describe('the retention defaults', () => {
  test('sit strictly below the reference hub ceiling, with room for a host to override upward', async () => {
    // Documented as "aligned by choice": the two windows coincide so there is no span in which a
    // member can rebuild its membership but not its messages.
    expect(DEFAULT_APP_LOG_RETENTION_SECONDS).toBe(DEFAULT_COMMIT_LOG_RETENTION_SECONDS)

    // And strictly below the ceiling, not ON it. A default sitting exactly on the ceiling means
    // the documented per-member override has nowhere to go: every upward move is refused, and the
    // peer is then not a subscriber of its own topics.
    expect(DEFAULT_COMMIT_LOG_RETENTION_SECONDS).toBeLessThan(DEFAULT_MAX_RETENTION)

    // The default is accepted by a default hub, and so is a modest override above it.
    const hub = new FakeHub()
    const mux = createHubMux({ sourceWire: createMemorySourceWire(), hub, localDID: 'bob' })
    mux.retainTopic('topic:default', { retention: DEFAULT_COMMIT_LOG_RETENTION_SECONDS })
    mux.retainTopic('topic:over', { retention: DEFAULT_COMMIT_LOG_RETENTION_SECONDS + 86_400 })
    await flush()
    expect(hub.subscriberCount('topic:default')).toBe(1)
    expect(hub.subscriberCount('topic:over')).toBe(1)
    await mux.dispose()
  })
})

describe('the hub doubles refuse what a real hub refuses', () => {
  // The finding that HID the defect: every double's `subscribe` was infallible, so the mux's
  // failure path was unreachable from the rpc suite and nothing that ran here could see it
  // swallowing. `@kumiai/hub-conformance` runs against `createMemoryStore` alone, so the doubles
  // these suites actually execute against were checked by nothing.
  for (const [name, make] of [
    ['FakeHub', (max: number) => new FakeHub({ maxRetention: max })],
    ['DurableFakeHub', (max: number) => new DurableFakeHub({ maxRetention: max })],
  ] as const) {
    test(`${name} refuses a retention above its ceiling, and never clamps it`, async () => {
      const hub = make(100)
      // Refused, exactly as `memoryStore.subscribe` refuses it and as the conformance suite
      // asserts of any conforming store: `requested > max`, so the ceiling itself is allowed.
      expect(() =>
        hub.subscribe({ subscriberDID: 'bob', topicID: 'topic:c', retention: 101 }),
      ).toThrow(RetentionExceededError)
      // Not clamped, not partially applied: bob is not a subscriber at all, and the hub gates a
      // topic pull on the caller's own subscription.
      await expect(hub.fetchTopic({ subscriberDID: 'bob', topicID: 'topic:c' })).rejects.toThrow(
        NotSubscribedError,
      )
      expect(hub.subscriberCount('topic:c')).toBe(0)

      hub.subscribe({ subscriberDID: 'bob', topicID: 'topic:c', retention: 100 })
      expect(hub.subscriberCount('topic:c')).toBe(1)
    })

    test(`${name} defaults its ceiling to the memory store's, so a default fixture is no laxer than a default hub`, () => {
      // A double with a laxer ceiling than the store it stands in for silently stops modelling
      // the one refusal that matters, which is how this went unnoticed the first time.
      expect(DEFAULT_MAX_RETENTION).toBe(2_592_000)
      const hub = name === 'FakeHub' ? new FakeHub() : new DurableFakeHub()
      expect(() =>
        hub.subscribe({
          subscriberDID: 'bob',
          topicID: 'topic:d',
          retention: DEFAULT_MAX_RETENTION + 1,
        }),
      ).toThrow(RetentionExceededError)
      expect(() =>
        hub.subscribe({
          subscriberDID: 'bob',
          topicID: 'topic:d',
          retention: DEFAULT_MAX_RETENTION,
        }),
      ).not.toThrow()
    })
  }
})

describe('a subscribe failure with no handler wired', () => {
  test('is warned rather than swallowed, and a wired handler replaces the warning', async () => {
    const warnings: Array<unknown> = []
    const warn = console.error
    console.error = (...args: Array<unknown>) => void warnings.push(args[0])
    try {
      // A retention above the hub's ceiling: refused outright, and permanently.
      const refusing = new FakeHub({ maxRetention: 100 })

      // No handler: the peer is not a subscriber of that topic and nothing else would say so.
      const bare = createHubMux({
        sourceWire: createMemorySourceWire(),
        hub: refusing,
        localDID: 'bob',
      })
      bare.retainTopic('topic:x', { retention: 101 })
      await flush()
      expect(refusing.subscriberCount('topic:x')).toBe(0)
      expect(warnings).toHaveLength(1)
      expect(String(warnings[0])).toContain('refused the subscription')

      // Wired: the host's handler takes over and the fallback stays quiet.
      warnings.length = 0
      const failures: Array<unknown> = []
      const wired = createHubMux({
        sourceWire: createMemorySourceWire(),
        hub: refusing,
        localDID: 'carol',
        onSubscribeFailed: (failure) => failures.push(failure),
      })
      wired.retainTopic('topic:x', { retention: 101 })
      await flush()
      expect(failures).toHaveLength(1)
      expect(warnings).toEqual([])

      await bare.dispose()
      await wired.dispose()
    } finally {
      console.error = warn
    }
  })
})
