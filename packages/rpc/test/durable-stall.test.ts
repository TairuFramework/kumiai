import { fromUTF } from '@sozai/codec'
import { describe, expect, test, vi } from 'vitest'

import { encodeAppAAD } from '../src/app-aad.js'
import type { AppDeliveryResumed, AppDeliveryStalled, AppLane } from '../src/app-lane.js'
import { createAppLane } from '../src/app-lane.js'
import type { PendingAppFrame } from '../src/crypto.js'
import { isAppFrameStorageError } from '../src/crypto.js'
import { adaptBusHandlers } from '../src/handlers.js'
import { APP_TOPIC_LABEL, protocolTopic } from '../src/topic.js'
import { createMemoryAppCursorStore } from './fixtures/app-cursor.js'
import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import { createFakeCrypto, type FakeCrypto, fakeEpochSecret } from './fixtures/fake-crypto.js'
import { buildLedgerCommit, chat, makeMLSPeer } from './fixtures/peer.js'

const topicID = protocolTopic({
  secret: fakeEpochSecret({ epoch: 1, label: APP_TOPIC_LABEL }),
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

type PublishParams = {
  hub: DurableFakeHub
  sender: FakeCrypto
  text: string
}

async function publish({ hub, sender, text }: PublishParams) {
  return hub.publish({
    topicID,
    senderDID: 'alice',
    payload: await sender.wrap({
      bytes: fromUTF(
        JSON.stringify({ payload: { typ: 'event', prc: 'chat/posted', data: { text } } }),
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
    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret: secret,
      options: { epoch: 1 },
    })
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret: secret,
      options: {
        crypto: createFakeCrypto({ epoch: 1, localDID: 'bob', pending: store.port }),
        handlers: { 'chat/posted': handler },
        onAppDeliveryStalled: stalled,
        onAppDeliveryResumed: resumed,
      },
    })
    await bob.peer.protocol('chat').to('alice')
    hub.detach('bob')
    const frame = await publish({
      hub,
      sender: createFakeCrypto({ epoch: 1, localDID: 'alice' }),
      text: 'retry',
    })
    await alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [] }) })
    await expect(
      bob.peer.commit({ build: buildLedgerCommit({ member: bob, tokens: [] }) }),
    ).rejects.toSatisfy(isAppFrameStorageError)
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
    const anchor = { epoch: 1, secret: fakeEpochSecret({ epoch: 1, label: APP_TOPIC_LABEL }) }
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
    const lane = createAppLane({
      logSource: 'loopback:test',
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
    })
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

    const withoutStalled = createAppLane({
      logSource: 'loopback:test',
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
    })
    await withoutStalled.deliver()
    withoutStalled.reset()
    expect(resumed).toHaveBeenCalledTimes(4)
    withoutStalled.dispose()
  })

  test('a completed pending frame resumes even when cursor save rejects', async () => {
    const position = '000000000001'
    const sender = createFakeCrypto({ epoch: 2, localDID: 'alice' })
    const sealed = await sender.wrap({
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
    const stalled = vi.fn()
    const resumed = vi.fn()
    const save = vi.fn(async () => {
      throw new Error('cursor unavailable')
    })
    const lane = createAppLane({
      logSource: 'loopback:test',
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
      anchor: () => ({ epoch: 1, secret: fakeEpochSecret({ epoch: 1, label: APP_TOPIC_LABEL }) }),
      groupID: () => 'group',
    })
    await lane.deliver()
    expect(stalled).toHaveBeenCalledTimes(1)
    reader.setEpoch(2)
    await lane.deliver()
    await vi.waitFor(() =>
      expect(save).toHaveBeenCalledWith({ source: 'loopback:test', topicID, position }),
    )
    await vi.waitFor(() => expect(lane.pendingRecords()).toHaveLength(0))
    expect(resumed).toHaveBeenCalledExactlyOnceWith({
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
    const sealed = await createFakeCrypto({ epoch: 65535, localDID: 'alice' }).wrap({
      bytes: fromUTF('future'),
      aad: encodeAppAAD({ topicID, intent: 'log' }),
    })
    const stalled = vi.fn()
    const resumed = vi.fn()
    const save = vi.fn(async () => {
      throw new Error('cursor unavailable')
    })
    const lane = createAppLane({
      logSource: 'loopback:test',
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
      anchor: () => ({ epoch: 1, secret: fakeEpochSecret({ epoch: 1, label: APP_TOPIC_LABEL }) }),
      groupID: () => 'group',
    })
    await lane.deliver()
    expect(stalled).toHaveBeenCalledTimes(1)
    await expect(lane.dropFrame(topicID, position)).rejects.toThrow('cursor unavailable')
    expect(save).toHaveBeenCalledWith({ source: 'loopback:test', topicID, position })
    expect(resumed).toHaveBeenCalledExactlyOnceWith({
      groupID: 'group',
      protocol: 'chat',
      topicID,
      position,
      reason: 'future-epoch',
    })
    lane.dispose()
  })

  test('a resume observer reset cannot skip the cursor save for a dropped frame', async () => {
    const position = '000000000001'
    const sealed = await createFakeCrypto({ epoch: 65535, localDID: 'alice' }).wrap({
      bytes: fromUTF('future'),
      aad: encodeAppAAD({ topicID, intent: 'log' }),
    })
    const cursor = createMemoryAppCursorStore()
    const stalled = vi.fn()
    let lane: AppLane
    const resumed = vi.fn(() => lane.reset())
    const fetchTopic = vi.fn(async ({ after }: { after?: string }) => {
      return {
        messages: after == null ? [{ sequenceID: position, payload: sealed }] : [],
        head: position,
        oldest: position,
      }
    })
    lane = createAppLane({
      logSource: 'loopback:test',
      mux: {
        retainTopic() {},
        fetchTopic,
      } as never,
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
      anchor: () => ({ epoch: 1, secret: fakeEpochSecret({ epoch: 1, label: APP_TOPIC_LABEL }) }),
      groupID: () => 'group',
    })
    await lane.deliver()
    expect(stalled).toHaveBeenCalledTimes(1)
    await lane.dropFrame(topicID, position)
    expect(resumed).toHaveBeenCalledTimes(1)
    expect(cursor.stored(topicID)).toBe(position)
    await lane.deliver()
    expect(fetchTopic).toHaveBeenLastCalledWith(expect.objectContaining({ after: position }))
    expect(stalled).toHaveBeenCalledTimes(1)
    lane.dispose()
  })

  test('a resume observer reset cannot skip the cursor save for a completed record', async () => {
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
    let lane: AppLane
    const resumed = vi.fn(() => lane.reset())
    const fetchTopic = vi.fn(async ({ after }: { after?: string }) => {
      return {
        messages: after == null ? [{ sequenceID: position, payload: sealed }] : [],
        head: position,
        oldest: position,
      }
    })
    lane = createAppLane({
      logSource: 'loopback:test',
      mux: {
        retainTopic() {},
        fetchTopic,
      } as never,
      crypto: reader,
      localDID: 'bob',
      protocols: { chat },
      eventHandlers: new Map(),
      retentionSeconds: 60,
      appCursorStore: cursor,
      onAppDeliveryStalled: stalled,
      onAppDeliveryResumed: resumed,
      anchor: () => ({ epoch: 1, secret: fakeEpochSecret({ epoch: 1, label: APP_TOPIC_LABEL }) }),
      groupID: () => 'group',
    })
    await lane.deliver()
    expect(stalled).toHaveBeenCalledTimes(1)
    reader.setEpoch(2)
    await lane.deliver()
    await vi.waitFor(() => expect(resumed).toHaveBeenCalledTimes(1))
    expect(cursor.stored(topicID)).toBe(position)
    await lane.deliver()
    expect(fetchTopic).toHaveBeenLastCalledWith(expect.objectContaining({ after: position }))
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
    const lane = createAppLane({
      logSource: 'loopback:test',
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
      anchor: () => ({ epoch: 1, secret: fakeEpochSecret({ epoch: 1, label: APP_TOPIC_LABEL }) }),
      groupID: () => 'group',
    })
    await lane.deliver()
    expect(stalled).toHaveBeenCalledTimes(1)
    reader.setEpoch(2)
    void lane.deliver()
    await vi.waitFor(() => expect(saving).toBe(true))
    lane.dispose()
    releaseSave()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(resumed).not.toHaveBeenCalled()
  })

  test('a direct lane contains throwing stall and resume observers across reset and drop', async () => {
    const position = '000000000001'
    const sealed = await createFakeCrypto({ epoch: 65535, localDID: 'alice' }).wrap({
      bytes: fromUTF('future'),
      aad: encodeAppAAD({ topicID, intent: 'log' }),
    })
    const stalled = vi.fn(() => {
      throw new Error('stall observer failed')
    })
    let lane: AppLane
    const resumed = vi.fn(() => {
      if (resumed.mock.calls.length === 1) lane.reset()
      throw new Error('resume observer failed')
    })
    lane = createAppLane({
      logSource: 'loopback:test',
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
      anchor: () => ({ epoch: 1, secret: fakeEpochSecret({ epoch: 1, label: APP_TOPIC_LABEL }) }),
      groupID: () => 'group',
    })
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
    const sealed = await createFakeCrypto({ epoch: 65535, localDID: 'alice' }).wrap({
      bytes: fromUTF('future'),
      aad: encodeAppAAD({ topicID, intent: 'log' }),
    })
    const stalled = vi.fn()
    const resumed = vi.fn()
    const lane = createAppLane({
      logSource: 'loopback:test',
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
      anchor: () => ({ epoch: 1, secret: fakeEpochSecret({ epoch: 1, label: APP_TOPIC_LABEL }) }),
      groupID: () => 'group',
    })
    await lane.deliver()
    expect(stalled).toHaveBeenCalledTimes(1)
    lane.dispose()
    lane.reset()
    expect(resumed).not.toHaveBeenCalled()
  })

  test('a far-future frame reports a stall until dropped', async () => {
    const sender = createFakeCrypto({ epoch: 65535, localDID: 'mallory' })
    const sealed = await sender.wrap({
      bytes: fromUTF('future'),
      aad: encodeAppAAD({ topicID, intent: 'log' }),
    })
    const notices = vi.fn()
    const resumed = vi.fn()
    const cursor = createMemoryAppCursorStore()
    const lane = createAppLane({
      logSource: 'loopback:test',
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
      anchor: () => ({ epoch: 1, secret: fakeEpochSecret({ epoch: 1, label: APP_TOPIC_LABEL }) }),
      groupID: () => 'group',
    })
    lane.reset()
    expect(resumed).not.toHaveBeenCalled()
    await lane.deliver()
    await lane.deliver()
    expect(notices).toHaveBeenCalledTimes(1)
    expect(notices).toHaveBeenCalledWith(
      expect.objectContaining({ reason: 'future-epoch', position: '000000000001' }),
    )
    await lane.dropFrame(topicID, '000000000001')
    expect(cursor.stored(topicID)).toBe('000000000001')
    expect(resumed).toHaveBeenCalledExactlyOnceWith({
      groupID: 'group',
      protocol: 'chat',
      topicID,
      position: '000000000001',
      reason: 'future-epoch',
    })
    await lane.deliver()
    expect(resumed).toHaveBeenCalledTimes(1)
    lane.dispose()
  })

  test('a future-epoch stall resumes after its record completes', async () => {
    const sender = createFakeCrypto({ epoch: 2, localDID: 'alice' })
    const sealed = await sender.wrap({
      bytes: fromUTF(JSON.stringify({ payload: { typ: 'event', prc: 'chat/posted', data: {} } })),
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
    const stalled = vi.fn()
    const resumed = vi.fn()
    const lane = createAppLane({
      logSource: 'loopback:test',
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
      crypto: reader,
      localDID: 'bob',
      protocols: { chat },
      eventHandlers: new Map(),
      retentionSeconds: 60,
      onAppDeliveryStalled: stalled,
      onAppDeliveryResumed: resumed,
      anchor: () => ({ epoch: 1, secret: fakeEpochSecret({ epoch: 1, label: APP_TOPIC_LABEL }) }),
      groupID: () => 'group',
    })
    await lane.deliver()
    expect(stalled).toHaveBeenCalledTimes(1)
    expect(resumed).not.toHaveBeenCalled()
    reader.setEpoch(2)
    await lane.deliver()
    await vi.waitFor(() =>
      expect(resumed).toHaveBeenCalledExactlyOnceWith({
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
    const frame: PendingAppFrame = {
      frame: { id: 'missing', topicID, protocol: 'missing', segment: 1, position: '000000000002' },
      payload: fromUTF('saved'),
      senderDID: 'alice',
    }
    const stalled = vi.fn()
    const resumed = vi.fn()
    const lane = createAppLane({
      logSource: 'loopback:test',
      mux: {
        retainTopic() {},
        async fetchTopic() {
          return { messages: [], head: null, oldest: null }
        },
      } as never,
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
      anchor: () => ({ epoch: 1, secret: fakeEpochSecret({ epoch: 1, label: APP_TOPIC_LABEL }) }),
      groupID: () => 'group',
    })
    await lane.restore([frame])
    expect(stalled).toHaveBeenCalledTimes(1)
    await lane.dropFrame(topicID, frame.frame.position)
    expect(resumed).toHaveBeenCalledExactlyOnceWith({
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
    const record: PendingAppFrame = {
      frame: { id: 'saved', topicID, protocol: 'missing', segment: 1, position: '000000000003' },
      payload: fromUTF(JSON.stringify({ payload: { typ: 'event', prc: 'chat/posted', data: {} } })),
      senderDID: 'alice',
    }
    const protocols: Record<string, typeof chat> = {}
    const events = new Map()
    const handler = vi.fn()
    const stalled = vi.fn()
    const resumed = vi.fn()
    const lane = createAppLane({
      logSource: 'loopback:test',
      mux: {
        retainTopic() {},
        async fetchTopic() {
          return { messages: [], head: null, oldest: null }
        },
      } as never,
      crypto: createFakeCrypto({
        localDID: 'bob',
        pending: {
          async persistOpened() {},
          async list() {
            return [record]
          },
          async complete() {},
        },
      }),
      localDID: 'bob',
      protocols,
      eventHandlers: events,
      retentionSeconds: 60,
      onAppDeliveryStalled: stalled,
      onAppDeliveryResumed: resumed,
      anchor: () => ({ epoch: 1, secret: fakeEpochSecret({ epoch: 1, label: APP_TOPIC_LABEL }) }),
      groupID: () => 'group',
    })
    await lane.restore([record])
    expect(stalled).toHaveBeenCalledTimes(1)
    protocols.missing = chat
    events.set(
      'missing',
      adaptBusHandlers({ protocol: chat, handlers: { 'chat/posted': handler } }).events,
    )
    await lane.deliver()
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1))
    await vi.waitFor(() =>
      expect(resumed).toHaveBeenCalledExactlyOnceWith({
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
    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret: secret,
      options: { epoch: 1 },
    })
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret: secret,
      options: {
        epoch: 1,
        crypto: createFakeCrypto({ epoch: 1, localDID: 'bob', pending: store.port }),
        onAppDeliveryStalled: notices,
        onAppDeliveryResumed: resumed,
      },
    })
    await bob.peer.protocol('chat').to('alice')
    hub.detach('bob')
    const sender = createFakeCrypto({ epoch: 1, localDID: 'alice' })
    const first = await publish({ hub, sender, text: 'first' })
    await alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [] }) })
    await expect(
      bob.peer.commit({ build: buildLedgerCommit({ member: bob, tokens: [] }) }),
    ).rejects.toSatisfy(isAppFrameStorageError)
    await expect(
      bob.peer.commit({ build: buildLedgerCommit({ member: bob, tokens: [] }) }),
    ).rejects.toSatisfy(isAppFrameStorageError)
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

    const journalRead = vi.spyOn(bob.journal, 'get')
    await bob.peer.dropAppFrame({ topicID, position: first.sequenceID })
    expect(journalRead).toHaveBeenCalled()
    expect(bob.mls.epoch()).toBe(2)
    expect(bob.appCursorStore.stored(topicID)).toBe(first.sequenceID)
    expect(store.rows.size).toBe(0)
    expect(resumed).toHaveBeenCalledExactlyOnceWith({
      groupID: expect.any(String),
      protocol: 'chat',
      topicID,
      position: first.sequenceID,
    })

    const second = await publish({
      hub,
      sender: createFakeCrypto({ epoch: 2, localDID: 'alice' }),
      text: 'second',
    })
    await expect(
      bob.peer.commit({ build: buildLedgerCommit({ member: bob, tokens: [] }) }),
    ).rejects.toSatisfy(isAppFrameStorageError)
    expect(notices).toHaveBeenCalledTimes(2)
    expect(notices.mock.calls[1]?.[0]).toMatchObject({ position: second.sequenceID })
    await alice.peer.dispose()
    await bob.peer.dispose()
  })

  test('does not deliver an outbox stall notice after peer disposal', async () => {
    const hub = new DurableFakeHub()
    const stalled = vi.fn()
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret: secret,
      options: {
        crypto: createFakeCrypto({ epoch: 1, localDID: 'bob', pending: pendingStore().port }),
        onAppDeliveryStalled: stalled,
      },
    })
    await bob.peer.protocol('chat').to('alice')
    hub.detach('bob')
    await publish({
      hub,
      sender: createFakeCrypto({ epoch: 65535, localDID: 'alice' }),
      text: 'future',
    })

    let enterBuild: (() => void) | undefined
    const building = new Promise<void>((resolve) => {
      enterBuild = resolve
    })
    let releaseBuild: (() => void) | undefined
    const held = new Promise<void>((resolve) => {
      releaseBuild = resolve
    })
    const stopped = new Error('stop before publishing')
    const commit = bob.peer.commit({
      build: async () => {
        enterBuild?.()
        await held
        throw stopped
      },
    })
    const rejected = expect(commit).rejects.toBe(stopped)
    await building
    expect(stalled).not.toHaveBeenCalled()
    const disposing = bob.peer.dispose()
    releaseBuild?.()
    await rejected
    await disposing
    expect(stalled).not.toHaveBeenCalled()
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
    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret: secret,
      options: { epoch: 1 },
    })
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret: secret,
      options: {
        crypto: createFakeCrypto({ epoch: 1, localDID: 'bob', pending: store.port }),
        handlers: { 'chat/posted': handler },
        onAppDeliveryStalled: stalled,
        onAppDeliveryResumed: resumed,
      },
    })
    await bob.peer.protocol('chat').to('alice')
    hub.detach('bob')
    await publish({
      hub,
      sender: createFakeCrypto({ epoch: 1, localDID: 'alice' }),
      text: 'resume',
    })
    await alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [] }) })
    await expect(
      bob.peer.commit({ build: buildLedgerCommit({ member: bob, tokens: [] }) }),
    ).rejects.toSatisfy(isAppFrameStorageError)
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
    const handler = vi.fn(async () => held)
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret: secret,
      options: {
        crypto: createFakeCrypto({ epoch: 1, localDID: 'bob', pending: store.port }),
        handlers: { 'chat/posted': handler },
      },
    })
    await bob.peer.protocol('chat').to('alice')
    const sender = createFakeCrypto({ epoch: 1, localDID: 'alice' })
    const frame = await publish({ hub, sender, text: 'held' })
    await vi.waitFor(() => expect(handler).toHaveBeenCalledTimes(1))
    await expect(
      bob.peer.dropAppFrame({ topicID: 'another topic', position: frame.sequenceID }),
    ).rejects.toThrow(/buffered/)
    await expect(bob.peer.dropAppFrame({ topicID, position: frame.sequenceID })).rejects.toThrow(
      /pending/,
    )
    store.setFail(true)
    const behind = await publish({ hub, sender, text: 'behind' })
    await expect(
      bob.peer.commit({ build: buildLedgerCommit({ member: bob, tokens: [] }) }),
    ).rejects.toSatisfy(isAppFrameStorageError)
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
