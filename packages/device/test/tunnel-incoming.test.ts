import { createRuntime } from '@sozai/runtime'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import type { OpenContextTopicParams, TunnelContext } from '../src/tunnel-context.js'
import { createTunnelIncoming, type TunnelIncoming } from '../src/tunnel-incoming.js'
import { createDeviceTunnelSlots } from '../src/tunnel-limits.js'
import { pass, turns, useFakeClock } from './fixtures/turns.js'

beforeEach(() => useFakeClock())
afterEach(() => {
  vi.useRealTimers()
})

type Opened = OpenContextTopicParams & { release: () => Promise<void> }

function setup() {
  const runtime = createRuntime()
  const epochs: Array<{ incomingTopicID: string; dispose: () => void }> = []
  const opened: Array<Opened> = []
  const state = {
    topicID: 'incoming',
    epochRead: () => {},
    opening: async (): Promise<void> => {},
  }
  const warn = vi.fn()
  const context = {
    logger: { warn },
    localDID: 'did:example:alice',
    runtime,
    slots: createDeviceTunnelSlots({ now: () => performance.now() }),
    isConnected: () => true,
    groupEpoch: () => 1,
    hub: () => {
      throw new Error('The incoming topics do not use the hub directly')
    },
    readHandle: async () => {
      const epoch = { epoch: 1n, incomingTopicID: state.topicID, dispose: vi.fn() }
      epochs.push(epoch)
      state.epochRead()
      return epoch
    },
    openTopic: (params: OpenContextTopicParams) => {
      const ready = state.opening()
      const release = vi.fn(async () => {})
      opened.push({ ...params, release })
      return { ready, release }
    },
  } as unknown as TunnelContext
  const incoming: TunnelIncoming = createTunnelIncoming({ context, receive: () => {} })
  const expectReleased = () => {
    for (const { release } of opened) expect(release).toHaveBeenCalledOnce()
    for (const { dispose } of epochs) expect(dispose).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  }
  return { state, epochs, opened, incoming, warn, expectReleased }
}

test('a close right after the topic is ready releases it', async () => {
  const f = setup()
  f.state.opening = () => {
    queueMicrotask(() => f.incoming.close())
    return Promise.resolve()
  }
  f.incoming.listen()
  await turns(10)
  expect(f.opened).toHaveLength(1)
  f.expectReleased()
})

test('a close right after the epoch is read opens no topic', async () => {
  for (let delay = 0; delay < 8; delay++) {
    const f = setup()
    let isClosed = false
    f.state.epochRead = () => {
      const close = (left: number) =>
        queueMicrotask(() => {
          if (left > 0) return close(left - 1)
          isClosed = true
          f.incoming.close()
        })
      close(delay)
    }
    let openedLate = 0
    f.state.opening = async () => {
      if (isClosed) openedLate++
    }
    f.incoming.listen()
    await turns(10)
    expect(openedLate).toBe(0)
    f.expectReleased()
  }
})

test('a topic that becomes ready when a newer epoch comes does not stay', async () => {
  const f = setup()
  f.state.opening = () => {
    f.state.opening = async () => {}
    queueMicrotask(() => {
      f.state.topicID = 'newer'
      f.incoming.listen()
    })
    return Promise.resolve()
  }
  f.incoming.listen()
  await turns(10)
  expect(f.opened.map(({ topicID }) => topicID)).toEqual(['incoming', 'newer'])
  expect(f.opened[0]?.release).toHaveBeenCalledOnce()
  expect(f.epochs[0]?.dispose).toHaveBeenCalledOnce()
  expect(f.opened[1]?.release).not.toHaveBeenCalled()
  f.incoming.close()
  f.expectReleased()
})

test('a topic that cannot be opened gives its epoch back and is tried again', async () => {
  const f = setup()
  f.state.opening = () => {
    throw new Error('The hub is closed')
  }
  f.incoming.listen()
  await turns(10)
  expect(f.epochs).toHaveLength(1)
  expect(f.epochs[0]?.dispose).toHaveBeenCalledOnce()
  f.state.opening = async () => {}
  await pass(250)
  expect(f.opened).toHaveLength(1)
  f.incoming.close()
  f.expectReleased()
})

test('a topic that fails when a newer epoch comes does not release the newer one', async () => {
  const f = setup()
  f.incoming.listen()
  await turns(10)
  f.opened[0]?.onFailed(new Error('The receiver ended'))
  f.state.topicID = 'newer'
  f.incoming.listen()
  await turns(10)
  await pass(250)
  expect(f.opened.map(({ topicID }) => topicID)).toEqual(['incoming', 'newer'])
  expect(f.opened[0]?.release).toHaveBeenCalledOnce()
  expect(f.opened[1]?.release).not.toHaveBeenCalled()
  expect(f.warn).not.toHaveBeenCalled()
  f.incoming.close()
  f.expectReleased()
})
