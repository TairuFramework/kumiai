import { encodeEventFrame } from '@kumiai/broadcast'
import { createMemorySourceWire } from '@kumiai/rpc-conformance'
import { defer } from '@sozai/async'
import { describe, expect, onTestFinished, test, vi } from 'vitest'

import type { Anchor } from '../src/anchor.js'
import { encodeAppAAD } from '../src/app-aad.js'
import * as appLaneModule from '../src/app-lane.js'
import { createAppLane, frameID } from '../src/app-lane.js'
import type { PendingAppFrame } from '../src/crypto.js'
import * as hostBoundaryModule from '../src/host-boundary.js'
import { createHubMux } from '../src/hub-mux.js'
import * as localAdapterModule from '../src/local-delivery-adapter.js'
import { bindOpenedDelivery, type OpenedDeliveryBinding } from '../src/opened-delivery.js'
import { DeliveryAttemptStopped } from '../src/record-delivery-executor.js'
import { APP_TOPIC_LABEL, protocolTopic } from '../src/topic.js'
import { createMemoryAppCursorStore } from './fixtures/app-cursor.js'
import { testAppLaneParams } from './fixtures/app-lane.js'
import { createDeliveryBinding } from './fixtures/delivery-binding.js'
import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import { completeTestRecord, createFakeCrypto, fakeEpochSecret } from './fixtures/fake-crypto.js'
import { chat, makeMLSPeer } from './fixtures/peer.js'

const anchor = { epoch: 1, secret: fakeEpochSecret(1, APP_TOPIC_LABEL) }
const topicID = protocolTopic({ secret: anchor.secret, epoch: anchor.epoch, protocol: 'chat' })
const aad = encodeAppAAD({ topicID, intent: 'log' })

function pendingStore() {
  const rows = new Map<string, PendingAppFrame>()
  return {
    rows,
    async persistOpened(_state: Uint8Array, record: PendingAppFrame) {
      rows.set(record.frame.id, record)
    },
    async list() {
      return [...rows.values()]
    },
    async complete(id: string) {
      rows.delete(id)
    },
  }
}

