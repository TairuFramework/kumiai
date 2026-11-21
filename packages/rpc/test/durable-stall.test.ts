import { encodeEventFrame } from '@kumiai/broadcast'
import { fromUTF } from '@sozai/codec'
import { describe, expect, test, vi } from 'vitest'

import { encodeAppAAD } from '../src/app-aad.js'
import type { AppDeliveryResumed, AppDeliveryStalled } from '../src/app-lane.js'
import { createAppLane } from '../src/app-lane.js'
import type { PendingAppFrame } from '../src/crypto.js'
import * as hostNotice from '../src/host-notice.js'
import { APP_TOPIC_LABEL, protocolTopic } from '../src/topic.js'
import { createMemoryAppCursorStore } from './fixtures/app-cursor.js'
import { testAppLaneParams } from './fixtures/app-lane.js'
import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import { completeTestRecord, createFakeCrypto, fakeEpochSecret } from './fixtures/fake-crypto.js'
import { buildLedgerCommit, chat, makeMLSPeer } from './fixtures/peer.js'

const topicID = protocolTopic({
  secret: fakeEpochSecret(1, APP_TOPIC_LABEL),
  epoch: 1,
  protocol: 'chat',
})
const secret = new Uint8Array(32).fill(0x97)

function pendingStore() {
  const rows = new Map<string, PendingAppFrame>()
  let fail = true
  return {
    rows,
    setFail(value: boolean) {
      fail = value
    },
    port: {
      async persistOpened(_state: Uint8Array, record: PendingAppFrame) {
        if (fail) throw new Error('storage unavailable')
        rows.set(record.frame.id, record)
      },
      async list() {
        return [...rows.values()]
      },
      async complete(id: string) {
        rows.delete(id)
      },
    },
  }
}

async function publish(
  hub: DurableFakeHub,
  sender: ReturnType<typeof createFakeCrypto>,
  text: string,
) {
  return hub.publish({
    topicID,
    senderDID: 'alice',
    payload: await sender.wrap({
      bytes: fromUTF(
        JSON.stringify({ v: 2, payload: { typ: 'event', prc: 'chat/posted', data: { text } } }),
      ),
      aad: encodeAppAAD({ topicID, intent: 'log' }),
    }),
    retain: 'log',
  })
}

