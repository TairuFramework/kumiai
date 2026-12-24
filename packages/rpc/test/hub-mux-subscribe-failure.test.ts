import { RequestError } from '@enkaku/client'
import {
  AuthorizationDeniedError,
  HubErrors,
  NotSubscribedError,
  RetentionExceededError,
  TopicDeniedError,
} from '@kumiai/hub-protocol'
import { DEFAULT_MAX_RETENTION, FakeHub } from '@kumiai/rpc-testing'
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
import { createFakeCrypto } from './fixtures/fake-crypto.js'
import { deferred } from './fixtures/single-connection-host.js'

const flush = () => new Promise((r) => setTimeout(r, 30))

const FAST_RETRIES = [1, 1, 1]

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
    const mux = createHubMux({ hub, localDID: 'bob' })
    mux.start()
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
      throw new TopicDeniedError('policy says no')
    }
    const mux = createHubMux({ hub, localDID: 'bob', onSubscribeFailed: () => {} })
    mux.start()
    mux.retainTopic(topicID)

    const fetch = mux.fetchTopic({ topicID })
    gate.resolve()
    await expect(fetch).rejects.toThrow(TopicDeniedError)
    await mux.dispose()
  })

  test('the refusal reaches the host instead of being swallowed', async () => {
    const hub = new FakeHub({ maxRetention: 100 })
    const failures: Array<SubscribeFailure> = []
    const mux = createHubMux({
      hub,
      localDID: 'bob',
      onSubscribeFailed: (failure) => failures.push(failure),
      subscribeRetryDelaysMs: FAST_RETRIES,
    })
    mux.start()

    mux.retainTopic('topic:refused', { retention: 101 })
    await flush()

    expect(hub.subscriberCount('topic:refused')).toBe(0)

    expect(failures).toHaveLength(1)
    expect(failures[0]?.topicID).toBe('topic:refused')
    expect(failures[0]?.permanent).toBe(true)
    expect(failures[0]?.error).toBeInstanceOf(RetentionExceededError)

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
      hub,
      localDID: 'bob',
      subscribeRetryDelaysMs: FAST_RETRIES,
      onSubscribeFailed: () => {},
    })
    mux.start()

    mux.retainTopic('topic:again', { retention: 101 })
    await flush()
    expect(hub.subscribeAttempts('topic:again')).toBe(1)
    expect(hub.subscriberCount('topic:again')).toBe(0)

    mux.retainTopic('topic:again', { retention: 50 })
    await flush()
    expect(hub.subscribeAttempts('topic:again')).toBe(2)
    expect(hub.subscriberCount('topic:again')).toBe(1)
    expect(hub.requestedRetention('topic:again')).toBe(50)

    await expect(mux.fetchTopic({ topicID: 'topic:again' })).resolves.toMatchObject({
      messages: [],
    })

    await mux.dispose()
  })

  test('a transient failure is retried until it succeeds, and is not reported', async () => {
    const hub = new FakeHub()
    const failures: Array<SubscribeFailure> = []
    const mux = createHubMux({
      hub,
      localDID: 'bob',
      onSubscribeFailed: (failure) => failures.push(failure),
      subscribeRetryDelaysMs: FAST_RETRIES,
    })
    mux.start()

    hub.failSubscribeOnce('topic:flaky', 2)
    mux.retainTopic('topic:flaky', { retention: 60 })
    await flush()

    expect(hub.subscribeAttempts('topic:flaky')).toBe(3)
    expect(hub.subscriberCount('topic:flaky')).toBe(1)
    expect(failures).toEqual([])
    await expect(mux.fetchTopic({ topicID: 'topic:flaky' })).resolves.toMatchObject({
      messages: [],
    })

    await mux.dispose()
  })

  test('a permanent refusal is asked exactly once — no spin against a settled answer', async () => {
    const hub = new FakeHub({ maxRetention: 100 })
    const mux = createHubMux({
      hub,
      localDID: 'bob',
      subscribeRetryDelaysMs: FAST_RETRIES,
      onSubscribeFailed: () => {},
    })
    mux.start()

    mux.retainTopic('topic:settled', { retention: 101 })
    await flush()

    expect(hub.subscribeAttempts('topic:settled')).toBe(1)

    await mux.dispose()
  })

  test('a later retain with no window does not quietly settle for the hub default', async () => {
    const hub = new FakeHub({ maxRetention: 100 })
    const mux = createHubMux({
      hub,
      localDID: 'bob',
      subscribeRetryDelaysMs: FAST_RETRIES,
      onSubscribeFailed: () => {},
    })
    mux.start()

    mux.retainTopic('topic:downgrade', { retention: 101 })
    await flush()
    expect(hub.subscribeAttempts('topic:downgrade')).toBe(1)

    mux.onInbound({ topicID: 'topic:downgrade', listener: () => {} })
    await flush()
    expect(hub.subscribeAttempts('topic:downgrade')).toBe(1)
    expect(hub.subscriberCount('topic:downgrade')).toBe(0)
    await expect(mux.fetchTopic({ topicID: 'topic:downgrade' })).rejects.toThrow(
      RetentionExceededError,
    )

    mux.retainTopic('topic:downgrade', { retention: 101 })
    await flush()
    expect(hub.subscribeAttempts('topic:downgrade')).toBe(1)

    await mux.dispose()
  })

  test('a transient failure that never heals ends as a reported failure, not a silent loop', async () => {
    const hub = new FakeHub()
    const failures: Array<SubscribeFailure> = []
    const mux = createHubMux({
      hub,
      localDID: 'bob',
      onSubscribeFailed: (failure) => failures.push(failure),
      subscribeRetryDelaysMs: [1, 1],
    })
    mux.start()

    hub.failSubscribeOnce('topic:dead', 99)
    mux.retainTopic('topic:dead', { retention: 60 })
    await flush()

    expect(hub.subscribeAttempts('topic:dead')).toBe(3)
    expect(failures).toHaveLength(1)
    expect(failures[0]?.permanent).toBe(false)
    await expect(mux.fetchTopic({ topicID: 'topic:dead' })).rejects.toThrow(/injected transport/)

    await mux.dispose()
  })

  test('disposing releases a retry backoff rather than leaving its timer to run', async () => {
    vi.useFakeTimers()
    try {
      const hub = new FakeHub()
      const mux = createHubMux({ hub, localDID: 'bob', subscribeRetryDelaysMs: [30_000] })
      mux.start()

      hub.failSubscribeOnce('topic:slow', 99)
      mux.retainTopic('topic:slow', { retention: 60 })
      await vi.advanceTimersByTimeAsync(0)

      expect(hub.subscribeAttempts('topic:slow')).toBe(1)
      expect(vi.getTimerCount()).toBe(1)

      await mux.dispose()
      expect(vi.getTimerCount()).toBe(0)

      await vi.advanceTimersByTimeAsync(60_000)
      expect(hub.subscribeAttempts('topic:slow')).toBe(1)
    } finally {
      vi.useRealTimers()
    }
  })

  test('a topic refusal is permanent — no retry storm, latched as answered', async () => {
    const hub = new FakeHub({ maxRetention: 100 })
    const failures: Array<SubscribeFailure> = []
    const mux = createHubMux({
      hub,
      localDID: 'bob',
      onSubscribeFailed: (failure) => failures.push(failure),
      subscribeRetryDelaysMs: FAST_RETRIES,
    })
    mux.start()

    hub.refuseSubscribeWith('topic:authz', new TopicDeniedError('policy says no'))
    mux.retainTopic('topic:authz', { retention: 50 })
    await flush()

    expect(hub.subscriberCount('topic:authz')).toBe(0)
    expect(hub.subscribeAttempts('topic:authz')).toBe(1)
    expect(failures).toHaveLength(1)
    expect(failures[0]?.permanent).toBe(true)
    expect(failures[0]?.error).toBeInstanceOf(TopicDeniedError)
  })

  test('a refusal carrying a topic-denied reason from a second copy is still permanent (two-copies tunnel path)', async () => {
    const hub = new FakeHub({ maxRetention: 100 })
    const failures: Array<SubscribeFailure> = []
    const mux = createHubMux({
      hub,
      localDID: 'bob',
      onSubscribeFailed: (failure) => failures.push(failure),
      subscribeRetryDelaysMs: FAST_RETRIES,
    })
    mux.start()

    const refusal = HubErrors.create('TOPIC_DENIED')
    hub.refuseSubscribeWith('topic:authz2', refusal)
    mux.retainTopic('topic:authz2', { retention: 50 })
    await flush()

    expect(hub.subscribeAttempts('topic:authz2')).toBe(1)
    expect(failures).toHaveLength(1)
    expect(failures[0]?.permanent).toBe(true)
  })
})

