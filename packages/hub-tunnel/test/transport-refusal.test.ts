import { RetentionExceededError, TopicDeniedError } from '@kumiai/hub-protocol'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { createEncryptedHubTunnelTransport } from '../src/encrypted-transport.js'
import { encodeFrame, type HubFrame, type HubFrameMessageBody } from '../src/frame.js'
import {
  createHubTunnelTransport,
  type HubReceiveSubscription,
  type HubTunnelTransportParams,
  type MailboxHub,
} from '../src/transport.js'
import { FakeEncryptor } from './fixtures/fake-encryptor.js'
import { FakeHub } from './fixtures/fake-hub.js'

type Msg = HubFrameMessageBody

const options = {
  sessionID: 'session',
  localDID: 'did:peer:local',
  sendTopicID: 'topic:out',
  receiveTopicID: 'topic:in',
}
const message = (msg: string): Msg => ({ header: {}, payload: { typ: 'test', msg } })

type OpenParams = Partial<HubTunnelTransportParams> & { hub: MailboxHub }

const open = (params: OpenParams) => createHubTunnelTransport<Msg, Msg>({ ...options, ...params })

type OpenRemoteParams = { hub: FakeHub; onSessionEnd?: () => void }

const openRemote = ({ hub, onSessionEnd }: OpenRemoteParams) =>
  createHubTunnelTransport<Msg, Msg>({
    hub,
    sessionID: options.sessionID,
    localDID: 'did:peer:remote',
    sendTopicID: options.receiveTopicID,
    receiveTopicID: options.sendTopicID,
    onSessionEnd,
  })

function refusingHub(subscribe: MailboxHub['subscribe']) {
  const fake = new FakeHub()
  const hub: MailboxHub = {
    publish: (params) => fake.publish(params),
    subscribe,
    unsubscribe: (params) => fake.unsubscribe(params),
    receive: (params) => fake.receive(params),
    events: fake.events,
  }
  return { fake, hub }
}

function collectUnhandled(): Array<unknown> {
  const caught: Array<unknown> = []
  const listener = (reason: unknown) => {
    caught.push(reason)
  }
  process.on('unhandledRejection', listener)
  cleanups.push(() => process.off('unhandledRejection', listener))
  return caught
}

const cleanups: Array<() => void> = []
const nextTask = () => new Promise<void>((resolve) => setImmediate(resolve))

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('a refused receive topic', () => {
  test.each([
    ['denied', new TopicDeniedError('denied')],
    ['refused for its retention', new RetentionExceededError('too long')],
  ])('fails reads when the first subscription is %s', async (_label, error) => {
    const { fake, hub } = refusingHub(async () => {
      throw error
    })
    const transport = open({ hub })
    await expect(transport.read()).rejects.toBe(error)
    await expect(transport.write(message('late'))).rejects.toThrow('torn down')
    expect(fake.subscriberCount(options.localDID)).toBe(0)
    await transport.dispose().catch(() => {})
  })

  test('fails reads when the first subscription throws', async () => {
    const error = new TopicDeniedError('denied')
    const { hub } = refusingHub(() => {
      throw error
    })
    const transport = open({ hub, reconnectTimeoutMs: 60_000 })
    await expect(transport.read()).rejects.toBe(error)
    await transport.dispose().catch(() => {})
  })

  test('keeps reading when the first subscription fails for another reason', async () => {
    const { fake, hub } = refusingHub(async () => {
      throw new Error('hub did not answer')
    })
    const transport = open({ hub })
    const remote = openRemote({ hub: fake })
    await nextTask()
    fake.subscribe({ subscriberDID: options.localDID, topicID: options.receiveTopicID })
    await remote.write(message('later'))
    expect((await transport.read()).value).toEqual(message('later'))
    await transport.dispose()
    await remote.dispose()
  })

  test('ends the session of the other side', async () => {
    const hub = new FakeHub()
    const ended = vi.fn()
    const transport = open({ hub, reconnectTimeoutMs: 60_000 })
    const remote = openRemote({ hub, onSessionEnd: ended })
    const error = new TopicDeniedError('denied')
    const reading = transport.read()
    hub.simulateSubscriptionFailed({ topicID: options.receiveTopicID, error })
    await expect(reading).rejects.toBe(error)
    expect((await remote.read()).done).toBe(true)
    expect(ended).toHaveBeenCalledOnce()
    await transport.dispose().catch(() => {})
    await remote.dispose()
  })

  test('disposal ends the wait for another session-end attempt', async () => {
    vi.useFakeTimers()
    const hub = new FakeHub()
    const publish = vi.spyOn(hub, 'publish').mockRejectedValue(new Error('offline'))
    const transport = open({ hub, reconnectTimeoutMs: 60_000 })
    const error = new TopicDeniedError('denied')
    const reading = transport.read()
    hub.simulateSubscriptionFailed({ topicID: options.receiveTopicID, error })
    await expect(reading).rejects.toBe(error)
    await vi.advanceTimersByTimeAsync(0)
    expect(hub.events.listenerCount('status')).toBe(1)

    await transport.dispose().catch(() => {})
    await vi.advanceTimersByTimeAsync(0)
    expect(hub.events.listenerCount('status')).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
    hub.simulateConnected()
    await vi.advanceTimersByTimeAsync(0)
    expect(publish).toHaveBeenCalledOnce()
  })

  test('a session-end attempt after the refusal can still use the next connection', async () => {
    const hub = new FakeHub()
    const publish = vi.spyOn(hub, 'publish').mockRejectedValueOnce(new Error('offline'))
    const transport = open({ hub, reconnectTimeoutMs: 60_000 })
    const remote = openRemote({ hub })
    const error = new TopicDeniedError('denied')
    const reading = transport.read()
    hub.simulateSubscriptionFailed({ topicID: options.receiveTopicID, error })
    hub.simulateConnected()
    await expect(reading).rejects.toBe(error)
    expect((await remote.read()).done).toBe(true)
    expect(publish).toHaveBeenCalledTimes(2)
    await transport.dispose().catch(() => {})
    await remote.dispose()
  })
})

