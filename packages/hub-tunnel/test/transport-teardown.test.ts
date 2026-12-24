import type { StoredMessage } from '@kumiai/hub-protocol'
import { TimeoutInterruption } from '@sozai/async'
import { describe, expect, test, vi } from 'vitest'

import { decodeFrame, encodeFrame, type HubFrame } from '../src/frame.js'
import type { HubPublishParams, HubReceiveSubscription, MailboxHub } from '../src/transport.js'
import { createHubTunnelTransport } from '../src/transport.js'
import { FakeHub } from './fixtures/fake-hub.js'

const flush = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms))

type Recorder = {
  hub: MailboxHub
  published: Array<HubPublishParams>
  unsubscribed: Array<[string, string]>
}

function recordingHub(): Recorder {
  const fake = new FakeHub()
  const published: Array<HubPublishParams> = []
  const unsubscribed: Array<[string, string]> = []
  const hub: MailboxHub = {
    publish: (params) => {
      published.push(params)
      return fake.publish(params)
    },
    subscribe: ({ subscriberDID, topicID, ...options }) =>
      fake.subscribe({ subscriberDID, topicID, ...options }),
    unsubscribe: ({ subscriberDID, topicID }) => {
      unsubscribed.push([subscriberDID, topicID])
      return fake.unsubscribe({ subscriberDID, topicID })
    },
    receive: ({ subscriberDID }) => fake.receive({ subscriberDID }),
  }
  return { hub, published, unsubscribed }
}

type ReturnBehavior =
  | { kind: 'delegate' }
  | { kind: 'delay'; ms: number }
  | { kind: 'hang' }
  | { kind: 'reject'; error: unknown }
  | { kind: 'throw'; error: unknown }

type ControllableRecorder = {
  hub: MailboxHub
  fake: FakeHub
  published: Array<HubPublishParams>
  unsubscribed: Array<[string, string]>
  acked: Array<string>
  setReturnBehavior: (behavior: ReturnBehavior) => void
  rejectNextOnce: (error: unknown) => void
  returnCallCount: () => number
}

function controllableHub(): ControllableRecorder {
  const fake = new FakeHub()
  const published: Array<HubPublishParams> = []
  const unsubscribed: Array<[string, string]> = []
  const acked: Array<string> = []
  let returnBehavior: ReturnBehavior = { kind: 'delegate' }
  let nextRejection: { error: unknown } | undefined
  let returnCalls = 0

  const hub: MailboxHub = {
    publish: (params) => {
      published.push(params)
      return fake.publish(params)
    },
    subscribe: ({ subscriberDID, topicID, ...options }) =>
      fake.subscribe({ subscriberDID, topicID, ...options }),
    unsubscribe: ({ subscriberDID, topicID }) => {
      unsubscribed.push([subscriberDID, topicID])
      return fake.unsubscribe({ subscriberDID, topicID })
    },
    receive: ({ subscriberDID }): HubReceiveSubscription => {
      const inner = fake.receive({ subscriberDID })
      const innerIterator = inner[Symbol.asyncIterator]()
      const iterator: AsyncIterator<StoredMessage> = {
        next: () => {
          if (nextRejection != null) {
            const { error } = nextRejection
            nextRejection = undefined
            return Promise.reject(error)
          }
          return innerIterator.next()
        },
        return: () => {
          returnCalls++
          switch (returnBehavior.kind) {
            case 'delegate':
              return Promise.resolve(innerIterator.return?.() ?? { value: undefined, done: true })
            case 'delay': {
              const { ms } = returnBehavior
              return new Promise((resolve) => {
                setTimeout(() => {
                  resolve({ value: undefined, done: true })
                }, ms)
              })
            }
            case 'hang': {
              return new Promise<never>(() => {})
            }
            case 'reject': {
              const { error } = returnBehavior
              return Promise.reject(error)
            }
            case 'throw': {
              const { error } = returnBehavior
              throw error
            }
          }
        },
      }
      return {
        [Symbol.asyncIterator]: () => iterator,
        ack: (sequenceID: string) => {
          acked.push(sequenceID)
        },
      }
    },
    events: fake.events,
  }

  return {
    hub,
    fake,
    published,
    unsubscribed,
    acked,
    setReturnBehavior: (behavior) => {
      returnBehavior = behavior
    },
    rejectNextOnce: (error) => {
      nextRejection = { error }
    },
    returnCallCount: () => returnCalls,
  }
}

type PublishSessionEndParams = {
  hub: MailboxHub
  sessionID: string
  peerDID: string
  receiveTopicID: string
  seq?: number
}

