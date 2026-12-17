import { describe, expect, test } from 'vitest'

import { FrameEpochError, isFrameAhead } from '../src/crypto.js'
import { createHubMux } from '../src/hub-mux.js'
import { createOpenOncePath, DeliveryHold } from '../src/open-once.js'
import { DurableFakeHub } from './fixtures/durable-fake-hub.js'

const flush = () => new Promise((r) => setTimeout(r, 30))

describe('the open-once path acks what it opens', () => {
  test('an opened frame is acked', async () => {
    const hub = new DurableFakeHub()
    const mux = createHubMux({ hub, localDID: 'bob', onSubscribeFailed: () => {} })
    mux.start()
    const opened: Array<Uint8Array> = []

    const path = createOpenOncePath<Uint8Array>({
      mux,
      topicID: 'topic:app',
      unwrap: async (payload) => ({ payload, senderDID: 'did:key:alice', epoch: 1 }),
      project: (_message, result) => result.payload,
    })
    path((value) => opened.push(value))
    await flush()

    await hub.publish({
      senderDID: 'alice',
      topicID: 'topic:app',
      payload: new Uint8Array([1]),
    })
    await flush()

    expect(opened).toHaveLength(1)
    expect(hub.ackedCount('bob')).toBe(1)

    await mux.dispose()
  })

  test('a permanently unopenable frame is acked', async () => {
    const hub = new DurableFakeHub()
    const mux = createHubMux({ hub, localDID: 'bob', onSubscribeFailed: () => {} })
    mux.start()

    const path = createOpenOncePath<Uint8Array>({
      mux,
      topicID: 'topic:app',
      unwrap: async () => {
        throw new Error('another group, an epoch already passed, or not a frame at all')
      },
      project: (_message, result) => result.payload,
    })
    path(() => {})
    await flush()

    await hub.publish({
      senderDID: 'alice',
      topicID: 'topic:app',
      payload: new Uint8Array([1]),
    })
    await flush()

    expect(hub.ackedCount('bob')).toBe(1)

    await mux.dispose()
  })

  test('a frame from an epoch already left is acked', async () => {
    const hub = new DurableFakeHub()
    const mux = createHubMux({ hub, localDID: 'bob', onSubscribeFailed: () => {} })
    mux.start()

    const path = createOpenOncePath<Uint8Array>({
      mux,
      topicID: 'topic:app',
      unwrap: async () => {
        throw new FrameEpochError({ frameEpoch: 1, handleEpoch: 2 })
      },
      retainOnFailure: (_message, error) => isFrameAhead(error),
      project: (_message, result) => result.payload,
    })
    path(() => {})
    await flush()

    await hub.publish({ senderDID: 'alice', topicID: 'topic:app', payload: new Uint8Array([1]) })
    await flush()

    expect(hub.ackedCount('bob')).toBe(1)

    await mux.dispose()
  })

  test('a frame from an epoch not yet reached is retained, not acked', async () => {
    const hub = new DurableFakeHub()
    const mux = createHubMux({ hub, localDID: 'bob', onSubscribeFailed: () => {} })
    mux.start()

    const path = createOpenOncePath<Uint8Array>({
      mux,
      topicID: 'topic:app',
      unwrap: async () => {
        throw new FrameEpochError({ frameEpoch: 2, handleEpoch: 1 })
      },
      retainOnFailure: (_message, error) => isFrameAhead(error),
      project: (_message, result) => result.payload,
    })
    path(() => {})
    await flush()

    await hub.publish({
      senderDID: 'alice',
      topicID: 'topic:app',
      payload: new Uint8Array([1]),
    })
    await flush()

    expect(hub.ackedCount('bob')).toBe(0)

    await mux.dispose()
  })
})

describe('the open-once path holds opened frames across a delivery hold', () => {
  test('a frame landing while delivery is held reaches the listeners attached at release', async () => {
    const hub = new DurableFakeHub()
    const mux = createHubMux({ hub, localDID: 'bob', onSubscribeFailed: () => {} })
    mux.start()
    const hold = new DeliveryHold()
    const before: Array<Uint8Array> = []
    const after: Array<Uint8Array> = []

    const path = createOpenOncePath<Uint8Array>({
      mux,
      topicID: 'topic:app',
      unwrap: async (payload) => ({ payload, senderDID: 'did:key:alice', epoch: 1 }),
      project: (_message, result) => result.payload,
      hold,
    })
    const detach = path((value) => before.push(value))
    await flush()

    hold.hold()
    detach()
    await hub.publish({ senderDID: 'alice', topicID: 'topic:app', payload: new Uint8Array([1]) })
    await flush()
    path((value) => after.push(value))
    await flush()

    expect(after).toEqual([])
    expect(hub.ackedCount('bob')).toBe(0)
    hold.release()

    expect(before).toEqual([])
    expect(after).toEqual([new Uint8Array([1])])
    await flush()
    expect(hub.ackedCount('bob')).toBe(1)

    await mux.dispose()
  })

  test('a frame opening when delivery is held goes to the listeners attached at release', async () => {
    const hub = new DurableFakeHub()
    const mux = createHubMux({ hub, localDID: 'bob', onSubscribeFailed: () => {} })
    mux.start()
    const hold = new DeliveryHold()
    const before: Array<Uint8Array> = []
    const after: Array<Uint8Array> = []
    let open!: () => void
    const opening = new Promise<void>((resolve) => {
      open = resolve
    })

    const path = createOpenOncePath<Uint8Array>({
      mux,
      topicID: 'topic:app',
      unwrap: async (payload) => {
        await opening
        return { payload, senderDID: 'did:key:alice', epoch: 1 }
      },
      project: (_message, result) => result.payload,
      hold,
    })
    const detach = path((value) => before.push(value))
    await flush()

    await hub.publish({ senderDID: 'alice', topicID: 'topic:app', payload: new Uint8Array([2]) })
    await flush()
    hold.hold()
    detach()
    path((value) => after.push(value))
    open()
    await flush()

    expect(after).toEqual([])
    hold.release()

    expect(before).toEqual([])
    expect(after).toEqual([new Uint8Array([2])])
    await flush()
    expect(hub.ackedCount('bob')).toBe(1)

    await mux.dispose()
  })

  test('a nested hold delivers only once the outer hold is released', async () => {
    const hub = new DurableFakeHub()
    const mux = createHubMux({ hub, localDID: 'bob', onSubscribeFailed: () => {} })
    mux.start()
    const hold = new DeliveryHold()
    const opened: Array<Uint8Array> = []

    const path = createOpenOncePath<Uint8Array>({
      mux,
      topicID: 'topic:app',
      unwrap: async (payload) => ({ payload, senderDID: 'did:key:alice', epoch: 1 }),
      project: (_message, result) => result.payload,
      hold,
    })
    path((value) => opened.push(value))
    await flush()

    hold.hold()
    hold.hold()
    await hub.publish({ senderDID: 'alice', topicID: 'topic:app', payload: new Uint8Array([3]) })
    await flush()
    hold.release()
    expect(opened).toEqual([])
    hold.release()
    expect(opened).toEqual([new Uint8Array([3])])

    await mux.dispose()
  })
})
