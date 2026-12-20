import { MAX_PAYLOAD_LENGTH } from '@kumiai/hub-protocol'
import { expect, test, vi } from 'vitest'

import { encodeAppAAD } from '../src/app-aad.js'
import { FrameEpochError, isFrameAhead } from '../src/crypto.js'
import { createHubMux } from '../src/hub-mux.js'
import { createOpenOncePath, DeliveryHold } from '../src/open-once.js'
import { APP_TOPIC_LABEL, commitTopic, inboxTopic } from '../src/topic.js'
import { publishCommit } from './fixtures/commits.js'
import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import { createFakeCrypto, fakeEpochSecret } from './fixtures/fake-crypto.js'
import { buildLedgerCommit, makeMLSPeer } from './fixtures/peer.js'

function observeBob(hub: DurableFakeHub) {
  const acks = new Set<string>()
  const receive = hub.receive.bind(hub)
  const subscriptions = vi.spyOn(hub, 'receive').mockImplementation((params) => {
    const sub = receive(params)
    if (params.subscriberDID !== 'bob') return sub
    return {
      ...sub,
      ack(position) {
        acks.add(position)
        sub.ack?.(position)
      },
    }
  })
  return { acks, subscriptions }
}

test('a directed request preceding the commit completes and is acked without reconnect', async () => {
  const hub = new DurableFakeHub()
  const recoverySecret = new Uint8Array(32).fill(0xa4)
  const { acks, subscriptions } = observeBob(hub)
  const echo = vi.fn(({ param }: { param: unknown }) => param)
  const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret })
  const bob = makeMLSPeer({
    hub,
    localDID: 'bob',
    recoverySecret,
    options: { handlers: { 'chat/echo': echo } },
  })
  const gate = Promise.withResolvers<void>()
  try {
    await bob.peer.protocol('chat').to('alice')
    const fetch = hub.fetchTopic.bind(hub)
    vi.spyOn(hub, 'fetchTopic').mockImplementation(async (params) => {
      if (params.subscriberDID === 'bob' && params.topicID === commitTopic(recoverySecret))
        await gate.promise
      return fetch(params)
    })
    const opens = vi.spyOn(bob.crypto, 'unwrap')
    await alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [] }) })
    const client = await alice.peer.protocol('chat').to('bob')
    const reply = client.request('chat/echo', { param: { n: 2 } })
    void reply.catch(() => {})
    await vi.waitFor(() =>
      expect(opens.mock.results.some((r) => r.type === 'throw' && isFrameAhead(r.value))).toBe(
        true,
      ),
    )
    const request = hub.published.find((m) => m.payload === opens.mock.calls[0]?.[0].bytes)
    if (!request) throw new Error('missing directed request')
    expect(bob.mls.epoch()).toBe(1)
    expect(acks.has(request.sequenceID)).toBe(false)
    expect(echo).not.toHaveBeenCalled()
    gate.resolve()
    await vi.waitFor(() => expect(bob.mls.epoch()).toBe(2))
    await vi.waitFor(() => expect(acks.has(request.sequenceID)).toBe(true))
    await expect(reply).resolves.toEqual({ n: 2 })
    expect(echo).toHaveBeenCalledOnce()
    expect(subscriptions.mock.calls.filter(([p]) => p.subscriberDID === 'bob')).toHaveLength(1)
  } finally {
    gate.resolve()
    await Promise.all([alice.peer.dispose(), bob.peer.dispose()])
  }
})

function setup(isDisposed = () => false) {
  const hub = new DurableFakeHub()
  const mux = createHubMux({ hub, localDID: 'bob' })
  mux.start()
  const hold = new DeliveryHold(isDisposed)
  let epoch = 1
  const seen: Array<number> = []
  let tail = Promise.resolve()
  const ingress = vi.fn((task: () => Promise<void>) => {
    const op = tail.then(task)
    tail = op.catch(() => {})
    return op
  })
  const unwrap = vi.fn(async (payload: Uint8Array) => {
    const frameEpoch = payload[0] ?? 0
    if (frameEpoch !== epoch) throw new FrameEpochError({ frameEpoch, handleEpoch: epoch })
    if (payload[1] === 99) throw new Error('invalid frame')
    return { payload, epoch, senderDID: 'alice' }
  })
  const path = createOpenOncePath({
    mux,
    topicID: 'inbox',
    unwrap,
    ingress,
    hold,
    retainOnFailure: (_, error) => isFrameAhead(error),
    project: (_, result) => result.payload[1],
  })
  const off = path((value) => seen.push(value))
  const drain = async () => {
    await new Promise<void>((resolve) => setImmediate(resolve))
    await tail
  }
  const send = async (id: number, { size = 2, frameEpoch = 2 } = {}) => {
    const payload = new Uint8Array(size)
    payload.set([frameEpoch, id])
    await hub.publish({ senderDID: 'alice', topicID: 'inbox', payload })
  }
  const advance = async (next: number) => {
    hold.hold()
    epoch = next
    hold.release()
    await drain()
  }
  return {
    hub,
    mux,
    seen,
    hold,
    off,
    send,
    advance,
    drain,
    unwrap,
    ingress,
    setEpoch: (n: number) => {
      epoch = n
    },
  }
}

