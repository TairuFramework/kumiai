import type { StoredMessage } from '@kumiai/hub-protocol'
import type { HubBaseReceiveParams, HubReceiveSubscription, LogHub } from '@kumiai/hub-tunnel'
import { FakeHub } from '@kumiai/rpc-testing'
import { getDefaultConfig, reset, setup } from '@sozai/log'
import { describe, expect, test, vi } from 'vitest'

import { createHubMux, type ReceiveLaneEnded } from '../src/hub-mux.js'

const flush = () => new Promise((r) => setTimeout(r, 10))

describe('the mux reports a push lane that ended without being asked to', () => {
  function endableHub(hub: FakeHub, end: 'done' | 'throw'): { hub: LogHub; endLane: () => void } {
    let ended = false
    const wrapped: LogHub = {
      publish: hub.publish.bind(hub),
      subscribe: hub.subscribe.bind(hub),
      unsubscribe: hub.unsubscribe.bind(hub),
      fetchTopic: hub.fetchTopic.bind(hub),
      receive({ subscriberDID }: HubBaseReceiveParams): HubReceiveSubscription {
        const inner = hub.receive({ subscriberDID })
        const innerIterator = inner[Symbol.asyncIterator]()
        return {
          [Symbol.asyncIterator]: () => ({
            async next(): Promise<IteratorResult<StoredMessage>> {
              if (ended) {
                if (end === 'throw') throw new Error('receive writer already bound')
                return { value: undefined, done: true }
              }
              return await innerIterator.next()
            },
          }),
          return: inner.return?.bind(inner) ?? (() => {}),
        }
      },
    }
    return {
      hub: wrapped,
      endLane: () => {
        ended = true
      },
    }
  }

  test('the receive controller is separate from the hub and subscription', () => {
    const fixture = endableHub(new FakeHub(), 'done')
    expect(fixture).toHaveProperty('hub')
    expect(fixture).toHaveProperty('endLane', expect.any(Function))
  })

  test('an ending channel is reported once, with no error', async () => {
    const hub = new FakeHub()
    const wrapped = endableHub(hub, 'done')
    const ended: Array<ReceiveLaneEnded> = []
    const mux = createHubMux({
      hub: wrapped.hub,
      localDID: 'bob',
      onReceiveEnded: (event) => ended.push(event),
    })
    mux.start()

    const got: Array<string> = []
    mux.onInbound({ topicID: 'topic:x', listener: (message) => got.push(message.sequenceID) })
    await hub.publish({ senderDID: 'alice', topicID: 'topic:x', payload: new Uint8Array([1]) })
    await flush()
    expect(got).toHaveLength(1)
    expect(ended).toEqual([])

    wrapped.endLane()
    await hub.publish({ senderDID: 'alice', topicID: 'topic:x', payload: new Uint8Array([2]) })
    await flush()

    expect(ended).toEqual([{}])
    await mux.dispose()
  })

  test('a throwing channel is reported with what it threw', async () => {
    const hub = new FakeHub()
    const wrapped = endableHub(hub, 'throw')
    const ended: Array<ReceiveLaneEnded> = []
    const mux = createHubMux({
      hub: wrapped.hub,
      localDID: 'bob',
      onReceiveEnded: (event) => ended.push(event),
    })
    mux.start()
    mux.onInbound({ topicID: 'topic:x', listener: () => {} })
    await hub.publish({ senderDID: 'alice', topicID: 'topic:x', payload: new Uint8Array([1]) })
    await flush()

    wrapped.endLane()
    await hub.publish({ senderDID: 'alice', topicID: 'topic:x', payload: new Uint8Array([2]) })
    await flush()

    expect(ended).toHaveLength(1)
    const first = ended[0]
    if (first == null) throw new Error('expected one lane-ended report')
    expect((first.error as Error).message).toContain('already bound')
    await mux.dispose()
  })

  test('with no handler wired, the ending is warned rather than swallowed', async () => {
    const hub = new FakeHub()
    const wrapped = endableHub(hub, 'done')
    const warnings: Array<unknown> = []
    const warn = console.error
    console.error = (...args: Array<unknown>) => void warnings.push(args[0])
    try {
      const mux = createHubMux({
        hub: wrapped.hub,
        localDID: 'bob',
      })
      mux.start()
      mux.onInbound({ topicID: 'topic:x', listener: () => {} })
      await hub.publish({ senderDID: 'alice', topicID: 'topic:x', payload: new Uint8Array([1]) })
      await flush()
      expect(warnings).toEqual([])

      wrapped.endLane()
      await hub.publish({ senderDID: 'alice', topicID: 'topic:x', payload: new Uint8Array([2]) })
      await flush()

      expect(warnings).toHaveLength(1)
      expect(String(warnings[0])).toContain('push lane ended')
      await mux.dispose()
    } finally {
      console.error = warn
    }
  })

  test('a handler the host DID wire replaces the warning rather than adding to it', async () => {
    const hub = new FakeHub()
    const wrapped = endableHub(hub, 'done')
    const warnings: Array<unknown> = []
    const ended: Array<ReceiveLaneEnded> = []
    const warn = console.error
    console.error = (...args: Array<unknown>) => void warnings.push(args[0])
    try {
      const mux = createHubMux({
        hub: wrapped.hub,
        localDID: 'bob',
        onReceiveEnded: (event) => ended.push(event),
      })
      mux.start()
      mux.onInbound({ topicID: 'topic:x', listener: () => {} })
      await hub.publish({ senderDID: 'alice', topicID: 'topic:x', payload: new Uint8Array([1]) })
      await flush()

      wrapped.endLane()
      await hub.publish({ senderDID: 'alice', topicID: 'topic:x', payload: new Uint8Array([2]) })
      await flush()

      expect(ended).toHaveLength(1)
      expect(warnings).toEqual([])
      await mux.dispose()
    } finally {
      console.error = warn
    }
  })

  test('with logging configured, the report goes to the logger and not the console', async () => {
    const hub = new FakeHub()
    const wrapped = endableHub(hub, 'done')
    const records: Array<{ category: ReadonlyArray<string>; level: string }> = []
    const consoleErrors: Array<unknown> = []
    const realError = console.error
    console.error = (...args: Array<unknown>) => void consoleErrors.push(args[0])
    setup({
      sinks: {
        capture: (record) => {
          records.push({ category: record.category, level: record.level })
        },
      },
      loggers: [
        { category: ['logtape', 'meta'], lowestLevel: 'error', sinks: [] },
        { category: ['kumiai'], lowestLevel: 'debug', sinks: ['capture'] },
      ],
    })
    try {
      const mux = createHubMux({
        hub: wrapped.hub,
        localDID: 'bob',
      })
      mux.start()
      mux.onInbound({ topicID: 'topic:x', listener: () => {} })
      await hub.publish({ senderDID: 'alice', topicID: 'topic:x', payload: new Uint8Array([1]) })
      await flush()

      wrapped.endLane()
      await hub.publish({ senderDID: 'alice', topicID: 'topic:x', payload: new Uint8Array([2]) })
      await flush()

      expect(records).toHaveLength(1)
      expect(records[0]?.category).toEqual(['kumiai', 'rpc'])
      expect(records[0]?.level).toBe('error')
      expect(consoleErrors).toEqual([])
      await mux.dispose()
    } finally {
      console.error = realError
      reset()
    }
  })

  test('a default setup() carries the report rather than dropping it', async () => {
    const hub = new FakeHub()
    const wrapped = endableHub(hub, 'done')
    const error = vi.fn()
    setup(getDefaultConfig({ console: { error } as unknown as Console }))
    try {
      const mux = createHubMux({
        hub: wrapped.hub,
        localDID: 'bob',
      })
      mux.start()
      mux.onInbound({ topicID: 'topic:x', listener: () => {} })
      await hub.publish({ senderDID: 'alice', topicID: 'topic:x', payload: new Uint8Array([1]) })
      await flush()

      wrapped.endLane()
      await hub.publish({ senderDID: 'alice', topicID: 'topic:x', payload: new Uint8Array([2]) })
      await flush()

      expect(error).toHaveBeenCalledOnce()
      await mux.dispose()
    } finally {
      reset()
    }
  })

  test('dispose ends the lane and says nothing, because the caller asked for it', async () => {
    const hub = new FakeHub()
    const ended: Array<ReceiveLaneEnded> = []
    const mux = createHubMux({
      hub,
      localDID: 'bob',
      onReceiveEnded: (event) => ended.push(event),
    })
    mux.start()
    const got: Array<string> = []
    mux.onInbound({ topicID: 'topic:x', listener: (message) => got.push(message.sequenceID) })
    await hub.publish({ senderDID: 'alice', topicID: 'topic:x', payload: new Uint8Array([1]) })
    await flush()
    expect(got).toHaveLength(1)

    await mux.dispose()
    await flush()
    expect(ended).toEqual([])
  })
})