describe('durable app lane hygiene', () => {
  test('idle reports a failed handler while another admitted completion can still settle', async () => {
    const hub = new DurableFakeHub()
    const mux = createHubMux({
      sourceWire: createMemorySourceWire(),
      hub,
      localDID: 'bob',
      onReceiveEnded() {},
    })
    const pending = pendingStore()
    const cursor = createMemoryAppCursorStore()
    const first = defer<void>()
    const entered = defer<void>()
    const refused = defer<void>()
    const saving = defer<void>()
    const saved = defer<void>()
    const otherTopic = protocolTopic({
      secret: anchor.secret,
      epoch: anchor.epoch,
      protocol: 'other',
    })
    const complete = pending.complete
    pending.complete = async (id) => {
      if (pending.rows.get(id)?.frame.topicID === otherTopic) {
        saving.resolve()
        await saved.promise
      }
      await complete(id)
    }
    const lane = createAppLane(
      testAppLaneParams({
        groupKey: { groupID: 'group', incarnation: 1 },
        mux,
        crypto: createFakeCrypto({ epoch: 1, localDID: 'bob', pending }),
        appliedEpoch: () => 1,
        localDID: 'bob',
        protocols: { chat, other: chat },
        eventHandlers: new Map(),
        deliver: async (record) => {
          if (record.frame.protocol === 'chat') {
            entered.resolve()
            await first.promise
            throw new Error('Retain the failed live record')
          }
          refused.resolve()
          return
        },
        retentionSeconds: 60,
        appCursorStore: cursor,
        anchor: () => anchor,
        groupID: () => 'group',
      }),
    )
    onTestFinished(async () => {
      first.resolve()
      saved.resolve()
      lane.dispose()
      await lane.idle()
      mux.dispose()
    })
    const sender = createFakeCrypto({ epoch: 1, localDID: 'alice' })
    for (const topic of [topicID, otherTopic]) {
      const payload = await sender.wrap({
        bytes: encodeEventFrame({ prc: 'chat/posted', data: { text: 'retained' } }),
        aad: encodeAppAAD({ topicID: topic, intent: 'log' }),
      })
      await hub.publish({ topicID: topic, senderDID: 'alice', payload, retain: 'log' })
    }
    await lane.deliver()
    await Promise.all([entered.promise, refused.promise])
    await new Promise((resolve) => setTimeout(resolve, 0))
    lane.dispose()
    let idle = false
    const drain = lane.idle().then(
      () => {
        idle = true
        return null
      },
      (error: unknown) => error,
    )
    const record = lane.pendingRecords().find((record) => record.frame.protocol === 'other')
    if (record === undefined) throw new Error('Missing retained record')
    await saving.promise
    first.resolve()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(idle).toBe(false)
    expect(await drain).toMatchObject({ message: 'Retain the failed live record' })
    saved.resolve()
    await vi.waitFor(() =>
      expect([...pending.rows.values()].map((record) => record.frame.protocol)).toEqual(['chat']),
    )
    expect(cursor.stored(otherTopic)).toBeNull()
    expect([...pending.rows.values()].map((record) => record.frame.protocol)).toEqual(['chat'])
    lane.releaseOpened()
    const retained = lane.pendingRecords()[0]
    if (retained === undefined) throw new Error('Missing failed live record')
    await pending.complete(retained.frame.id)
    await lane.acknowledgeOpened(retained.frame.id)
    expect(lane.pendingRecords()).toEqual([])
    expect(cursor.stored(topicID)).toBeNull()
  })

  test('drained awaits app lane idle after the host boundary drains', async () => {
    const gate = defer<void>()
    const create = appLaneModule.createAppLane
    const factory = vi.spyOn(appLaneModule, 'createAppLane').mockImplementation((params) => {
      const lane = create(params)
      const idle = lane.idle
      lane.idle = async () => {
        await gate.promise
        await idle()
      }
      return lane
    })
    const bob = makeMLSPeer(new DurableFakeHub(), 'bob', new Uint8Array(32).fill(0xb6))
    onTestFinished(async () => {
      gate.resolve()
      factory.mockRestore()
      await bob.peer.dispose()
      await bob.peer.drained()
    })
    await bob.peer.protocol('chat').to('alice')
    await bob.peer.dispose()
    let drained = false
    const drain = bob.peer.drained().then(() => {
      drained = true
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(drained).toBe(false)
    gate.resolve()
    await drain
    expect(drained).toBe(true)
  })

  test('portable completion survives an unavailable root cursor during disposal', async () => {
    const hub = new DurableFakeHub()
    const mux = createHubMux({
      sourceWire: createMemorySourceWire(),
      hub,
      localDID: 'bob',
      onReceiveEnded() {},
    })
    const cursor = createMemoryAppCursorStore()
    const save = vi.spyOn(cursor, 'save').mockRejectedValue(new Error('root cursor unavailable'))
    const pending = pendingStore()
    const entered = defer<void>()
    const gate = defer<void>()
    const complete = pending.complete
    pending.complete = async (id) => {
      entered.resolve()
      await gate.promise
      await complete(id)
    }
    const lane = createAppLane(
      testAppLaneParams({
        groupKey: { groupID: 'group', incarnation: 1 },
        mux,
        crypto: createFakeCrypto({ epoch: 1, localDID: 'bob', pending }),
        appliedEpoch: () => 1,
        localDID: 'bob',
        protocols: { chat },
        eventHandlers: new Map(),
        retentionSeconds: 60,
        appCursorStore: cursor,
        anchor: () => anchor,
        groupID: () => 'group',
      }),
    )
    onTestFinished(() => {
      gate.resolve()
      lane.dispose()
      mux.dispose()
    })
    const payload = await createFakeCrypto({ epoch: 1, localDID: 'alice' }).wrap({
      bytes: encodeEventFrame({ prc: 'chat/posted' }),
      aad,
    })
    await hub.publish({ topicID, senderDID: 'alice', payload, retain: 'log' })
    await lane.deliver()
    await entered.promise
    lane.dispose()
    let idle = false
    const drain = lane.idle().then(() => {
      idle = true
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(idle).toBe(false)
    gate.resolve()
    await drain
    expect(pending.rows.size).toBe(0)
    expect(save).not.toHaveBeenCalled()
    expect(cursor.stored(topicID)).toBeNull()
  })

  test('drained awaits an in-flight portable completion', async () => {
    const hub = new DurableFakeHub()
    const pending = pendingStore()
    const cursor = createMemoryAppCursorStore()
    const entered = defer<void>()
    const gate = defer<void>()
    const complete = pending.complete
    pending.complete = async (id) => {
      entered.resolve()
      await gate.promise
      await complete(id)
    }
    const bob = makeMLSPeer(hub, 'bob', new Uint8Array(32).fill(0xb6), {
      crypto: createFakeCrypto({ epoch: 1, localDID: 'bob', pending }),
      appCursorStore: cursor,
    })
    onTestFinished(async () => {
      gate.resolve()
      await bob.peer.dispose()
      await bob.peer.drained()
    })
    await bob.peer.protocol('chat').to('alice')
    const payload = await createFakeCrypto({ epoch: 1, localDID: 'alice' }).wrap({
      bytes: encodeEventFrame({ prc: 'chat/posted' }),
      aad,
    })
    await hub.publish({ topicID, senderDID: 'alice', payload, retain: 'log' })
    bob.peer.retryAppDelivery(topicID)
    await entered.promise
    await bob.peer.dispose()
    let drained = false
    const drain = bob.peer.drained().then(() => {
      drained = true
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(drained).toBe(false)
    gate.resolve()
    await drain
    expect(pending.rows.size).toBe(0)
    expect(cursor.stored(topicID)).toBeNull()
  })

  test('a finished record does not resume another frame stalled at its position', async () => {
    const hub = new DurableFakeHub()
    const mux = createHubMux({
      sourceWire: createMemorySourceWire(),
      hub,
      localDID: 'bob',
      onReceiveEnded() {},
    })
    const pending = pendingStore()
    const stalled = vi.fn()
    const resumed = vi.fn()
    const handler = vi.fn()
    const lane = createAppLane(
      testAppLaneParams({
        groupKey: { groupID: 'group', incarnation: 1 },
        mux,
        crypto: createFakeCrypto({ epoch: 1, localDID: 'bob', pending }),
        appliedEpoch: () => 1,
        localDID: 'bob',
        protocols: { chat },
        handlers: { chat: { 'chat/posted': handler } },
        retentionSeconds: 60,
        onAppDeliveryStalled: stalled,
        onAppDeliveryResumed: resumed,
        anchor: () => anchor,
        groupID: () => 'group',
      }),
    )
    onTestFinished(() => {
      lane.dispose()
      mux.dispose()
    })
    const payload = await createFakeCrypto({ epoch: 2, localDID: 'alice' }).wrap({
      bytes: encodeEventFrame({ prc: 'chat/posted', data: { text: 'X' } }),
      aad,
    })
    const frame = await hub.publish({ topicID, senderDID: 'alice', payload, retain: 'log' })
    await lane.deliver()
    expect(stalled).toHaveBeenCalledTimes(1)

    const yPayload = encodeEventFrame({ prc: 'chat/posted', data: { text: 'Y' } })
    const ySealed = await createFakeCrypto({ epoch: 1, localDID: 'alice' }).wrap({
      bytes: yPayload,
      aad,
    })
    const record: PendingAppFrame = completeTestRecord(
      {
        frame: {
          id: frameID(topicID, ySealed),
          topicID,
          position: frame.sequenceID,
          protocol: 'chat',
          segment: 1,
        },
        senderDID: 'alice',
        payload: yPayload,
      },
      { groupID: 'group', incarnation: 1 },
      'chat/posted',
      1,
    )
    pending.rows.set(record.frame.id, record)
    await lane.restore([record])
    await lane.deliver()
    await vi.waitFor(() => expect(lane.pendingRecords()).toHaveLength(0))
    expect(handler).toHaveBeenCalledTimes(1)
    expect(pending.rows.size).toBe(0)
    expect(resumed).not.toHaveBeenCalled()

    await lane.dropFrame(topicID, frame.sequenceID)
    expect(resumed).toHaveBeenCalledExactlyOnceWith({
      settlement: 'resumed',
      groupID: 'group',
      protocol: 'chat',
      topicID,
      position: frame.sequenceID,
      reason: 'future-epoch',
    })
  })

  test('expiry settles a sealed frame while a different pending record at its position survives', async () => {
    const hub = new DurableFakeHub()
    const mux = createHubMux({
      sourceWire: createMemorySourceWire(),
      hub,
      localDID: 'bob',
      onReceiveEnded() {},
    })
    const pending = pendingStore()
    const stalled = vi.fn()
    const resumed = vi.fn()
    const entered = defer<void>()
    const gate = defer<void>()
    const handler = vi.fn(async () => {
      entered.resolve()
      await gate.promise
    })
    const protocols: Record<string, typeof chat> = {}
    let currentAnchor: Anchor = anchor
    let appliedEpoch = 1
    const reader = createFakeCrypto({ epoch: 1, localDID: 'bob', pending })
    const lane = createAppLane(
      testAppLaneParams({
        groupKey: { groupID: 'group', incarnation: 1 },
        mux,
        crypto: reader,
        appliedEpoch: () => appliedEpoch,
        localDID: 'bob',
        protocols,
        handlers: { chat: { 'chat/posted': handler } },
        retentionSeconds: 60,
        onAppDeliveryStalled: stalled,
        onAppDeliveryResumed: resumed,
        anchor: () => currentAnchor,
        departing: () => (currentAnchor === anchor ? [] : [{ anchor, departedAt: 2 }]),
        groupID: () => 'group',
      }),
    )
    onTestFinished(async () => {
      gate.resolve()
      lane.dispose()
      await lane.idle()
      mux.dispose()
    })
    const xSealed = await createFakeCrypto({ epoch: 3, localDID: 'alice' }).wrap({
      bytes: encodeEventFrame({ prc: 'chat/posted', data: { text: 'X' } }),
      aad,
    })
    const frame = await hub.publish({
      topicID,
      senderDID: 'alice',
      payload: xSealed,
      retain: 'log',
    })
    const yPayload = encodeEventFrame({ prc: 'chat/posted', data: { text: 'Y' } })
    const ySealed = await createFakeCrypto({ epoch: 1, localDID: 'alice' }).wrap({
      bytes: yPayload,
      aad,
    })
    const record: PendingAppFrame = completeTestRecord(
      {
        frame: {
          id: frameID(topicID, ySealed),
          topicID,
          position: frame.sequenceID,
          protocol: 'chat',
          segment: 1,
        },
        senderDID: 'alice',
        payload: yPayload,
      },
      { groupID: 'group', incarnation: 1 },
      'chat/posted',
      1,
    )
    pending.rows.set(record.frame.id, record)
    await lane.restore([record])
    expect(stalled).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ reason: 'unknown-protocol', position: frame.sequenceID }),
    )
    protocols.chat = chat
    await lane.deliver()
    await entered.promise
    expect(stalled).toHaveBeenCalledTimes(2)
    expect(stalled).toHaveBeenLastCalledWith(
      expect.objectContaining({ reason: 'future-epoch', position: frame.sequenceID }),
    )

    currentAnchor = { epoch: 2, secret: fakeEpochSecret(2, APP_TOPIC_LABEL) }
    appliedEpoch = 2
    reader.setEpoch(appliedEpoch)
    await lane.deliver()
    expect(resumed).not.toHaveBeenCalled()
    appliedEpoch = 34
    reader.setEpoch(appliedEpoch)
    await lane.deliver()
    expect(resumed).toHaveBeenCalledExactlyOnceWith({
      settlement: 'expired',
      groupID: 'group',
      protocol: 'chat',
      topicID,
      position: frame.sequenceID,
      reason: 'future-epoch',
    })
    expect(lane.pendingRecords()).toEqual([record])
    expect(pending.rows.get(record.frame.id)).toBe(record)

    gate.resolve()
    await vi.waitFor(() => expect(resumed).toHaveBeenCalledTimes(2))
    expect(resumed).toHaveBeenLastCalledWith({
      settlement: 'resumed',
      groupID: 'group',
      protocol: 'chat',
      topicID,
      position: frame.sequenceID,
      reason: 'unknown-protocol',
    })
    expect(lane.pendingRecords()).toHaveLength(0)
    expect(pending.rows.size).toBe(0)
    await lane.deliver()
    expect(resumed).toHaveBeenCalledTimes(2)
  })
})

test.each([undefined, null, new Error('dispose-time coverage save failed')])(
  'rejecting ownership joins still release, detach and close settlement: %s',
  async (failure) => {
    const pending = pendingStore()
    const crypto = createFakeCrypto({ epoch: 1, localDID: 'bob', pending })
    if (crypto.pending === undefined) throw new Error('Missing pending store')
    const sources = new Set<Parameters<OpenedDeliveryBinding['attach']>[1]>()
    const detached = vi.fn()
    bindOpenedDelivery(
      crypto.pending,
      createDeliveryBinding({
        key: { groupID: 'memory-group', incarnation: 1 },
        list: async () => [],
        complete: async () => {},
        claim: async (_record, invoke) => {
          await invoke()
          return true
        },
        attach: (_context, source) => {
          sources.add(source)
          return () => {
            detached()
            sources.delete(source)
          }
        },
      }),
    )
    const boundaries: Array<ReturnType<typeof hostBoundaryModule.createHostBoundary>> = []
    const closeBoundaries: Array<() => void> = []
    const createBoundary = hostBoundaryModule.createHostBoundary
    const boundaryFactory = vi
      .spyOn(hostBoundaryModule, 'createHostBoundary')
      .mockImplementation(() => {
        const boundary = createBoundary()
        closeBoundaries.push(boundary.close.bind(boundary))
        vi.spyOn(boundary, 'close')
        boundaries.push(boundary)
        return boundary
      })
    let lane: ReturnType<typeof createAppLane> | undefined
    const create = appLaneModule.createAppLane
    const factory = vi.spyOn(appLaneModule, 'createAppLane').mockImplementation((params) => {
      lane = create(params)
      return lane
    })
    const member = makeMLSPeer(new DurableFakeHub(), 'bob', new Uint8Array(32).fill(21), {
      crypto,
      handlers: { 'chat/posted': async () => {} },
    })
    try {
      await member.peer.replay()
      if (lane === undefined) throw new Error('Missing lane')
      expect(sources.size).toBe(1)
      const completed = vi.spyOn(lane, 'acknowledgeOpened')
      const released = vi.spyOn(lane, 'releaseOpened')
      const ownership = vi
        .spyOn(lane, 'joinOpenedOwnership')
        .mockRejectedValue(new Error('cleanup ownership also failed'))
        .mockRejectedValueOnce(failure)
      const settlement = boundaries[1]
      const close = closeBoundaries[1]
      if (settlement === undefined || close === undefined)
        throw new Error('Missing settlement boundary')
      vi.mocked(settlement.close).mockImplementationOnce(() => {
        close()
        throw new Error('later close failed')
      })
      await member.peer.dispose()
      await expect(member.peer.drained()).rejects.toBe(failure)
      await expect(member.peer.drained()).rejects.toBe(failure)
      await member.peer.dispose()
      expect(released).toHaveBeenCalledTimes(1)
      expect(detached).toHaveBeenCalledTimes(1)
      expect(settlement.close).toHaveBeenCalledTimes(1)
      expect(() => settlement.wrap(pending).list()).toThrow('Host boundary is closed')
      // A later storage completion enumerates attached sources; the disposed peer is gone.
      await Promise.all([...sources].map((source) => source.completed('completed-after-drain')))
      expect(completed).not.toHaveBeenCalled()
      ownership.mockRestore()
    } finally {
      vi.restoreAllMocks()
      await member.peer.dispose()
      await expect(member.peer.drained()).rejects.toBe(failure)
      factory.mockRestore()
      boundaryFactory.mockRestore()
    }
  },
)

test('task4 standalone durable lanes expose one owner and executor', async () => {
  const hub = new DurableFakeHub()
  const mux = createHubMux({
    sourceWire: createMemorySourceWire(),
    hub,
    localDID: 'bob',
    onReceiveEnded() {},
  })
  const lane = createAppLane(
    testAppLaneParams({
      groupKey: { groupID: 'single-owner', incarnation: 1 },
      mux,
      crypto: createFakeCrypto({ epoch: 1, localDID: 'bob', pending: pendingStore() }),
      appliedEpoch: () => 1,
      localDID: 'bob',
      protocols: { chat },
      eventHandlers: new Map(),
      retentionSeconds: 60,
      anchor: () => anchor,
      groupID: () => 'single-owner',
    }),
  )
  try {
    expect(
      Reflect.get(lane, 'deliveryOwner'),
      'a standalone durable lane must use the shared owner',
    ).toBeDefined()
    expect(
      Reflect.get(lane, 'deliveryExecutor'),
      'a standalone durable lane must use the common executor',
    ).toBeDefined()
  } finally {
    lane.dispose()
    await lane.idle()
    mux.dispose()
  }
})

test('disposed local cleanup joins the claim wrapper after its source body has exited', async () => {
  const key = { groupID: 'claim-release-order', incarnation: 1 }
  const pending = pendingStore()
  const leaving = defer<void>()
  const releaseClaim = defer<void>()
  const otherEntered = defer<void>()
  const releaseOther = defer<void>()
  const records = ['chat', 'other'].map((protocol, index) =>
    completeTestRecord(
      {
        frame: {
          ...key,
          id: protocol,
          protocol,
          topicID: protocol,
          segment: 1,
          position: String(index + 1),
        },
        payload: encodeEventFrame({ prc: 'chat/posted', data: {} }),
        senderDID: 'alice',
      },
      key,
      'chat/posted',
      1,
    ),
  )
  for (const record of records) pending.rows.set(record.frame.id, record)
  const lane = createAppLane(
    testAppLaneParams({
      groupKey: key,
      mux: {
        retainTopic() {},
        async fetchTopic() {
          return { messages: [], head: null, oldest: null }
        },
      } as never,
      crypto: createFakeCrypto({ epoch: 1, localDID: 'bob', pending }),
      appliedEpoch: () => 1,
      localDID: 'bob',
      protocols: { chat, other: chat },
      retentionSeconds: 60,
      anchor: () => anchor,
      groupID: () => key.groupID,
      claimOpened: async (record, work) => {
        await work()
        if (record.frame.protocol === 'chat') {
          leaving.resolve()
          await releaseClaim.promise
        }
        return true
      },
      deliver: async (record) => {
        if (record.frame.protocol === 'other') {
          otherEntered.resolve()
          await releaseOther.promise
        }
      },
    }),
  )
  try {
    await lane.restore(records)
    lane.stopOpening({ committed: true })
    await Promise.all([leaving.promise, otherEntered.promise])
    lane.dispose()
    let settled = false
    const cleanup = lane.idle().then(() => {
      settled = true
    })
    releaseOther.resolve()
    await vi.waitFor(() =>
      expect(lane.deliveryOwner.status('other')?.lifecycle.kind).toBe('settled'),
    )
    expect(settled, 'the exited body still owns its unreleased local claim wrapper').toBe(false)
    releaseClaim.resolve()
    await cleanup
  } finally {
    releaseClaim.resolve()
    releaseOther.resolve()
    lane.dispose()
    await lane.idle()
  }
})

async function boundPeerWitness(beforePeer?: () => void) {
  const pending = pendingStore()
  const rawRead = vi.spyOn(pending, 'list')
  const crypto = createFakeCrypto({ epoch: 1, localDID: 'bob', pending })
  if (!crypto.pending) throw new Error('Missing pending')
  const capturedRead = vi.fn(async () => [])
  const binding = createDeliveryBinding({
    key: { groupID: 'memory-group', incarnation: 1 },
    list: capturedRead,
    complete: async () => {},
    claim: async (_record, work) => {
      await work()
      return true
    },
    attach: () => () => {},
  })
  bindOpenedDelivery(crypto.pending, binding)
  beforePeer?.()
  const member = makeMLSPeer(new DurableFakeHub(), 'bob', new Uint8Array(32).fill(22), {
    crypto,
    handlers: { 'chat/posted': async () => {} },
  })
  return { member, rawRead, capturedRead, binding }
}

test('r1 startup reads through the captured generation pending binding', async () => {
  const f = await boundPeerWitness()
  try {
    await vi.waitFor(() =>
      expect(f.rawRead.mock.calls.length + f.capturedRead.mock.calls.length).toBeGreaterThan(0),
    )
    expect(
      f.rawRead,
      'startup must not consult the uncaptured registry facade',
    ).not.toHaveBeenCalled()
    expect(f.capturedRead).toHaveBeenCalled()
  } finally {
    await f.member.peer.dispose()
    await f.member.peer.drained()
  }
})

test('r1 a bound peer does not construct an unused local adapter', async () => {
  let create: ReturnType<typeof vi.spyOn> | undefined
  const f = await boundPeerWitness(() => {
    create = vi.spyOn(localAdapterModule, 'createLocalDeliveryAdapter')
  })
  try {
    await f.member.peer.replay()
    expect(create).not.toHaveBeenCalled()
  } finally {
    await f.member.peer.dispose()
    await f.member.peer.drained()
    create?.mockRestore()
  }
})

test('r1 dispose without drain removes both shared owner subscriptions', async () => {
  const subscribe = vi.spyOn(appLaneModule, 'createAppLane')
  const f = await boundPeerWitness()
  const lane = subscribe.mock.results.find((result) => result.type === 'return')?.value as
    | ReturnType<typeof createAppLane>
    | undefined
  if (!lane) throw new Error('Missing lane')
  // Observe the actual owner removals on the lane; drain is deliberately not used for the assertion.
  const owner = lane.deliveryOwner
  let calls = 0
  const original = owner.subscribe
  const watched = vi.spyOn(owner, 'subscribe').mockImplementation((listener) => {
    const observation = original(listener)
    return {
      ...observation,
      unsubscribe() {
        calls++
        observation.unsubscribe()
      },
    }
  })
  const discoveryOriginal = owner.subscribeDiscovery
  let discoveries = 0
  const discovery = vi.spyOn(owner, 'subscribeDiscovery').mockImplementation((listener) => {
    const observation = discoveryOriginal(listener)
    return {
      ...observation,
      unsubscribe() {
        discoveries++
        observation.unsubscribe()
      },
    }
  })
  // A second bound lane provides the subscription whose release is measured.
  const params = subscribe.mock.calls[0]?.[0]
  if (!params) throw new Error('Missing lane parameters')
  const second = createAppLane(params)
  try {
    second.dispose()
    expect(calls).toBe(1)
    expect(discoveries).toBe(1)
  } finally {
    second.releaseOpened()
    await f.member.peer.dispose()
    await f.member.peer.drained()
    watched.mockRestore()
    discovery.mockRestore()
    subscribe.mockRestore()
  }
})

test('disposed lane idle and terminal drain retain a foreign-scope stopped-body rejection', async () => {
  const key = { groupID: 'outer-group', incarnation: 1 }
  const pending = pendingStore()
  const record = completeTestRecord(
    {
      frame: {
        ...key,
        id: 'outer-record',
        protocol: 'chat',
        topicID: 'saved-chat',
        segment: 1,
        position: '001',
      },
      payload: encodeEventFrame({ prc: 'chat/posted', data: {} }),
      senderDID: 'alice',
    },
    key,
    'chat/posted',
    1,
  )
  pending.rows.set(record.frame.id, record)
  const entered = defer<void>()
  const release = defer<void>()
  const stop = new DeliveryAttemptStopped({
    key: { ...key, groupID: 'nested-group' },
    ids: [record.frame.id],
    generation: 0,
  })
  const lane = createAppLane(
    testAppLaneParams({
      groupKey: key,
      mux: {
        retainTopic() {},
        observeIngress() {
          return () => {}
        },
        onAppFetchAvailable() {
          return () => {}
        },
        async fetchTopic() {
          return { messages: [], head: null, oldest: null }
        },
      } as never,
      crypto: createFakeCrypto({ epoch: 1, localDID: 'bob', pending }),
      appliedEpoch: () => 1,
      localDID: 'bob',
      protocols: { chat },
      retentionSeconds: 60,
      anchor: () => anchor,
      groupID: () => key.groupID,
      deliver: async () => {
        entered.resolve()
        await release.promise
        throw stop
      },
    }),
  )
  try {
    await lane.restore([record])
    const drain = lane.completeOpened().then(
      () => null,
      (error: unknown) => error,
    )
    await entered.promise
    lane.dispose()
    const idle = lane.idle().then(
      () => null,
      (error: unknown) => error,
    )
    release.resolve()
    expect(await idle, 'disposed source ownership must preserve a foreign stop').toBe(stop)
    expect(await drain, 'terminal health must preserve a foreign stop').toBe(stop)
    expect(pending.rows.has(record.frame.id)).toBe(true)
  } finally {
    release.resolve()
    lane.dispose()
    lane.releaseOpened()
  }
})

test('local teardown retains the first health failure while an admitted finishing root is held', async () => {
  const pending = pendingStore()
  const hub = new DurableFakeHub()
  const gate = defer<void>()
  const entered = defer<void>()
  const error = new Error('local finish unavailable')
  const createAdapter = localAdapterModule.createLocalDeliveryAdapter
  let attempts = 0
  const factory = vi
    .spyOn(localAdapterModule, 'createLocalDeliveryAdapter')
    .mockImplementation((params) =>
      createAdapter({
        ...params,
        finish: async (debt, pendingAbsent) => {
          attempts++
          if (attempts === 1) throw error
          entered.resolve()
          await gate.promise
          return params.finish(debt, pendingAbsent)
        },
      }),
    )
  let lane: ReturnType<typeof createAppLane> | undefined
  const create = appLaneModule.createAppLane
  const lanes = vi.spyOn(appLaneModule, 'createAppLane').mockImplementation((params) => {
    lane = create(params)
    return lane
  })
  const createBoundary = hostBoundaryModule.createHostBoundary
  const boundaries: Array<ReturnType<typeof createBoundary>> = []
  const boundaryFactory = vi
    .spyOn(hostBoundaryModule, 'createHostBoundary')
    .mockImplementation(() => {
      const boundary = createBoundary()
      vi.spyOn(boundary, 'close')
      boundaries.push(boundary)
      return boundary
    })
  const member = makeMLSPeer(hub, 'bob', new Uint8Array(32).fill(41), {
    crypto: createFakeCrypto({ epoch: 1, localDID: 'bob', pending }),
    handlers: { 'chat/posted': async () => {} },
  })
  let teardown: Promise<void> | undefined
  try {
    await member.peer.replay()
    const payload = await createFakeCrypto({ epoch: 1, localDID: 'alice' }).wrap({
      bytes: encodeEventFrame({ prc: 'chat/posted', data: {} }),
      aad,
    })
    await hub.publish({ topicID, senderDID: 'alice', payload, retain: 'log' })
    member.peer.retryAppDelivery(topicID)
    await entered.promise
    if (!lane) throw new Error('Missing lane')
    await expect(member.peer.drainOpened()).rejects.toBe(error)
    const released = vi.spyOn(lane, 'releaseOpened')
    await member.peer.dispose()
    await member.peer.dispose()
    const settlement = boundaries[1]
    if (!settlement) throw new Error('Missing settlement boundary')
    let settled = false
    teardown = member.peer.drained()
    const repeated = member.peer.drained()
    expect(repeated).toBe(teardown)
    void teardown.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      },
    )
    let observations = 0
    await vi.waitFor(
      () => {
        expect(settled, 'health rejection cannot release an unresolved protected root').toBe(false)
        expect(
          settlement.close,
          'the peer facade stays open until finishing ownership settles',
        ).not.toHaveBeenCalled()
        expect(++observations).toBeGreaterThanOrEqual(3)
      },
      { interval: 5 },
    )
    gate.resolve()
    await expect(teardown).rejects.toBe(error)
    await expect(repeated).rejects.toBe(error)
    await expect(member.peer.drained()).rejects.toBe(error)
    expect(released).toHaveBeenCalledOnce()
    expect(settlement.close).toHaveBeenCalledOnce()
    expect(attempts, 'local shutdown admits no finish retry').toBe(2)
    expect(pending.rows.size).toBe(0)
    await expect(
      member.peer.drainOpened(),
      'a sealed local observation must rejoin recovered health after facade closure',
    ).resolves.toBeUndefined()
  } finally {
    gate.resolve()
    await member.peer.dispose()
    await teardown?.catch(() => {})
    factory.mockRestore()
    lanes.mockRestore()
    boundaryFactory.mockRestore()
  }
})

test('terminal drain seals only after outstanding opens register their saved records', async () => {
  const hub = new DurableFakeHub()
  const mux = createHubMux({
    sourceWire: createMemorySourceWire(),
    hub,
    localDID: 'bob',
    onReceiveEnded() {},
  })
  const pending = pendingStore()
  const saving = defer<void>()
  const save = defer<void>()
  const handling = defer<void>()
  const handle = defer<void>()
  const persist = pending.persistOpened
  pending.persistOpened = async (state, record) => {
    saving.resolve()
    await save.promise
    await persist(state, record)
  }
  const lane = createAppLane(
    testAppLaneParams({
      groupKey: { groupID: 'group', incarnation: 1 },
      mux,
      crypto: createFakeCrypto({ epoch: 1, localDID: 'bob', pending }),
      appliedEpoch: () => 1,
      localDID: 'bob',
      protocols: { chat },
      eventHandlers: new Map(),
      retentionSeconds: 60,
      anchor: () => anchor,
      groupID: () => 'group',
      deliver: async () => {
        handling.resolve()
        await handle.promise
      },
    }),
  )
  let opening: Promise<void> | undefined
  let draining: Promise<void> | undefined
  try {
    const payload = await createFakeCrypto({ epoch: 1, localDID: 'alice' }).wrap({
      bytes: encodeEventFrame({ prc: 'chat/posted', data: {} }),
      aad,
    })
    await hub.publish({ topicID, senderDID: 'alice', payload, retain: 'log' })
    opening = lane.deliver()
    await saving.promise
    let settled = false
    draining = lane.completeOpened().then(() => {
      settled = true
    })
    await Promise.resolve()
    expect(settled).toBe(false)
    save.resolve()
    await handling.promise
    expect(settled, 'a late registered handler belongs to the sealed terminal scope').toBe(false)
    expect(pending.rows.size).toBe(1)
    handle.resolve()
    await draining
    await opening
    expect(pending.rows.size).toBe(0)
  } finally {
    save.resolve()
    handle.resolve()
    await opening
    await draining
    lane.dispose()
    lane.releaseOpened()
    mux.dispose()
  }
})

test('terminal preparation retries a failed read and reuses only successful preparation', async () => {
  const f = await boundPeerWitness()
  const error = new Error('pending preparation read unavailable')
  try {
    await f.member.peer.replay()
    f.capturedRead.mockClear()
    f.capturedRead.mockRejectedValueOnce(error)
    await expect(f.member.peer.drainOpened()).rejects.toBe(error)
    await expect(f.member.peer.drainOpened()).resolves.toBeUndefined()
    await f.member.peer.dispose()
    await f.member.peer.drained()
    await expect(f.member.peer.drainOpened()).resolves.toBeUndefined()
    expect(
      f.capturedRead,
      'sealed observations reuse the successful producer preparation',
    ).toHaveBeenCalledTimes(2)
  } finally {
    await f.member.peer.dispose()
    await f.member.peer.drained()
  }
})

test('fresh idle excludes recovered dormant failures from a shared root observation', async () => {
  const hub = new DurableFakeHub()
  const mux = createHubMux({
    sourceWire: createMemorySourceWire(),
    hub,
    localDID: 'bob',
    onReceiveEnded() {},
  })
  const pending = pendingStore()
  const entered = defer<void>()
  const release = defer<void>()
  const key = { groupID: 'group', incarnation: 1 }
  const row: PendingAppFrame = {
    frame: {
      ...key,
      id: 'root',
      protocol: 'chat',
      topicID,
      segment: 1,
      position: '001',
      procedure: 'event',
    },
    payload: new Uint8Array([1]),
    senderDID: 'alice',
    epoch: 1,
    idempotencyKey: 'root',
  }
  pending.rows.set('root', row)
  const lane = createAppLane(
    testAppLaneParams({
      groupKey: key,
      mux,
      crypto: createFakeCrypto({ epoch: 1, localDID: 'bob', pending }),
      appliedEpoch: () => 1,
      localDID: 'bob',
      protocols: { chat },
      eventHandlers: new Map(),
      deliver: async () => {
        entered.resolve()
        await release.promise
      },
      retentionSeconds: 60,
      appCursorStore: createMemoryAppCursorStore(),
      anchor: () => anchor,
      groupID: () => 'group',
    }),
  )
  const owner = lane.deliveryOwner
  try {
    lane.deliveryExecutor.request('chat', () => [{ id: 'root', eligible: () => true }])
    await entered.promise
    owner.register({ ...row, frame: { ...row.frame, id: 'dormant', protocol: 'dormant' } })
    const token = owner.beginDispatch('dormant', () => true)
    if (!token) throw new Error('Dormant admission refused')
    const failure = new Error('Dormant handler failed')
    owner.attemptFailed(token, failure, 100)
    await expect(lane.idle()).rejects.toBe(failure)
    owner.waitingForHandler('dormant')
    let joined = false
    const fresh = lane.idle().then(() => {
      joined = true
    })
    release.resolve()
    await vi.waitFor(() => expect(owner.isSettled('root')).toBe(true))
    await vi.waitFor(() =>
      expect(joined, 'fresh idle excludes the now healthy dormant record').toBe(true),
    )
    await fresh
    expect(owner.status('dormant')?.lifecycle.kind).toBe('active')
  } finally {
    release.resolve()
    owner.removeCommitted({
      key,
      ids: ['dormant'],
      writeVersion: owner.version(),
      reason: 'removed',
    })
    lane.dispose()
    await lane.idle()
    lane.releaseOpened()
    mux.dispose()
  }
})