test('a far-future epoch cannot stall current frames before or after an advance', async () => {
  const f = setup()
  await f.send(0, { frameEpoch: 255 })
  await f.drain()
  for (const id of [1, 2, 3]) await f.send(id, { frameEpoch: 1 })
  await f.drain()
  expect.soft(f.seen).toEqual([1, 2, 3])
  expect.soft(f.hub.ackedCount('bob')).toBe(3)
  await f.advance(2)
  for (const id of [4, 5, 6]) await f.send(id)
  await f.drain()
  expect(f.seen).toEqual([1, 2, 3, 4, 5, 6])
  expect(f.hub.ackedCount('bob')).toBe(6)
  expect(f.unwrap).toHaveBeenCalledTimes(8)
  await f.mux.dispose()
})

test.each([
  [256, 2],
  [1, (MAX_PAYLOAD_LENGTH * 3) / 4],
])(
  'a full ahead budget of %i frames of %i bytes still delivers an opened frame',
  async (count, size) => {
    const f = setup()
    for (let i = 0; i < count; i++) await f.send(1, { size })
    await f.drain()
    f.hold.hold()
    f.setEpoch(2)
    await f.send(2)
    await f.drain()
    expect(f.seen).toEqual([])
    expect(f.hub.ackedCount('bob')).toBe(0)
    f.hold.release()
    await f.drain()
    expect(f.seen).toEqual([...Array(count).fill(1), 2])
    expect(f.hub.ackedCount('bob')).toBe(count + 1)
    expect(f.unwrap).toHaveBeenCalledTimes(count * 2 + 1)
    await f.mux.dispose()
  },
)

test('a retry still ahead lets the next retry deliver on the same release', async () => {
  const f = setup()
  await f.send(1, { frameEpoch: 3 })
  await f.send(2)
  await f.drain()
  await f.advance(2)
  expect(f.seen).toEqual([2])
  expect(f.hub.ackedCount('bob')).toBe(1)
  await f.advance(3)
  expect(f.seen).toEqual([2, 1])
  expect(f.hub.ackedCount('bob')).toBe(2)
  await f.mux.dispose()
})

test('retries precede later opens during and after the rebuild through ingress', async () => {
  const f = setup()
  await f.send(1)
  await f.send(2)
  await f.send(5, { frameEpoch: 3 })
  await f.drain()
  f.hold.hold()
  f.setEpoch(2)
  await f.send(3)
  await f.drain()
  const gate = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  f.unwrap.mockImplementationOnce(async (payload) => {
    entered.resolve()
    await gate.promise
    return { payload, epoch: 2, senderDID: 'alice' }
  })
  f.hold.release()
  await entered.promise
  await f.send(4)
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(f.seen).toEqual([])
  expect(f.hub.ackedCount('bob')).toBe(0)
  expect(f.ingress.mock.calls.length).toBeGreaterThan(5)
  gate.resolve()
  await f.drain()
  expect(f.seen).toEqual([1, 2, 3, 4])
  expect(f.unwrap).toHaveBeenCalledTimes(8)
  expect(f.hub.ackedCount('bob')).toBe(4)
  await f.advance(3)
  expect(f.seen).toEqual([1, 2, 3, 4, 5])
  await f.mux.dispose()
})

test('redelivery shares the held claim until a second advance and permanent failures ack', async () => {
  const f = setup()
  f.setEpoch(0)
  await f.send(1)
  await f.send(99)
  await f.drain()
  f.hub.redeliver('bob')
  await f.drain()
  expect(f.unwrap).toHaveBeenCalledTimes(2)
  await f.advance(1)
  expect(f.unwrap).toHaveBeenCalledTimes(4)
  expect(f.hub.ackedCount('bob')).toBe(0)
  await f.advance(2)
  expect(f.seen).toEqual([1])
  expect(f.hub.ackedCount('bob')).toBe(2)
  await f.mux.dispose()
})