describe('rearming a latched refusal', () => {
  test('a topic refusal, latched permanent, is re-asked and cleared once the peer is authorized', async () => {
    const hub = new FakeHub({ maxRetention: 100 })
    const mux = createHubMux({
      hub,
      localDID: 'bob',
      subscribeRetryDelaysMs: FAST_RETRIES,
      onSubscribeFailed: () => {},
    })
    mux.start()

    hub.refuseSubscribeWith('topic:authz', new TopicDeniedError('not yet a member'))
    mux.retainTopic('topic:authz', { retention: 50 })
    await flush()
    expect(hub.subscribeAttempts('topic:authz')).toBe(1)
    expect(hub.subscriberCount('topic:authz')).toBe(0)
    mux.retainTopic('topic:authz', { retention: 50 })
    await flush()
    expect(hub.subscribeAttempts('topic:authz')).toBe(1)
    await expect(mux.fetchTopic({ topicID: 'topic:authz' })).rejects.toThrow(TopicDeniedError)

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
    const hub = new FakeHub({ maxRetention: 100 })
    const mux = createHubMux({
      hub,
      localDID: 'bob',
      subscribeRetryDelaysMs: FAST_RETRIES,
      onSubscribeFailed: () => {},
    })
    mux.start()

    mux.retainTopic('topic:still', { retention: 101 })
    await flush()
    expect(hub.subscribeAttempts('topic:still')).toBe(1)

    mux.rearmTopic('topic:still')
    await flush()
    expect(hub.subscribeAttempts('topic:still')).toBe(2)
    await expect(mux.fetchTopic({ topicID: 'topic:still' })).rejects.toThrow(RetentionExceededError)

    await mux.dispose()
  })

  test('rearm is a no-op on a held topic, an unknown topic, and a topic nothing retains', async () => {
    const hub = new FakeHub({ maxRetention: 100 })
    const mux = createHubMux({ hub, localDID: 'bob', onSubscribeFailed: () => {} })
    mux.start()

    mux.retainTopic('topic:held', { retention: 50 })
    await flush()
    expect(hub.subscribeAttempts('topic:held')).toBe(1)
    mux.rearmTopic('topic:held')
    await flush()
    expect(hub.subscribeAttempts('topic:held')).toBe(1)

    mux.rearmTopic('topic:never-seen')
    await flush()
    expect(hub.subscribeAttempts('topic:never-seen')).toBe(0)

    await mux.dispose()
  })

  test('rearmRefusedTopics re-asks every refused topic at once and leaves held ones untouched', async () => {
    const hub = new FakeHub({ maxRetention: 100 })
    const mux = createHubMux({
      hub,
      localDID: 'bob',
      subscribeRetryDelaysMs: FAST_RETRIES,
      onSubscribeFailed: () => {},
    })
    mux.start()

    hub.refuseSubscribeWith('topic:a', new TopicDeniedError('no'))
    hub.refuseSubscribeWith('topic:b', new TopicDeniedError('no'))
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
    expect(hub.subscriberCount('topic:a')).toBe(1)
    expect(hub.subscriberCount('topic:b')).toBe(1)
    expect(hub.subscribeAttempts('topic:ok')).toBe(okAttempts)

    await mux.dispose()
  })

  test('a refusal of a request that was still open when topics were re-asked leads to one new request', async () => {
    const hub = new FakeHub({ maxRetention: 100 })
    const subscribe = hub.subscribe.bind(hub)
    const answers: Array<(error?: Error) => void> = []
    hub.subscribe = async (params) => {
      const error = await new Promise<Error | undefined>((resolve) => answers.push(resolve))
      if (error != null) throw error
      await subscribe(params)
    }
    const failures: Array<SubscribeFailure> = []
    const mux = createHubMux({
      hub,
      localDID: 'bob',
      subscribeRetryDelaysMs: FAST_RETRIES,
      onSubscribeFailed: (failure) => failures.push(failure),
    })
    mux.start()
    mux.retainTopic('topic:accepted', { retention: 50 })
    mux.retainTopic('topic:refused', { retention: 50 })
    mux.rearmRefusedTopics()
    const fetched = mux.fetchTopic({ topicID: 'topic:accepted' })
    answers[0]?.(new TopicDeniedError('not yet a member'))
    answers[1]?.(new TopicDeniedError('not yet a member'))
    await flush()
    expect(answers).toHaveLength(4)
    expect(failures).toEqual([])
    answers[2]?.()
    answers[3]?.(new TopicDeniedError('not a member'))
    await flush()
    expect(hub.subscriberCount('topic:accepted')).toBe(1)
    await expect(fetched).resolves.toMatchObject({ messages: [] })
    expect(answers).toHaveLength(4)
    expect(failures.map((failure) => failure.topicID)).toEqual(['topic:refused'])
    await mux.dispose()
  })

  test('the new request uses a proof that was added while the refused one was open', async () => {
    const hub = new FakeHub({ maxRetention: 100 })
    const requests: Array<{ proof: boolean; refuse: (error: Error) => void }> = []
    hub.subscribe = (params) =>
      new Promise((_, reject) => requests.push({ proof: params.proof != null, refuse: reject }))
    const mux = createHubMux({ hub, localDID: 'bob', onSubscribeFailed: () => {} })
    mux.start()
    mux.retainTopic('topic:proof', { retention: 50 })
    mux.retainTopic('topic:proof', { retention: 50, proof: async () => 'proof' })
    mux.rearmRefusedTopics()
    requests[0]?.refuse(new TopicDeniedError('not yet a member'))
    await flush()
    expect(requests.map((request) => request.proof)).toEqual([false, true])
    await mux.dispose()
  })

  test('rearm after dispose is a no-op', async () => {
    const hub = new FakeHub({ maxRetention: 100 })
    const mux = createHubMux({ hub, localDID: 'bob', onSubscribeFailed: () => {} })
    mux.start()
    hub.refuseSubscribeWith('topic:z', new TopicDeniedError('no'))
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
      logSource: 'loopback:test',
      hub,
      crypto,
      localDID: 'bob',
      protocols: { room },
      handlers: { room: {} } as never,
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

    await expect(
      peer.protocol('room').dispatch('room/typing', { data: { text: 'hi' } }),
    ).rejects.toThrow(RetentionExceededError)

    await peer.dispose()
  })
})