describe('durable storage stall', () => {
  test('retryAppDelivery pulls a stalled frame immediately without recreating the peer', async () => {
    const hub = new DurableFakeHub()
    const store = pendingStore()
    const stalled = vi.fn()
    const resumed = vi.fn()
    const handler = vi.fn()
    const alice = makeMLSPeer(hub, 'alice', secret, { members: ['alice', 'bob'], epoch: 1 })
    const bob = makeMLSPeer(hub, 'bob', secret, {
      members: ['alice', 'bob'],
      crypto: createFakeCrypto({ epoch: 1, localDID: 'bob', pending: store.port }),
      handlers: { 'chat/posted': handler },
      onAppDeliveryStalled: stalled,
      onAppDeliveryResumed: resumed,
    })
    await bob.peer.protocol('chat').to('alice')
    hub.detach('bob')
    const frame = await publish(hub, createFakeCrypto({ epoch: 1, localDID: 'alice' }), 'retry')
    await alice.peer.commit(buildLedgerCommit(alice, []))
    await bob.peer.retryAppDelivery(topicID)
    await vi.waitFor(() => expect(stalled).toHaveBeenCalledTimes(1))
    expect(stalled).toHaveBeenCalledTimes(1)
    store.setFail(false)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await bob.peer.retryAppDelivery(topicID)
      expect(handler).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(0)
      await vi.waitFor(() => expect(bob.mls.epoch()).toBe(2))
      await vi.advanceTimersByTimeAsync(0)
    } finally {
      vi.useRealTimers()
    }
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1))
    await vi.waitFor(() =>
      expect(resumed).toHaveBeenCalledExactlyOnceWith({
        settlement: 'resumed',
        groupID: expect.any(String),
        protocol: 'chat',
        topicID,
        position: frame.sequenceID,
      }),
    )
    await bob.peer.retryAppDelivery(topicID)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(handler).toHaveBeenCalledTimes(1)
    expect(resumed).toHaveBeenCalledTimes(1)
    await bob.peer.dispose()
    await expect(bob.peer.retryAppDelivery()).resolves.toBeUndefined()
    expect(handler).toHaveBeenCalledTimes(1)
    await alice.peer.dispose()
  })

  test('reports each blocked protocol once across repeated drains', async () => {
    const anchor = { epoch: 1, secret: fakeEpochSecret(1, APP_TOPIC_LABEL) }
    const topics = ['chat', 'other'].map((name) =>
      protocolTopic({ secret: anchor.secret, epoch: 1, protocol: name }),
    )
    const sender = createFakeCrypto({ epoch: 2, localDID: 'alice' })
    const frames = await Promise.all(
      topics.map((topic) =>
        sender.wrap({
          bytes: fromUTF('future'),
          aad: encodeAppAAD({ topicID: topic, intent: 'log' }),
        }),
      ),
    )
    const notices = vi.fn()
    const resumed = vi.fn()
    const lane = createAppLane(
      testAppLaneParams({
        groupKey: { groupID: 'group', incarnation: 1 },
        mux: {
          retainTopic() {},
          async fetchTopic({ topicID: requested, after }: { topicID: string; after?: string }) {
            const index = topics.indexOf(requested)
            return {
              messages:
                after == null && index >= 0
                  ? [{ sequenceID: '000000000001', payload: frames[index] }]
                  : [],
              head: '000000000001',
              oldest: '000000000001',
            }
          },
        } as never,
        appliedEpoch: () => 1,
        crypto: createFakeCrypto({
          epoch: 1,
          localDID: 'bob',
          pending: {
            async persistOpened() {},
            async list() {
              return []
            },
            async complete() {},
          },
        }),
        localDID: 'bob',
        protocols: { chat, other: chat },
        eventHandlers: new Map(),
        retentionSeconds: 60,
        onAppDeliveryStalled: notices,
        onAppDeliveryResumed: resumed,
        anchor: () => anchor,
        groupID: () => 'group',
      }),
    )
    await lane.deliver()
    await lane.deliver()
    expect(notices.mock.calls.map(([event]) => event.protocol)).toEqual(['chat', 'other'])
    lane.reset()
    expect(resumed.mock.calls.map(([event]) => event.protocol)).toEqual(['chat', 'other'])
    lane.reset()
    expect(resumed).toHaveBeenCalledTimes(2)
    await lane.deliver()
    expect(notices).toHaveBeenCalledTimes(4)
    lane.reset()
    expect(resumed.mock.calls.map(([event]) => event.protocol)).toEqual([
      'chat',
      'other',
      'chat',
      'other',
    ])
    lane.dispose()
    expect(resumed).toHaveBeenCalledTimes(4)

    const withoutStalled = createAppLane(
      testAppLaneParams({
        groupKey: { groupID: 'group', incarnation: 1 },
        mux: {
          retainTopic() {},
          async fetchTopic({ topicID: requested, after }: { topicID: string; after?: string }) {
            const index = topics.indexOf(requested)
            return {
              messages:
                after == null && index >= 0
                  ? [{ sequenceID: '000000000001', payload: frames[index] }]
                  : [],
              head: '000000000001',
              oldest: '000000000001',
            }
          },
        } as never,
        appliedEpoch: () => 1,
        crypto: createFakeCrypto({
          epoch: 1,
          localDID: 'bob',
          pending: {
            async persistOpened() {},
            async list() {
              return []
            },
            async complete() {},
          },
        }),
        localDID: 'bob',
        protocols: { chat, other: chat },
        eventHandlers: new Map(),
        retentionSeconds: 60,
        onAppDeliveryResumed: resumed,
        anchor: () => anchor,
        groupID: () => 'group',
      }),
    )
    await withoutStalled.deliver()
    withoutStalled.reset()
    expect(resumed).toHaveBeenCalledTimes(4)
    withoutStalled.dispose()
  })

  test('a completed pending frame resumes even when cursor save rejects', async () => {
    const position = '000000000001'
    const sender = createFakeCrypto({ epoch: 2, localDID: 'alice' })
    const sealed = await sender.wrap({
      bytes: encodeEventFrame({ prc: 'chat/posted', data: {} }),
      aad: encodeAppAAD({ topicID, intent: 'log' }),
    })
    const rows = new Map<string, PendingAppFrame>()
    const reader = createFakeCrypto({
      epoch: 1,
      localDID: 'bob',
      pending: {
        async persistOpened(_state, record) {
          rows.set(record.frame.id, record)
        },
        async list() {
          return [...rows.values()]
        },
        async complete(id) {
          rows.delete(id)
        },
      },
    })
    const stalled = vi.fn()
    const resumed = vi.fn()
    const save = vi.fn(async () => {
      throw new Error('cursor unavailable')
    })
    const lane = createAppLane(
      testAppLaneParams({
        groupKey: { groupID: 'group', incarnation: 1 },
        mux: {
          retainTopic() {},
          async fetchTopic({ after }: { after?: string }) {
            return {
              messages: after == null ? [{ sequenceID: position, payload: sealed }] : [],
              head: position,
              oldest: position,
            }
          },
        } as never,
        appliedEpoch: () => reader.epoch(),
        crypto: reader,
        localDID: 'bob',
        protocols: { chat },
        eventHandlers: new Map(),
        retentionSeconds: 60,
        appCursorStore: {
          async load() {
            return null
          },
          save,
        },
        onAppDeliveryStalled: stalled,
        onAppDeliveryResumed: resumed,
        anchor: () => ({ epoch: 1, secret: fakeEpochSecret(1, APP_TOPIC_LABEL) }),
        groupID: () => 'group',
      }),
    )
    await lane.deliver()
    expect(stalled).toHaveBeenCalledTimes(1)
    reader.setEpoch(2)
    await lane.deliver()
    expect(save).not.toHaveBeenCalled()
    await vi.waitFor(() => expect(lane.pendingRecords()).toHaveLength(0))
    expect(resumed).toHaveBeenCalledExactlyOnceWith({
      settlement: 'resumed',
      groupID: 'group',
      protocol: 'chat',
      topicID,
      position,
      reason: 'future-epoch',
    })
    lane.dispose()
  })

  test('dropping a sealed frame resumes even when cursor save rejects', async () => {
    const position = '000000000001'
    const sealed = await createFakeCrypto({ epoch: 2, localDID: 'alice' }).wrap({
      bytes: fromUTF('future'),
      aad: encodeAppAAD({ topicID, intent: 'log' }),
    })
    const stalled = vi.fn()
    const resumed = vi.fn()
    const save = vi.fn(async () => {
      throw new Error('cursor unavailable')
    })
    const lane = createAppLane(
      testAppLaneParams({
        groupKey: { groupID: 'group', incarnation: 1 },
        mux: {
          retainTopic() {},
          async fetchTopic({ after }: { after?: string }) {
            return {
              messages: after == null ? [{ sequenceID: position, payload: sealed }] : [],
              head: position,
              oldest: position,
            }
          },
        } as never,
        appliedEpoch: () => 1,
        crypto: createFakeCrypto({
          epoch: 1,
          localDID: 'bob',
          pending: {
            async persistOpened() {},
            async list() {
              return []
            },
            async complete() {},
          },
        }),
        localDID: 'bob',
        protocols: { chat },
        eventHandlers: new Map(),
        retentionSeconds: 60,
        appCursorStore: {
          async load() {
            return null
          },
          save,
        },
        onAppDeliveryStalled: stalled,
        onAppDeliveryResumed: resumed,
        anchor: () => ({ epoch: 1, secret: fakeEpochSecret(1, APP_TOPIC_LABEL) }),
        groupID: () => 'group',
      }),
    )
    await lane.deliver()
    expect(stalled).toHaveBeenCalledTimes(1)
    await lane.dropFrame(topicID, position)
    expect(save).not.toHaveBeenCalled()
    expect(resumed).toHaveBeenCalledExactlyOnceWith({
      settlement: 'resumed',
      groupID: 'group',
      protocol: 'chat',
      topicID,
      position,
      reason: 'future-epoch',
    })
    lane.dispose()
  })

  test('a resume observer reset preserves the portable cursor for a dropped frame', async () => {
    const position = '000000000001'
    const sealed = await createFakeCrypto({ epoch: 2, localDID: 'alice' }).wrap({
      bytes: fromUTF('future'),
      aad: encodeAppAAD({ topicID, intent: 'log' }),
    })
    const cursor = createMemoryAppCursorStore()
    const stalled = vi.fn()
    let lane: ReturnType<typeof createAppLane>
    const resumed = vi.fn(() => lane.reset())
    const fetchTopic = vi.fn(async ({ after }: { after?: string }) => {
      return {
        messages: after == null ? [{ sequenceID: position, payload: sealed }] : [],
        head: position,
        oldest: position,
      }
    })
    lane = createAppLane(
      testAppLaneParams({
        groupKey: { groupID: 'group', incarnation: 1 },
        mux: {
          retainTopic() {},
          fetchTopic,
        } as never,
        appliedEpoch: () => 1,
        crypto: createFakeCrypto({
          epoch: 1,
          localDID: 'bob',
          pending: {
            async persistOpened() {},
            async list() {
              return []
            },
            async complete() {},
          },
        }),
        localDID: 'bob',
        protocols: { chat },
        eventHandlers: new Map(),
        retentionSeconds: 60,
        appCursorStore: cursor,
        onAppDeliveryStalled: stalled,
        onAppDeliveryResumed: resumed,
        anchor: () => ({ epoch: 1, secret: fakeEpochSecret(1, APP_TOPIC_LABEL) }),
        groupID: () => 'group',
      }),
    )
    await lane.deliver()
    expect(stalled).toHaveBeenCalledTimes(1)
    await lane.dropFrame(topicID, position)
    expect(resumed).toHaveBeenCalledTimes(1)
    expect(cursor.stored(topicID)).toBeNull()
    await lane.deliver()
    expect(fetchTopic.mock.calls.at(-1)?.[0]).not.toHaveProperty('after')
    expect(stalled).toHaveBeenCalledTimes(2)
    lane.dispose()
  })

  test('a resume observer reset preserves the portable cursor for a completed record', async () => {
    const position = '000000000001'
    const sealed = await createFakeCrypto({ epoch: 2, localDID: 'alice' }).wrap({
      bytes: fromUTF('saved'),
      aad: encodeAppAAD({ topicID, intent: 'log' }),
    })
    const reader = createFakeCrypto({
      epoch: 1,
      localDID: 'bob',
      pending: {
        async persistOpened() {},
        async list() {
          return []
        },
        async complete() {},
      },
    })
    const cursor = createMemoryAppCursorStore()
    const stalled = vi.fn()
    let lane: ReturnType<typeof createAppLane>
    const resumed = vi.fn(() => lane.reset())
    const fetchTopic = vi.fn(async ({ after }: { after?: string }) => {
      return {
        messages: after == null ? [{ sequenceID: position, payload: sealed }] : [],
        head: position,
        oldest: position,
      }
    })
    lane = createAppLane(
      testAppLaneParams({
        groupKey: { groupID: 'group', incarnation: 1 },
        mux: {
          retainTopic() {},
          fetchTopic,
        } as never,
        appliedEpoch: () => reader.epoch(),
        crypto: reader,
        localDID: 'bob',
        protocols: { chat },
        eventHandlers: new Map(),
        retentionSeconds: 60,
        appCursorStore: cursor,
        onAppDeliveryStalled: stalled,
        onAppDeliveryResumed: resumed,
        anchor: () => ({ epoch: 1, secret: fakeEpochSecret(1, APP_TOPIC_LABEL) }),
        groupID: () => 'group',
      }),
    )
    await lane.deliver()
    expect(stalled).toHaveBeenCalledTimes(1)
    reader.setEpoch(2)
    await lane.deliver()
    await vi.waitFor(() => expect(resumed).toHaveBeenCalledTimes(1))
    expect(cursor.stored(topicID)).toBeNull()
    await lane.deliver()
    expect(fetchTopic.mock.calls.at(-1)?.[0]).not.toHaveProperty('after')
    expect(stalled).toHaveBeenCalledTimes(1)
    lane.dispose()
  })

  test('a resume queued behind a cursor save is not delivered after disposal', async () => {
    const position = '000000000001'
    const sealed = await createFakeCrypto({ epoch: 2, localDID: 'alice' }).wrap({
      bytes: fromUTF('saved'),
      aad: encodeAppAAD({ topicID, intent: 'log' }),
    })
    const reader = createFakeCrypto({
      epoch: 1,
      localDID: 'bob',
      pending: {
        async persistOpened() {},
        async list() {
          return []
        },
        async complete() {},
      },
    })
    let releaseSave: () => void = () => {}
    let saving = false
    const save = vi.fn(async () => {
      if (saving) return
      saving = true
      await new Promise<void>((resolve) => {
        releaseSave = resolve
      })
    })
    const stalled = vi.fn()
    const resumed = vi.fn()
    const lane = createAppLane(
      testAppLaneParams({
        groupKey: { groupID: 'group', incarnation: 1 },
        mux: {
          retainTopic() {},
          async fetchTopic({ after }: { after?: string }) {
            return {
              messages: after == null ? [{ sequenceID: position, payload: sealed }] : [],
              head: position,
              oldest: position,
            }
          },
        } as never,
        appliedEpoch: () => reader.epoch(),
        crypto: reader,
        localDID: 'bob',
        protocols: { chat },
        eventHandlers: new Map(),
        retentionSeconds: 60,
        appCursorStore: {
          async load() {
            return null
          },
          save,
        },
        onAppDeliveryStalled: stalled,
        onAppDeliveryResumed: resumed,
        anchor: () => ({ epoch: 1, secret: fakeEpochSecret(1, APP_TOPIC_LABEL) }),
        groupID: () => 'group',
      }),
    )
    await lane.deliver()
    expect(stalled).toHaveBeenCalledTimes(1)
    reader.setEpoch(2)
    void lane.deliver()
    await vi.waitFor(() => expect(resumed).toHaveBeenCalledOnce())
    expect(saving).toBe(false)
    lane.dispose()
    releaseSave()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(resumed).toHaveBeenCalledOnce()
  })

  test('a direct lane contains throwing stall and resume observers across reset and drop', async () => {
    const position = '000000000001'
    const sealed = await createFakeCrypto({ epoch: 2, localDID: 'alice' }).wrap({
      bytes: fromUTF('future'),
      aad: encodeAppAAD({ topicID, intent: 'log' }),
    })
    const stalled = vi.fn(() => {
      throw new Error('stall observer failed')
    })
    let lane: ReturnType<typeof createAppLane>
    const resumed = vi.fn(() => {
      if (resumed.mock.calls.length === 1) lane.reset()
      throw new Error('resume observer failed')
    })
    lane = createAppLane(
      testAppLaneParams({
        groupKey: { groupID: 'group', incarnation: 1 },
        mux: {
          retainTopic() {},
          async fetchTopic({ after }: { after?: string }) {
            return {
              messages: after == null ? [{ sequenceID: position, payload: sealed }] : [],
              head: position,
              oldest: position,
            }
          },
        } as never,
        appliedEpoch: () => 1,
        crypto: createFakeCrypto({
          epoch: 1,
          localDID: 'bob',
          pending: {
            async persistOpened() {},
            async list() {
              return []
            },
            async complete() {},
          },
        }),
        localDID: 'bob',
        protocols: { chat },
        eventHandlers: new Map(),
        retentionSeconds: 60,
        appCursorStore: createMemoryAppCursorStore(),
        onAppDeliveryStalled: stalled,
        onAppDeliveryResumed: resumed,
        anchor: () => ({ epoch: 1, secret: fakeEpochSecret(1, APP_TOPIC_LABEL) }),
        groupID: () => 'group',
      }),
    )
    await lane.deliver()
    await lane.deliver()
    expect(stalled).toHaveBeenCalledTimes(1)
    expect(() => lane.reset()).not.toThrow()
    expect(resumed).toHaveBeenCalledTimes(1)
    await lane.deliver()
    expect(stalled).toHaveBeenCalledTimes(2)
    await expect(lane.dropFrame(topicID, position)).resolves.toBeUndefined()
    expect(resumed).toHaveBeenCalledTimes(2)
    lane.reset()
    expect(resumed).toHaveBeenCalledTimes(2)
    lane.dispose()
  })

  test('disposing with an uncleared stall emits no resume', async () => {
    const position = '000000000001'
    const sealed = await createFakeCrypto({ epoch: 2, localDID: 'alice' }).wrap({
      bytes: fromUTF('future'),
      aad: encodeAppAAD({ topicID, intent: 'log' }),
    })
    const stalled = vi.fn()
    const resumed = vi.fn()
    const lane = createAppLane(
      testAppLaneParams({
        groupKey: { groupID: 'group', incarnation: 1 },
        mux: {
          retainTopic() {},
          async fetchTopic({ after }: { after?: string }) {
            return {
              messages: after == null ? [{ sequenceID: position, payload: sealed }] : [],
              head: position,
              oldest: position,
            }
          },
        } as never,
        appliedEpoch: () => 1,
        crypto: createFakeCrypto({
          epoch: 1,
          localDID: 'bob',
          pending: {
            async persistOpened() {},
            async list() {
              return []
            },
            async complete() {},
          },
        }),
        localDID: 'bob',
        protocols: { chat },
        eventHandlers: new Map(),
        retentionSeconds: 60,
        onAppDeliveryStalled: stalled,
        onAppDeliveryResumed: resumed,
        anchor: () => ({ epoch: 1, secret: fakeEpochSecret(1, APP_TOPIC_LABEL) }),
        groupID: () => 'group',
      }),
    )
    await lane.deliver()
    expect(stalled).toHaveBeenCalledTimes(1)
    lane.dispose()
    lane.reset()
    expect(resumed).not.toHaveBeenCalled()
  })

  test('a far-future frame completes without a durable stall', async () => {
    const sender = createFakeCrypto({ epoch: 65535, localDID: 'mallory' })
    const sealed = await sender.wrap({
      bytes: fromUTF('future'),
      aad: encodeAppAAD({ topicID, intent: 'log' }),
    })
    const notices = vi.fn()
    const resumed = vi.fn()
    const cursor = createMemoryAppCursorStore()
    const lane = createAppLane(
      testAppLaneParams({
        groupKey: { groupID: 'group', incarnation: 1 },
        mux: {
          retainTopic() {},
          async fetchTopic({ after }: { after?: string }) {
            return {
              messages: after == null ? [{ sequenceID: '000000000001', payload: sealed }] : [],
              head: '000000000001',
              oldest: '000000000001',
            }
          },
        } as never,
        appliedEpoch: () => 1,
        crypto: createFakeCrypto({
          epoch: 1,
          localDID: 'bob',
          pending: {
            async persistOpened() {},
            async list() {
              return []
            },
            async complete() {},
          },
        }),
        localDID: 'bob',
        protocols: { chat },
        eventHandlers: new Map(),
        retentionSeconds: 60,
        appCursorStore: cursor,
        onAppDeliveryStalled: notices,
        onAppDeliveryResumed: resumed,
        anchor: () => ({ epoch: 1, secret: fakeEpochSecret(1, APP_TOPIC_LABEL) }),
        groupID: () => 'group',
      }),
    )
    lane.reset()
    expect(resumed).not.toHaveBeenCalled()
    await lane.deliver()
    await lane.deliver()
    expect(notices).not.toHaveBeenCalled()
    expect(resumed).not.toHaveBeenCalled()
    expect(cursor.stored(topicID)).toBeNull()
    lane.dispose()
  })

  test('a future-epoch stall resumes after its record completes', async () => {
    const sender = createFakeCrypto({ epoch: 2, localDID: 'alice' })
    const sealed = await sender.wrap({
      bytes: fromUTF(
        JSON.stringify({ v: 2, payload: { typ: 'event', prc: 'chat/posted', data: {} } }),
      ),
      aad: encodeAppAAD({ topicID, intent: 'log' }),
    })
    const rows = new Map<string, PendingAppFrame>()
    const reader = createFakeCrypto({
      epoch: 1,
      localDID: 'bob',
      pending: {
        async persistOpened(_state, record) {
          rows.set(record.frame.id, record)
        },
        async list() {
          return [...rows.values()]
        },
        async complete(id) {
          rows.delete(id)
        },
      },
    })
    const stalled = vi.fn()
    const resumed = vi.fn()
    const lane = createAppLane(
      testAppLaneParams({
        groupKey: { groupID: 'group', incarnation: 1 },
        mux: {
          retainTopic() {},
          async fetchTopic({ after }: { after?: string }) {
            return {
              messages: after == null ? [{ sequenceID: '000000000001', payload: sealed }] : [],
              head: '000000000001',
              oldest: '000000000001',
            }
          },
        } as never,
        appliedEpoch: () => reader.epoch(),
        crypto: reader,
        localDID: 'bob',
        protocols: { chat },
        eventHandlers: new Map(),
        retentionSeconds: 60,
        onAppDeliveryStalled: stalled,
        onAppDeliveryResumed: resumed,
        anchor: () => ({ epoch: 1, secret: fakeEpochSecret(1, APP_TOPIC_LABEL) }),
        groupID: () => 'group',
      }),
    )
    await lane.deliver()
    expect(stalled).toHaveBeenCalledTimes(1)
    expect(resumed).not.toHaveBeenCalled()
    reader.setEpoch(2)
    await lane.deliver()
    await vi.waitFor(() =>
      expect(resumed).toHaveBeenCalledExactlyOnceWith({
        settlement: 'resumed',
        groupID: 'group',
        protocol: 'chat',
        topicID,
        position: '000000000001',
        reason: 'future-epoch',
      }),
    )
    await lane.deliver()
    expect(resumed).toHaveBeenCalledTimes(1)
    lane.dispose()
  })

  test('an unknown-protocol stall resumes on drop, and disposal does not resume a stall', async () => {
    const frame: PendingAppFrame = completeTestRecord(
      {
        frame: {
          id: 'missing',
          topicID,
          protocol: 'missing',
          segment: 1,
          position: '000000000002',
        },
        payload: fromUTF('saved'),
        senderDID: 'alice',
      },
      { groupID: 'group', incarnation: 1 },
      'chat/posted',
      1,
    )
    const stalled = vi.fn()
    const resumed = vi.fn()
    const lane = createAppLane(
      testAppLaneParams({
        groupKey: { groupID: 'group', incarnation: 1 },
        mux: {
          retainTopic() {},
          async fetchTopic() {
            return { messages: [], head: null, oldest: null }
          },
        } as never,
        appliedEpoch: () => 1,
        crypto: createFakeCrypto({
          localDID: 'bob',
          pending: {
            async persistOpened() {},
            async list() {
              return [frame]
            },
            async complete() {},
          },
        }),
        localDID: 'bob',
        protocols: {},
        eventHandlers: new Map(),
        retentionSeconds: 60,
        onAppDeliveryStalled: stalled,
        onAppDeliveryResumed: resumed,
        anchor: () => ({ epoch: 1, secret: fakeEpochSecret(1, APP_TOPIC_LABEL) }),
        groupID: () => 'group',
      }),
    )
    await lane.restore([frame])
    expect(stalled).toHaveBeenCalledTimes(1)
    await lane.dropFrame(topicID, frame.frame.position)
    expect(resumed).toHaveBeenCalledExactlyOnceWith({
      settlement: 'resumed',
      groupID: 'group',
      protocol: 'missing',
      topicID,
      position: frame.frame.position,
      reason: 'unknown-protocol',
    })
    lane.dispose()
    expect(resumed).toHaveBeenCalledTimes(1)
  })

  test('an unknown-protocol stall resumes after registration and delivery', async () => {
    const record: PendingAppFrame = completeTestRecord(
      {
        frame: { id: 'saved', topicID, protocol: 'missing', segment: 1, position: '000000000003' },
        payload: fromUTF(
          JSON.stringify({ payload: { typ: 'event', prc: 'chat/posted', data: {} } }),
        ),
        senderDID: 'alice',
      },
      { groupID: 'group', incarnation: 1 },
      'chat/posted',
      1,
    )
    const rows = new Map([[record.frame.id, record]])
    const protocols: Record<string, typeof chat> = {}
    const handlers: Record<string, Record<string, unknown>> = {}
    const handler = vi.fn()
    const stalled = vi.fn()
    const resumed = vi.fn()
    const lane = createAppLane(
      testAppLaneParams({
        groupKey: { groupID: 'group', incarnation: 1 },
        mux: {
          retainTopic() {},
          async fetchTopic() {
            return { messages: [], head: null, oldest: null }
          },
        } as never,
        appliedEpoch: () => 1,
        crypto: createFakeCrypto({
          localDID: 'bob',
          pending: {
            async persistOpened() {},
            async list() {
              return [...rows.values()]
            },
            async complete(id) {
              rows.delete(id)
            },
          },
        }),
        localDID: 'bob',
        protocols,
        handlers,
        retentionSeconds: 60,
        onAppDeliveryStalled: stalled,
        onAppDeliveryResumed: resumed,
        anchor: () => ({ epoch: 1, secret: fakeEpochSecret(1, APP_TOPIC_LABEL) }),
        groupID: () => 'group',
      }),
    )
    await lane.restore([record])
    expect(stalled).toHaveBeenCalledTimes(1)
    protocols.missing = chat
    handlers.missing = { 'chat/posted': handler }
    await lane.deliver()
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1))
    await vi.waitFor(() =>
      expect(resumed).toHaveBeenCalledExactlyOnceWith({
        settlement: 'resumed',
        groupID: 'group',
        protocol: 'missing',
        topicID,
        position: record.frame.position,
        reason: 'unknown-protocol',
      }),
    )
    lane.dispose()
  })
  test('reports each blocking frame once, and dropping it resumes the journal-first walk', async () => {
    const hub = new DurableFakeHub()
    const store = pendingStore()
    const notices = vi.fn((_event: AppDeliveryStalled) => {
      throw new Error('observer failed')
    })
    const resumed = vi.fn((_event: AppDeliveryResumed) => {
      throw new Error('observer failed')
    })
    const alice = makeMLSPeer(hub, 'alice', secret, { members: ['alice', 'bob'], epoch: 1 })
    const bob = makeMLSPeer(hub, 'bob', secret, {
      members: ['alice', 'bob'],
      epoch: 1,
      crypto: createFakeCrypto({ epoch: 1, localDID: 'bob', pending: store.port }),
      onAppDeliveryStalled: notices,
      onAppDeliveryResumed: resumed,
    })
    await bob.peer.protocol('chat').to('alice')
    hub.detach('bob')
    const sender = createFakeCrypto({ epoch: 1, localDID: 'alice' })
    const first = await publish(hub, sender, 'first')
    await alice.peer.commit(buildLedgerCommit(alice, []))
    await bob.peer.retryAppDelivery(topicID)
    await vi.waitFor(() => expect(notices).toHaveBeenCalledTimes(1))
    await bob.peer.retryAppDelivery(topicID)
    await vi.waitFor(() => expect(notices).toHaveBeenCalledTimes(1))
    expect(notices).toHaveBeenCalledTimes(1)
    expect(notices).toHaveBeenCalledWith({
      groupID: expect.any(String),
      protocol: 'chat',
      topicID,
      position: first.sequenceID,
      error: expect.any(Error),
    })
    expect(bob.mls.epoch()).toBe(1)
    expect(bob.appCursorStore.stored(topicID)).toBeNull()

    const journalRead = vi.spyOn(bob.control, 'load')
    await bob.peer.dropAppFrame({ topicID, position: first.sequenceID })
    expect(journalRead).toHaveBeenCalled()
    expect(bob.mls.epoch()).toBe(2)
    expect(bob.appCursorStore.stored(topicID)).toBeNull()
    expect(store.rows.size).toBe(0)
    expect(resumed).toHaveBeenCalledExactlyOnceWith({
      settlement: 'resumed',
      groupID: expect.any(String),
      protocol: 'chat',
      topicID,
      position: first.sequenceID,
    })

    const second = await publish(hub, createFakeCrypto({ epoch: 2, localDID: 'alice' }), 'second')
    await bob.peer.retryAppDelivery(topicID)
    await vi.waitFor(() => expect(notices).toHaveBeenCalledTimes(2))
    expect(notices).toHaveBeenCalledTimes(2)
    expect(notices.mock.calls[1]?.[0]).toMatchObject({ position: second.sequenceID })
    await alice.peer.dispose()
    await bob.peer.dispose()
  })

  test('does not deliver a queued stall microtask after peer disposal', async () => {
    const hub = new DurableFakeHub()
    const stalled = vi.fn()
    const bob = makeMLSPeer(hub, 'bob', secret, {
      crypto: createFakeCrypto({ epoch: 1, localDID: 'bob', pending: pendingStore().port }),
      onAppDeliveryStalled: stalled,
    })
    await bob.peer.protocol('chat').to('alice')
    const queued: Array<VoidFunction> = []
    const realQueueMicrotask = globalThis.queueMicrotask
    const queueMicrotaskSpy = vi
      .spyOn(globalThis, 'queueMicrotask')
      .mockImplementation((callback) => queued.push(callback))
    const notify = vi.spyOn(hostNotice, 'notifyHost')
    try {
      await publish(hub, createFakeCrypto({ epoch: 2, localDID: 'alice' }), 'future')
      await vi.waitFor(() => expect(queued).toHaveLength(1))
      expect(stalled).not.toHaveBeenCalled()
      const disposing = bob.peer.dispose()
      notify.mockClear()
      queueMicrotaskSpy.mockRestore()
      for (const callback of queued) realQueueMicrotask(callback)
      await disposing
      await new Promise<void>((resolve) => realQueueMicrotask(resolve))
      expect(stalled).not.toHaveBeenCalled()
      expect(notify).not.toHaveBeenCalled()
    } finally {
      notify.mockRestore()
      queueMicrotaskSpy.mockRestore()
      await bob.peer.dispose()
    }
  })

  test('does not deliver a queued resume microtask after peer disposal', async () => {
    const hub = new DurableFakeHub()
    const store = pendingStore()
    const stalled = vi.fn()
    const resumed = vi.fn()
    let releaseHandler: (() => void) | undefined
    const held = new Promise<void>((resolve) => {
      releaseHandler = resolve
    })
    const handler = vi.fn(async () => held)
    const alice = makeMLSPeer(hub, 'alice', secret, { members: ['alice', 'bob'], epoch: 1 })
    const bob = makeMLSPeer(hub, 'bob', secret, {
      members: ['alice', 'bob'],
      crypto: createFakeCrypto({ epoch: 1, localDID: 'bob', pending: store.port }),
      handlers: { 'chat/posted': handler },
      onAppDeliveryStalled: stalled,
      onAppDeliveryResumed: resumed,
    })
    await bob.peer.protocol('chat').to('alice')
    hub.detach('bob')
    await publish(hub, createFakeCrypto({ epoch: 1, localDID: 'alice' }), 'resume')
    await alice.peer.commit(buildLedgerCommit(alice, []))
    await bob.peer.retryAppDelivery(topicID)
    await vi.waitFor(() => expect(stalled).toHaveBeenCalledTimes(1))
    expect(stalled).toHaveBeenCalledTimes(1)

    store.setFail(false)
    await bob.peer.retryAppDelivery(topicID)
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1))
    const queued: Array<VoidFunction> = []
    const realQueueMicrotask = globalThis.queueMicrotask
    const queueMicrotaskSpy = vi
      .spyOn(globalThis, 'queueMicrotask')
      .mockImplementation((callback) => queued.push(callback))
    try {
      releaseHandler?.()
      await vi.waitFor(() => expect(store.rows.size).toBe(0))
      await vi.waitFor(() => expect(queued).toHaveLength(1))
      expect(resumed).not.toHaveBeenCalled()
      const disposing = bob.peer.dispose()
      queueMicrotaskSpy.mockRestore()
      for (const callback of queued) realQueueMicrotask(callback)
      await disposing
      await new Promise<void>((resolve) => realQueueMicrotask(resolve))
      expect(resumed).not.toHaveBeenCalled()
    } finally {
      queueMicrotaskSpy.mockRestore()
      releaseHandler?.()
      await bob.peer.dispose()
      await alice.peer.dispose()
    }
  })

  test('refuses a pending frame and keeps its record and cursor', async () => {
    const hub = new DurableFakeHub()
    const store = pendingStore()
    store.setFail(false)
    let release: (() => void) | undefined
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const stalled = vi.fn()
    const handler = vi.fn(async () => held)
    const bob = makeMLSPeer(hub, 'bob', secret, {
      crypto: createFakeCrypto({ epoch: 1, localDID: 'bob', pending: store.port }),
      handlers: { 'chat/posted': handler },
      onAppDeliveryStalled: stalled,
    })
    await bob.peer.protocol('chat').to('alice')
    const sender = createFakeCrypto({ epoch: 1, localDID: 'alice' })
    const frame = await publish(hub, sender, 'held')
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1))
    await expect(
      bob.peer.dropAppFrame({ topicID: 'another topic', position: frame.sequenceID }),
    ).rejects.toThrow(/buffered/)
    await expect(bob.peer.dropAppFrame({ topicID, position: frame.sequenceID })).rejects.toThrow(
      /pending/,
    )
    store.setFail(true)
    const behind = await publish(hub, sender, 'behind')
    await bob.peer.retryAppDelivery(topicID)
    await vi.waitFor(() => expect(stalled).toHaveBeenCalledTimes(1))
    await expect(bob.peer.dropAppFrame({ topicID, position: behind.sequenceID })).rejects.toThrow(
      /earlier.*pending/,
    )
    expect(store.rows.size).toBe(1)
    expect(bob.appCursorStore.stored(topicID)).toBeNull()
    release?.()
    await vi.waitFor(() => expect(store.rows.size).toBe(0))
    await bob.peer.dispose()
  })
})