test.each([
  [256, 2],
  [1, (MAX_PAYLOAD_LENGTH * 3) / 4],
])('retains at most %i frames of %i bytes', async (count, size) => {
  const f = setup()
  for (let i = 0; i < count; i++) await f.send(1, { size })
  await f.send(2)
  await f.drain()
  await f.advance(2)
  expect(f.seen).toEqual(Array(count).fill(1))
  expect(f.hub.ackedCount('bob')).toBe(count)
  await f.mux.dispose()
})

test('removing a path during rebuild discards both kinds of held frames without ack', async () => {
  const f = setup()
  await f.send(1)
  await f.drain()
  f.hold.hold()
  f.setEpoch(2)
  await f.send(2)
  await f.drain()
  f.off()
  f.hold.release()
  await f.drain()
  expect(f.seen).toEqual([])
  expect(f.hub.ackedCount('bob')).toBe(0)
  await f.mux.dispose()
})

test('disposal during rebuild releases frames before listeners finish detaching', async () => {
  let disposed = false
  const f = setup(() => disposed)
  await f.send(1)
  await f.drain()
  f.hold.hold()
  f.setEpoch(2)
  await f.send(2)
  await f.drain()
  disposed = true
  f.hold.release()
  await f.drain()
  expect(f.seen).toEqual([])
  expect(f.hub.ackedCount('bob')).toBe(0)
  expect(f.unwrap).toHaveBeenCalledTimes(2)
  f.off()
  await f.mux.dispose()
})

test('a log push is independent of an ahead ephemeral frame', async () => {
  const f = setup()
  await f.send(1)
  await f.hub.publish({
    senderDID: 'alice',
    topicID: 'inbox',
    retain: 'log',
    payload: new Uint8Array([1, 2]),
  })
  await f.drain()
  expect(f.seen).toEqual([2])
  expect(f.hub.ackedCount('bob')).toBe(1)
  await f.advance(2)
  expect(f.seen).toEqual([2, 1])
  await f.mux.dispose()
})

test.each(['rotation', 'dispose'])(
  'the old inbox leaves its ahead delivery unacknowledged on %s',
  async (action) => {
    const hub = new DurableFakeHub()
    const { acks } = observeBob(hub)
    const recoverySecret = new Uint8Array(32).fill(0x91)
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: { members: ['alice', 'bob', 'carol'] },
    })
    const topicID = inboxTopic({
      secret: fakeEpochSecret({ epoch: 1, label: APP_TOPIC_LABEL }),
      epoch: 1,
      memberDID: 'bob',
    })
    try {
      await bob.peer.protocol('chat').to('alice')
      const unwrap = vi.spyOn(bob.crypto, 'unwrap')
      const sender = createFakeCrypto({ epoch: 2, localDID: 'alice' })
      const { sequenceID } = await hub.publish({
        topicID,
        senderDID: 'alice',
        payload: await sender.wrap({
          bytes: new Uint8Array([1]),
          aad: encodeAppAAD({ topicID, intent: 'ephemeral' }),
        }),
      })
      await vi.waitFor(() => expect(unwrap).toHaveBeenCalledOnce())
      expect(unwrap.mock.results[0]?.value).toBeInstanceOf(FrameEpochError)
      if (action === 'rotation') {
        await publishCommit({
          hub,
          senderDID: 'admin',
          recoverySecret,
          epoch: 1,
          removes: ['carol'],
        })
        await vi.waitFor(() => expect(bob.peer.anchorEpoch()).toBe(2))
        await bob.peer.protocol('chat').to('alice')
        const nextInbox = inboxTopic({
          secret: fakeEpochSecret({ epoch: 2, label: APP_TOPIC_LABEL }),
          epoch: 2,
          memberDID: 'bob',
        })
        expect(hub.subscriberCount(nextInbox)).toBe(1)
      } else {
        await bob.peer.dispose()
      }

      expect(unwrap).toHaveBeenCalledOnce()
      expect(acks.has(sequenceID)).toBe(false)
    } finally {
      await bob.peer.dispose()
    }
  },
)

test('an ahead error settling after release still retries on that advance', async () => {
  const f = setup()
  const entered = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  f.unwrap.mockImplementationOnce(async () => {
    entered.resolve()
    await gate.promise
    throw new FrameEpochError({ frameEpoch: 2, handleEpoch: 1 })
  })
  await f.send(1)
  await entered.promise
  f.hold.hold()
  f.setEpoch(2)
  f.hold.release()
  gate.resolve()
  await f.drain()
  expect(f.seen).toEqual([1])
  expect(f.hub.ackedCount('bob')).toBe(1)
  await f.mux.dispose()
})