describe('receiver clean-up', () => {
  function countingHub() {
    const fake = new FakeHub()
    const subscriptionReturn = vi.fn()
    const iteratorReturn = vi.fn(async () => ({ done: true as const, value: undefined }))
    const hub: MailboxHub = {
      publish: (params) => fake.publish(params),
      subscribe: (params) => fake.subscribe(params),
      receive: (params): HubReceiveSubscription => {
        const iterator = fake.receive(params)[Symbol.asyncIterator]()
        return {
          [Symbol.asyncIterator]: () => ({ next: () => iterator.next(), return: iteratorReturn }),
          return: subscriptionReturn,
        }
      },
    }
    return { hub, subscriptionReturn, iteratorReturn }
  }

  test.each(['plain', 'encrypted'] as const)(
    'a %s tunnel closes the subscription once',
    async (kind) => {
      const { hub, subscriptionReturn, iteratorReturn } = countingHub()
      const transport =
        kind === 'plain'
          ? open({ hub })
          : createEncryptedHubTunnelTransport<Msg, Msg>({
              ...options,
              hub,
              groupID: 'group',
              encryptor: new FakeEncryptor({ key: new Uint8Array([1]) }),
            })
      await transport.dispose()
      await nextTask()
      expect(subscriptionReturn).toHaveBeenCalledOnce()
      expect(iteratorReturn).not.toHaveBeenCalled()
    },
  )
})

describe('a callback that fails', () => {
  const failures = [
    [
      'throws',
      () => {
        throw new Error('callback failed')
      },
    ],
    ['rejects', () => Promise.reject(new Error('callback failed'))],
  ] as const

  test.each(failures)('onEvent %s and later frames are still read', async (_label, onEvent) => {
    const unhandled = collectUnhandled()
    const reported = vi.spyOn(console, 'error').mockImplementation(() => {})
    const hub = new FakeHub()
    const transport = open({ hub, onEvent })
    const remote = openRemote({ hub })
    const stale: HubFrame = { v: 1, sessionID: 'old', kind: 'session-end', seq: 0 }
    await hub.publish({
      senderDID: 'did:peer:remote',
      topicID: options.receiveTopicID,
      payload: encodeFrame(stale),
    })
    await remote.write(message('after'))
    expect((await transport.read()).value).toEqual(message('after'))
    await nextTask()
    expect(unhandled).toEqual([])
    expect(reported).toHaveBeenCalledWith(
      expect.stringContaining('onEvent'),
      expect.objectContaining({ message: 'callback failed' }),
    )
    await transport.dispose()
    await remote.dispose()
  })

  test('onEvent throws in an encrypted tunnel and later frames are still read', async () => {
    const unhandled = collectUnhandled()
    const reported = vi.spyOn(console, 'error').mockImplementation(() => {})
    const hub = new FakeHub()
    const key = new Uint8Array([1])
    const shared = { hub, groupID: 'group', sessionID: options.sessionID }
    const transport = createEncryptedHubTunnelTransport<Msg, Msg>({
      ...options,
      ...shared,
      encryptor: new FakeEncryptor({ key }),
      onEvent: () => {
        throw new Error('callback failed')
      },
    })
    const remote = createEncryptedHubTunnelTransport<Msg, Msg>({
      ...shared,
      localDID: 'did:peer:remote',
      sendTopicID: options.receiveTopicID,
      receiveTopicID: options.sendTopicID,
      encryptor: new FakeEncryptor({ key }),
    })
    await hub.publish({
      senderDID: 'did:peer:remote',
      topicID: options.receiveTopicID,
      payload: new TextEncoder().encode('not-an-envelope'),
    })
    await remote.write(message('after'))
    expect((await transport.read()).value).toEqual(message('after'))
    await nextTask()
    expect(unhandled).toEqual([])
    expect(reported).toHaveBeenCalled()
    await transport.dispose()
    await remote.dispose()
  })

  test.each(failures)('onSessionEnd %s and the reader still ends', async (_label, onSessionEnd) => {
    const unhandled = collectUnhandled()
    const reported = vi.spyOn(console, 'error').mockImplementation(() => {})
    const hub = new FakeHub()
    const transport = open({ hub, onSessionEnd })
    const remote = openRemote({ hub })
    await remote.dispose()
    expect((await transport.read()).done).toBe(true)
    await nextTask()
    expect(unhandled).toEqual([])
    expect(reported).toHaveBeenCalledWith(
      expect.stringContaining('onSessionEnd'),
      expect.objectContaining({ message: 'callback failed' }),
    )
    await transport.dispose()
  })
})