const publishSessionEnd = async ({
  hub,
  sessionID,
  peerDID,
  receiveTopicID,
  seq = 0,
}: PublishSessionEndParams): Promise<void> => {
  const frame: HubFrame = { v: 1, sessionID, kind: 'session-end', seq }
  await hub.publish({
    senderDID: peerDID,
    topicID: receiveTopicID,
    payload: encodeFrame(frame),
  })
}

describe('createHubTunnelTransport teardown', () => {
  test('dispose publishes a session-end frame and unsubscribes', async () => {
    const { hub, published, unsubscribed } = recordingHub()
    const transport = createHubTunnelTransport({
      hub,
      sessionID: 'teardown-dispose',
      localDID: 'did:key:local',
      sendTopicID: 'topic:out',
      receiveTopicID: 'topic:in',
    })
    await flush()

    await transport.dispose()
    await flush()

    const endFrames = published
      .filter((params) => params.topicID === 'topic:out')
      .map((params) => decodeFrame(params.payload) as HubFrame)
      .filter((frame) => frame.kind === 'session-end')
    expect(endFrames).toHaveLength(1)
    expect(endFrames[0]?.sessionID).toBe('teardown-dispose')

    expect(unsubscribed).toContainEqual(['did:key:local', 'topic:in'])
  })

  test('an aborted signal takes the same teardown path', async () => {
    const { hub, published, unsubscribed } = recordingHub()
    const controller = new AbortController()
    const transport = createHubTunnelTransport({
      hub,
      sessionID: 'teardown-abort',
      localDID: 'did:key:local',
      sendTopicID: 'topic:out',
      receiveTopicID: 'topic:in',
      signal: controller.signal,
    })
    await flush()

    controller.abort(new Error('user cancel'))
    await flush()

    const endFrames = published
      .filter((params) => params.topicID === 'topic:out')
      .map((params) => decodeFrame(params.payload) as HubFrame)
      .filter((frame) => frame.kind === 'session-end')
    expect(endFrames).toHaveLength(1)
    expect(unsubscribed).toContainEqual(['did:key:local', 'topic:in'])

    await transport.dispose().catch(() => {})
    await flush()
    expect(
      published
        .filter((params) => params.topicID === 'topic:out')
        .map((params) => decodeFrame(params.payload) as HubFrame)
        .filter((frame) => frame.kind === 'session-end'),
    ).toHaveLength(1)
  })

  test.each(['publish', 'subscribe'] as const)(
    'an aborted signal releases a write whose %s the hub never answers',
    async (request) => {
      const { hub, published } = recordingHub()
      const { promise: unanswered } = Promise.withResolvers<never>()
      const asked = Promise.withResolvers<void>()
      const controller = new AbortController()
      const transport = createHubTunnelTransport<unknown, unknown>({
        hub: {
          ...hub,
          [request]: () => {
            asked.resolve()
            return unanswered
          },
        },
        sessionID: 'sess-unanswered',
        localDID: 'did:peer:local',
        sendTopicID: 'send',
        receiveTopicID: 'receive',
        signal: controller.signal,
      })
      const write = transport.write({ hello: true }).catch((error: unknown) => error)
      await asked.promise
      await flush()
      controller.abort(new Error('stop'))

      expect(await write).toBeInstanceOf(Error)
      await transport.dispose()
      const messages = published.filter(({ payload }) => decodeFrame(payload).kind === 'message')
      expect(messages).toEqual([])
    },
    1000,
  )

  test('pre-aborted signal: hub-status listener is never left registered (Slice 2, Finding A)', async () => {
    const { hub, fake, unsubscribed } = controllableHub()
    const onSpy = vi.spyOn(fake.events, 'on')

    const c = new AbortController()
    c.abort(new Error('pre-aborted'))

    createHubTunnelTransport({
      hub,
      sessionID: 'teardown-pre-aborted',
      localDID: 'did:key:local',
      sendTopicID: 'topic:out',
      receiveTopicID: 'topic:in',
      reconnectTimeoutMs: 30,
      signal: c.signal,
    })
    await flush()

    expect(onSpy).not.toHaveBeenCalled()
    expect(unsubscribed).toHaveLength(1)

    fake.simulateReconnecting()
    await flush(60)
    expect(unsubscribed).toHaveLength(1)
  })

  describe('cleanup-bypass (Slice 2)', () => {
    test('next() rejection path: dispose() after still runs full cleanup', async () => {
      const { hub, unsubscribed, rejectNextOnce, fake } = controllableHub()
      rejectNextOnce(new Error('next boom'))

      const transport = createHubTunnelTransport({
        hub,
        sessionID: 'teardown-next-reject',
        localDID: 'did:key:local',
        sendTopicID: 'topic:out',
        receiveTopicID: 'topic:in',
        reconnectTimeoutMs: 30,
      })

      await expect(transport.read()).rejects.toThrow('next boom')

      await transport.dispose().catch(() => {})
      await flush()

      expect(unsubscribed).toContainEqual(['did:key:local', 'topic:in'])

      fake.simulateReconnecting()
      await flush(60)
      expect(unsubscribed.length).toBe(1)
    })

    test('result.done path: dispose() after still runs full cleanup', async () => {
      const { hub, unsubscribed, fake } = controllableHub()

      const transport = createHubTunnelTransport({
        hub,
        sessionID: 'teardown-result-done',
        localDID: 'did:key:local',
        sendTopicID: 'topic:out',
        receiveTopicID: 'topic:in',
        reconnectTimeoutMs: 30,
      })
      await flush()

      const readPromise = transport.read()
      fake.disconnect('did:key:local')
      const result = await readPromise
      expect(result.done).toBe(true)

      await transport.dispose().catch(() => {})
      await flush()

      expect(unsubscribed).toContainEqual(['did:key:local', 'topic:in'])

      fake.simulateReconnecting()
      await flush(60)
      expect(unsubscribed.length).toBe(1)
    })

    test('remote session-end path: dispose() after still runs full cleanup', async () => {
      const { hub, unsubscribed, fake } = controllableHub()

      const transport = createHubTunnelTransport({
        hub,
        sessionID: 'teardown-session-end',
        localDID: 'did:key:local',
        sendTopicID: 'topic:out',
        receiveTopicID: 'topic:in',
        reconnectTimeoutMs: 30,
      })
      await flush()

      await publishSessionEnd({
        hub,
        sessionID: 'teardown-session-end',
        peerDID: 'did:key:remote',
        receiveTopicID: 'topic:in',
      })
      await flush()

      await transport.dispose().catch(() => {})
      await flush()

      expect(unsubscribed).toContainEqual(['did:key:local', 'topic:in'])

      fake.simulateReconnecting()
      await flush(60)
      expect(unsubscribed.length).toBe(1)
    })
  })

  describe('exception-safety (Slice 2, Finding E)', () => {
    test('unsubscribeEvents() throws synchronously: releaseResources() still completes the rest of cleanup', async () => {
      const { hub, fake, unsubscribed, published } = controllableHub()
      const originalOn = fake.events.on.bind(fake.events)
      vi.spyOn(fake.events, 'on').mockImplementation((name, listener, options) => {
        originalOn(name, listener, options)
        return () => {
          throw new Error('unsubscribeEvents boom')
        }
      })

      const controller = new AbortController()
      const removeSpy = vi.spyOn(controller.signal, 'removeEventListener')

      const transport = createHubTunnelTransport({
        hub,
        sessionID: 'teardown-unsub-events-throw',
        localDID: 'did:key:local',
        sendTopicID: 'topic:out',
        receiveTopicID: 'topic:in',
        reconnectTimeoutMs: 30,
        signal: controller.signal,
      })
      await flush()

      await transport.dispose().catch(() => {})
      await flush()

      expect(removeSpy).toHaveBeenCalledWith('abort', expect.any(Function))
      expect(unsubscribed).toContainEqual(['did:key:local', 'topic:in'])
      const endFrames = published
        .filter((params) => params.topicID === 'topic:out')
        .map((params) => decodeFrame(params.payload) as HubFrame)
        .filter((frame) => frame.kind === 'session-end')
      expect(endFrames).toHaveLength(1)

      fake.simulateReconnecting()
      await flush(60)
      expect(unsubscribed.length).toBe(1)
      expect(
        published
          .filter((params) => params.topicID === 'topic:out')
          .map((params) => decodeFrame(params.payload) as HubFrame)
          .filter((frame) => frame.kind === 'session-end'),
      ).toHaveLength(1)
    })

    test('iterator.return() throws synchronously: releaseResources() still completes the rest of cleanup', async () => {
      const { hub, unsubscribed, published, setReturnBehavior } = controllableHub()
      const returnError = new Error('sync return boom')
      setReturnBehavior({ kind: 'throw', error: returnError })

      const transport = createHubTunnelTransport({
        hub,
        sessionID: 'teardown-return-throw',
        localDID: 'did:key:local',
        sendTopicID: 'topic:out',
        receiveTopicID: 'topic:in',
      })
      await flush()

      await transport.dispose().catch(() => {})
      await flush()

      expect(unsubscribed).toContainEqual(['did:key:local', 'topic:in'])

      const endFrames = published
        .filter((params) => params.topicID === 'topic:out')
        .map((params) => decodeFrame(params.payload) as HubFrame)
        .filter((frame) => frame.kind === 'session-end')
      expect(endFrames).toHaveLength(1)
    })
  })

  test('session-end: ack is observed before iterator.return() resolves', async () => {
    const { hub, acked, setReturnBehavior, returnCallCount } = controllableHub()
    setReturnBehavior({ kind: 'delay', ms: 50 })

    const transport = createHubTunnelTransport({
      hub,
      sessionID: 'teardown-ack-order',
      localDID: 'did:key:local',
      sendTopicID: 'topic:out',
      receiveTopicID: 'topic:in',
    })
    await flush()

    await publishSessionEnd({
      hub,
      sessionID: 'teardown-ack-order',
      peerDID: 'did:key:remote',
      receiveTopicID: 'topic:in',
      seq: 0,
    })

    await flush(15)
    expect(acked).toHaveLength(1)
    expect(returnCallCount()).toBe(1)

    await flush(60)
    await transport.dispose().catch(() => {})
  })

  describe('drain close is fire-and-forget, never awaited (Slice 2)', () => {
    test('ordinary dispose(): resolves without awaiting the drain close', async () => {
      const { hub, setReturnBehavior, returnCallCount } = controllableHub()
      setReturnBehavior({ kind: 'hang' })

      const transport = createHubTunnelTransport({
        hub,
        sessionID: 'teardown-drain-dispose',
        localDID: 'did:key:local',
        sendTopicID: 'topic:out',
        receiveTopicID: 'topic:in',
      })
      await flush()

      await expect(transport.dispose()).resolves.toBeUndefined()
      expect(returnCallCount()).toBe(1)
    })

    test('remote session-end then dispose(): dispose() resolves without awaiting the drain close', async () => {
      const { hub, setReturnBehavior, returnCallCount } = controllableHub()
      setReturnBehavior({ kind: 'hang' })

      const transport = createHubTunnelTransport({
        hub,
        sessionID: 'teardown-drain-session-end',
        localDID: 'did:key:local',
        sendTopicID: 'topic:out',
        receiveTopicID: 'topic:in',
      })
      await flush()

      await publishSessionEnd({
        hub,
        sessionID: 'teardown-drain-session-end',
        peerDID: 'did:key:remote',
        receiveTopicID: 'topic:in',
      })
      await flush(10)
      expect(returnCallCount()).toBe(1)

      await expect(transport.dispose()).resolves.toBeUndefined()
      expect(returnCallCount()).toBe(1)
    })
  })

  test('voluntary dispose (Finding D): a rejecting return() is swallowed fire-and-forget, not warned or unhandled', async () => {
    const { hub, setReturnBehavior } = controllableHub()
    const returnError = new Error('return boom')
    setReturnBehavior({ kind: 'reject', error: returnError })

    const caught: Array<unknown> = []
    const onUnhandledRejection = (reason: unknown): void => {
      caught.push(reason)
    }
    process.on('unhandledRejection', onUnhandledRejection)

    const transport = createHubTunnelTransport({
      hub,
      sessionID: 'teardown-reject-dispose',
      localDID: 'did:key:local',
      sendTopicID: 'topic:out',
      receiveTopicID: 'topic:in',
    })
    await flush()

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      await expect(transport.dispose()).resolves.toBeUndefined()
      await flush(60)
      expect(caught).toHaveLength(0)
      expect(warnSpy).not.toHaveBeenCalledWith('Disposer dispose callback rejected', returnError)
    } finally {
      warnSpy.mockRestore()
      process.off('unhandledRejection', onUnhandledRejection)
    }
  })

  test('involuntary path (Finding D): a rejecting return() with no dispose() is not unhandled', async () => {
    const { hub, setReturnBehavior } = controllableHub()
    const returnError = new Error('idle return boom')
    setReturnBehavior({ kind: 'reject', error: returnError })

    const caught: Array<unknown> = []
    const onUnhandledRejection = (reason: unknown): void => {
      caught.push(reason)
    }
    process.on('unhandledRejection', onUnhandledRejection)

    const transport = createHubTunnelTransport({
      hub,
      sessionID: 'teardown-idle-unhandled',
      localDID: 'did:key:local',
      sendTopicID: 'topic:out',
      receiveTopicID: 'topic:in',
      idleTimeoutMs: 20,
    })

    try {
      await expect(transport.read()).rejects.toBeInstanceOf(TimeoutInterruption)
      await flush(60)
      expect(caught).toHaveLength(0)
    } finally {
      process.off('unhandledRejection', onUnhandledRejection)
      await transport.dispose().catch(() => {})
    }
  })
})
