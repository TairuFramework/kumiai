import { runInNewContext } from 'node:vm'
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

type OpenRemoteParams = { hub: FakeHub }

const openRemote = ({ hub }: OpenRemoteParams) =>
  createHubTunnelTransport<Msg, Msg>({
    hub,
    sessionID: options.sessionID,
    localDID: 'did:peer:remote',
    sendTopicID: options.receiveTopicID,
    receiveTopicID: options.sendTopicID,
  })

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
  vi.restoreAllMocks()
})

describe('receiver clean-up', () => {
  type CountingHubParams = { iteratorCloses: boolean }

  function countingHub({ iteratorCloses }: CountingHubParams) {
    const fake = new FakeHub()
    const subscriptionReturn = vi.fn()
    const iteratorReturn = vi.fn(async () => ({ done: true as const, value: undefined }))
    const hub: MailboxHub = {
      publish: (params) => fake.publish(params),
      subscribe: (params) => fake.subscribe(params),
      receive: (params): HubReceiveSubscription => {
        const iterator = fake.receive(params)[Symbol.asyncIterator]()
        return {
          [Symbol.asyncIterator]: () => ({
            next: () => iterator.next(),
            ...(iteratorCloses ? { return: iteratorReturn } : {}),
          }),
          return: subscriptionReturn,
        }
      },
    }
    return { hub, subscriptionReturn, iteratorReturn }
  }

  test.each([
    { kind: 'plain', iteratorCloses: true },
    { kind: 'plain', iteratorCloses: false },
    { kind: 'encrypted', iteratorCloses: true },
    { kind: 'encrypted', iteratorCloses: false },
  ])('a $kind tunnel closes its receiver once (iterator return: $iteratorCloses)', async (c) => {
    const { hub, subscriptionReturn, iteratorReturn } = countingHub(c)
    const transport =
      c.kind === 'plain'
        ? open({ hub })
        : createEncryptedHubTunnelTransport<Msg, Msg>({
            ...options,
            hub,
            groupID: 'group',
            encryptor: new FakeEncryptor({ key: new Uint8Array([1]) }),
          })
    await transport.dispose()
    await nextTask()
    expect(iteratorReturn).toHaveBeenCalledTimes(c.iteratorCloses ? 1 : 0)
    expect(subscriptionReturn).toHaveBeenCalledTimes(c.iteratorCloses ? 0 : 1)
  })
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
    [
      'rejects with a promise of another realm',
      () => runInNewContext("Promise.reject(new Error('callback failed'))"),
    ],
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