describe('the retention defaults', () => {
  test('sit strictly below the reference hub ceiling, with room for a host to override upward', async () => {
    expect(DEFAULT_APP_LOG_RETENTION_SECONDS).toBe(DEFAULT_COMMIT_LOG_RETENTION_SECONDS)

    expect(DEFAULT_COMMIT_LOG_RETENTION_SECONDS).toBeLessThan(DEFAULT_MAX_RETENTION)

    const hub = new FakeHub()
    const mux = createHubMux({ hub, localDID: 'bob' })
    mux.start()
    mux.retainTopic('topic:default', { retention: DEFAULT_COMMIT_LOG_RETENTION_SECONDS })
    mux.retainTopic('topic:over', { retention: DEFAULT_COMMIT_LOG_RETENTION_SECONDS + 86_400 })
    await flush()
    expect(hub.subscriberCount('topic:default')).toBe(1)
    expect(hub.subscriberCount('topic:over')).toBe(1)
    await mux.dispose()
  })
})

describe('the hub doubles refuse what a real hub refuses', () => {
  for (const [name, make] of [
    ['FakeHub', (max: number) => new FakeHub({ maxRetention: max })],
    ['DurableFakeHub', (max: number) => new DurableFakeHub({ maxRetention: max })],
  ] as const) {
    test(`${name} refuses a retention above its ceiling, and never clamps it`, async () => {
      const hub = make(100)
      expect(() =>
        hub.subscribe({ subscriberDID: 'bob', topicID: 'topic:c', retention: 101 }),
      ).toThrow(RetentionExceededError)
      await expect(hub.fetchTopic({ subscriberDID: 'bob', topicID: 'topic:c' })).rejects.toThrow(
        NotSubscribedError,
      )
      expect(hub.subscriberCount('topic:c')).toBe(0)

      hub.subscribe({ subscriberDID: 'bob', topicID: 'topic:c', retention: 100 })
      expect(hub.subscriberCount('topic:c')).toBe(1)
    })

    test(`${name} defaults its ceiling to the memory store's, so a default fixture is no laxer than a default hub`, () => {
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
      const refusing = new FakeHub({ maxRetention: 100 })

      const bare = createHubMux({ hub: refusing, localDID: 'bob' })
      bare.start()
      bare.retainTopic('topic:x', { retention: 101 })
      await flush()
      expect(refusing.subscriberCount('topic:x')).toBe(0)
      expect(warnings).toHaveLength(1)
      expect(String(warnings[0])).toContain('refused the subscription')

      warnings.length = 0
      const failures: Array<unknown> = []
      const wired = createHubMux({
        hub: refusing,
        localDID: 'carol',
        onSubscribeFailed: (failure) => failures.push(failure),
      })
      wired.start()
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

test('a local subscription signer failure is attempted exactly once', async () => {
  const hub = new FakeHub()
  const error = new Error('signer unavailable')
  let calls = 0
  hub.subscribe = async ({ proof }) => {
    await proof?.()
  }
  const failures: Array<SubscribeFailure> = []
  const mux = createHubMux({
    hub,
    localDID: 'bob',
    subscribeRetryDelaysMs: FAST_RETRIES,
    onSubscribeFailed: (failure) => failures.push(failure),
  })
  mux.start()
  try {
    mux.retainTopic('signed', {
      proof: async () => {
        calls++
        throw error
      },
    })
    await flush()
    expect(calls).toBe(1)
    expect(failures).toHaveLength(1)
    expect(failures[0]?.error).toBe(error)
    mux.rearmRefusedTopics()
    await flush()
    expect(calls).toBe(1)
    await expect(mux.fetchTopic({ topicID: 'signed' })).rejects.toBe(error)
  } finally {
    await mux.dispose()
  }
})

test('a later proof factory upgrades a retained mux topic and keeps the first factory', async () => {
  const hub = new FakeHub()
  const proofs: Array<string | undefined> = []
  hub.subscribe = async ({ proof }) => {
    proofs.push(await proof?.())
  }
  const mux = createHubMux({ hub, localDID: 'bob' })
  mux.start()
  try {
    mux.retainTopic('signed')
    await flush()
    mux.retainTopic('signed', { proof: async () => 'first' })
    await flush()
    mux.retainTopic('signed')
    mux.retainTopic('signed', { proof: async () => 'second' })
    await flush()
    expect(proofs).toEqual([undefined, 'first'])
  } finally {
    await mux.dispose()
  }
})

test('targeted rearm retries a local factory refusal with the retained factory', async () => {
  const hub = new FakeHub()
  const signerError = new Error('installed proof is not armed')
  const hubError = new AuthorizationDeniedError('hub still refuses')
  const factory = vi.fn(async (): Promise<string> => {
    throw signerError
  })
  const replacement = vi.fn(async (): Promise<string> => {
    throw new Error('wrong factory')
  })
  hub.subscribe = async ({ proof }) => {
    await proof?.()
    throw hubError
  }
  const failures: Array<SubscribeFailure> = []
  const mux = createHubMux({
    hub,
    localDID: 'bob',
    onSubscribeFailed: (failure) => failures.push(failure),
  })
  mux.start()
  try {
    mux.retainTopic('signed', { proof: factory })
    await expect.poll(() => failures.length).toBe(1)
    mux.retainTopic('signed', { proof: replacement })
    mux.rearmRefusedTopics()
    expect(factory).toHaveBeenCalledTimes(1)
    mux.rearmTopic('signed')
    await expect.poll(() => failures.length).toBe(2)
    expect(factory).toHaveBeenCalledTimes(2)
    expect(replacement).not.toHaveBeenCalled()
    await expect(mux.fetchTopic({ topicID: 'signed' })).rejects.toBe(signerError)
  } finally {
    await mux.dispose()
  }
})

test.each([
  new TopicDeniedError('topic refused'),
  new AuthorizationDeniedError(),
  new RetentionExceededError(),
  new RequestError(HubErrors.params('TOPIC_DENIED')),
  new RequestError(HubErrors.params('AUTHORIZATION_DENIED')),
  new RequestError(HubErrors.params('RETENTION_EXCEEDED')),
])('a topic refusal is latched permanently locally or remotely', async (error) => {
  const hub = new FakeHub()
  const failures: Array<SubscribeFailure> = []
  const mux = createHubMux({
    hub,
    localDID: 'bob',
    subscribeRetryDelaysMs: FAST_RETRIES,
    onSubscribeFailed: (failure) => failures.push(failure),
  })
  mux.start()
  try {
    hub.refuseSubscribeWith('topic:denied', error)
    mux.retainTopic('topic:denied')
    await flush()
    expect(hub.subscribeAttempts('topic:denied')).toBe(1)
    expect(failures).toHaveLength(1)
    expect(failures[0]?.permanent).toBe(true)
    await expect(mux.fetchTopic({ topicID: 'topic:denied' })).rejects.toBe(error)
  } finally {
    await mux.dispose()
  }
})
