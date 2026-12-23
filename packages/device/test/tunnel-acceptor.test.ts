import { TopicDeniedError } from '@kumiai/hub-protocol'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import type { DeviceProtocols } from '../src/device-types.js'
import type { TunnelAcceptParams } from '../src/tunnel-types.js'
import {
  createServedTunnels,
  HOST_GROUP,
  type KnockAnswer,
  setupTunnelHost,
} from './fixtures/tunnel-host.js'
import { TUNNEL_PROTOCOL } from './fixtures/tunnel-keys.js'
import { pass, turns, until, useFakeClock } from './fixtures/turns.js'

beforeEach(() => useFakeClock())
afterEach(() => {
  vi.useRealTimers()
})

type Accept = (params: TunnelAcceptParams<DeviceProtocols>) => Promise<boolean>
type Call = { params: TunnelAcceptParams<DeviceProtocols>; answer(value: boolean): void }
function heldAccept() {
  const calls: Array<Call> = []
  const accept: Accept = (params) =>
    new Promise((resolve) => calls.push({ params, answer: resolve }))
  return { calls, accept }
}
const closed = (reason: string) => expect.objectContaining({ name: 'TunnelClosedError', reason })
const kinds = (answers: Array<KnockAnswer>) =>
  answers.map((answer) => ('reason' in answer ? answer.reason : 'accepted'))
const OTHER = 'test/other'

test('an accepted tunnel is served with its group and member', async () => {
  const { served, serve } = createServedTunnels()
  const accept = vi.fn<Accept>(async () => true)
  const f = await setupTunnelHost({ [TUNNEL_PROTOCOL]: { serve, accept } })
  const transport = await f.open(1).transport
  await until(() => served.length === 1)
  const { did } = f.world.at(1)
  expect(accept).toHaveBeenCalledExactlyOnceWith({
    group: HOST_GROUP,
    memberDID: did,
    protocol: TUNNEL_PROTOCOL,
    signal: expect.any(AbortSignal),
  })
  expect(serve).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ group: HOST_GROUP, memberDID: did }),
  )
  await transport.write('hello')
  expect((await served[0]?.transport.read())?.value).toBe('hello')
  await served[0]?.transport.write('hi')
  expect((await transport.read()).value).toBe('hi')
  await transport.dispose()
  expect((await served[0]?.transport.read())?.done).toBe(true)
  await f.stop()
  expect(served[0]?.dispose).toHaveBeenCalledOnce()
})

test('a protocol without a server is unsupported, also for names of object members', async () => {
  const f = await setupTunnelHost({ [TUNNEL_PROTOCOL]: {} })
  for (const protocol of [TUNNEL_PROTOCOL, OTHER, 'toString', '__proto__']) {
    const knock = await f.knock(1, protocol)
    await until(() => knock.answers.length === 1)
    expect(kinds(knock.answers)).toEqual(['unsupported'])
    await knock.release()
  }
  await f.stop()
})

test('one member gets 4 checking places and the device has 16', async () => {
  const f = await setupTunnelHost({ [TUNNEL_PROTOCOL]: {} }, { size: 5 })
  const gate = Promise.withResolvers<void>()
  const read = vi.fn(() => gate.promise)
  f.world.at(0).state.beforeRead = read
  for (let index = 0; index < 5; index++) await f.knock(1)
  await turns(5)
  expect(read).toHaveBeenCalledTimes(4)
  for (let member = 2; member <= 5; member++)
    for (let index = 0; index < 5; index++) await f.knock(member)
  await turns(5)
  expect(read).toHaveBeenCalledTimes(16)
  gate.resolve()
  await f.settled()
  await f.stop()
})

test('messages that do not open leave nothing behind', async () => {
  const f = await setupTunnelHost({ [TUNNEL_PROTOCOL]: {} })
  const { incomingTopicID } = await (await import('@kumiai/mls')).readTunnelEpoch({
    group: f.world.at(0).handle(),
  })
  const { link, did } = f.world.at(1)
  const before = f.world.hub.published.length
  for (let index = 0; index < 50; index++) {
    await link.publish({
      senderDID: did,
      topicID: incomingTopicID,
      payload: new Uint8Array(200).fill(index),
    })
    await f.settled()
  }
  expect(f.world.hub.published).toHaveLength(before + 50)
  const knock = await f.knock(1)
  await until(() => knock.answers.length === 1)
  await f.stop()
})

test('five new openings each second are read, and a dropped one can come again', async () => {
  const f = await setupTunnelHost({ [TUNNEL_PROTOCOL]: {} })
  const knocks: Array<Awaited<ReturnType<typeof f.knock>>> = []
  for (let index = 0; index < 6; index++) {
    knocks.push(await f.knock(1))
    await f.settled()
  }
  expect(knocks.map((knock) => knock.answers.length)).toEqual([1, 1, 1, 1, 1, 0])
  await pass(1000)
  await knocks[5]?.send()
  await until(() => knocks[5]?.answers.length === 1)
  await f.stop()
})

test('a refusal is repeated at most once a second, for 30 s', async () => {
  const f = await setupTunnelHost({ [TUNNEL_PROTOCOL]: {} })
  const knock = await f.knock(1)
  await until(() => knock.messages.length === 1)
  const again = async () => {
    await knock.send()
    await f.settled()
  }
  await again()
  await pass(999)
  await again()
  expect(knock.messages).toHaveLength(1)
  await pass(1)
  await again()
  await again()
  expect(knock.messages).toHaveLength(2)
  expect(knock.messages[1]).toEqual(knock.messages[0])
  await pass(28_999)
  await again()
  expect(knock.messages).toHaveLength(3)
  await pass(1)
  await again()
  await pass(5000)
  await again()
  expect(knock.messages).toHaveLength(3)
  await f.stop()
})

test('at most five answers a second are repeated for one member', async () => {
  const f = await setupTunnelHost({ [TUNNEL_PROTOCOL]: {} }, { size: 2 })
  const knocks: Array<Awaited<ReturnType<typeof f.knock>>> = []
  for (let index = 0; index < 6; index++) {
    knocks.push(await f.knock(1))
    await f.settled()
    if (index === 2) await pass(1000)
  }
  const other = await f.knock(2)
  await f.settled()
  await pass(1000)
  for (const knock of [...knocks, other]) {
    await knock.send()
    await f.settled()
  }
  expect(knocks.map((knock) => knock.messages.length)).toEqual([2, 2, 2, 2, 2, 1])
  expect(other.messages).toHaveLength(2)
  await f.stop()
})

test('the last 256 openings of a member are remembered', async () => {
  const { calls, accept } = heldAccept()
  const { serve } = createServedTunnels()
  const f = await setupTunnelHost({ [TUNNEL_PROTOCOL]: {}, [OTHER]: { serve, accept } })
  const first = await f.knock(1, OTHER)
  await until(() => calls.length === 1)
  calls[0]?.answer(false)
  await until(() => first.answers.length === 1)
  await pass(31_000)
  const send = async (count: number) => {
    for (let index = 0; index < count; index++) {
      const knock = await f.knock(1)
      await f.settled()
      await knock.release()
      if (index % 5 === 4) await pass(1000)
    }
  }
  await send(255)
  await pass(1000)
  await first.send()
  await f.settled()
  expect(calls).toHaveLength(1)
  await send(1)
  await pass(1000)
  await first.send()
  await until(() => calls.length === 2)
  calls[1]?.answer(false)
  await f.stop()
}, 60_000)

test('one member gets 4 access calls for a protocol, others and other protocols go on', async () => {
  const { calls, accept } = heldAccept()
  const { serve } = createServedTunnels()
  const f = await setupTunnelHost(
    { [TUNNEL_PROTOCOL]: { serve, accept }, [OTHER]: { serve } },
    { size: 2 },
  )
  const knocks = await Promise.all([1, 2, 3, 4].map(() => f.knock(1)))
  await until(() => calls.length === 4)
  const fifth = await f.knock(1)
  await until(() => fifth.answers.length === 1)
  expect(kinds(fifth.answers)).toEqual(['busy'])
  await pass(1000)
  const other = await f.knock(1, OTHER)
  await until(() => other.answers.length === 1)
  expect(kinds(other.answers)).toEqual(['accepted'])
  const member = await f.knock(2)
  await until(() => calls.length === 5)
  calls[4]?.answer(true)
  await until(() => member.answers.length === 1)
  expect(kinds(member.answers)).toEqual(['accepted'])
  expect(knocks.flatMap((knock) => knock.answers)).toEqual([])
  for (const call of calls) call.answer(false)
  await f.stop()
})

test('the device runs 64 access calls', async () => {
  const { calls, accept } = heldAccept()
  const { serve } = createServedTunnels()
  const f = await setupTunnelHost({ [TUNNEL_PROTOCOL]: { serve, accept } })
  const places = Array.from({ length: 63 }, () => f.world.at(0).slots.accepts.tryTake())
  const first = await f.knock(1)
  await until(() => calls.length === 1)
  const second = await f.knock(1)
  await until(() => second.answers.length === 1)
  expect(kinds(second.answers)).toEqual(['busy'])
  for (const place of places) place?.()
  calls[0]?.answer(true)
  await until(() => first.answers.length === 1)
  await f.stop()
})

const answers: Record<string, Accept> = {
  false: async () => false,
  'an error': async () => {
    throw new Error('no')
  },
  'an error at once': () => {
    throw new Error('no')
  },
  'another value': async () => 1 as unknown as boolean,
}
test.each(Object.keys(answers))('%s from accept is a refusal for 30 s', async (name) => {
  const { serve } = createServedTunnels()
  const accept = vi.fn(answers[name])
  const f = await setupTunnelHost({ [TUNNEL_PROTOCOL]: { serve, accept } })
  const refused = async () => {
    const knock = await f.knock(1)
    await until(() => knock.answers.length === 1)
    expect(kinds(knock.answers)).toEqual(['refused'])
    await knock.release()
  }
  await refused()
  await pass(29_999)
  await refused()
  expect(accept).toHaveBeenCalledOnce()
  await pass(1)
  await refused()
  expect(accept).toHaveBeenCalledTimes(2)
  expect(serve).not.toHaveBeenCalled()
  await f.stop()
})

test('accept has 5 s and counts until it settles', async () => {
  const { calls, accept } = heldAccept()
  const { serve } = createServedTunnels()
  const f = await setupTunnelHost({ [TUNNEL_PROTOCOL]: { serve, accept } })
  const knocks = await Promise.all([1, 2, 3, 4].map(() => f.knock(1)))
  await until(() => calls.length === 4)
  await pass(4999)
  expect(knocks[0]?.answers).toEqual([])
  expect(calls[0]?.params.signal.aborted).toBe(false)
  await pass(1)
  await until(() => knocks.every((knock) => knock.answers.length === 1))
  expect(kinds(knocks.flatMap((knock) => knock.answers))).toEqual([
    'refused',
    'refused',
    'refused',
    'refused',
  ])
  expect(calls[0]?.params.signal.aborted).toBe(true)
  await pass(30_000)
  const late = await f.knock(1)
  await until(() => late.answers.length === 1)
  expect(kinds(late.answers)).toEqual(['busy'])
  for (const call of calls) call.answer(true)
  await turns(3)
  const next = await f.knock(1)
  await until(() => calls.length === 5)
  calls[4]?.answer(true)
  await until(() => next.answers.length === 1)
  expect(kinds(next.answers)).toEqual(['accepted'])
  expect(serve).not.toHaveBeenCalled()
  await f.stop()
})

test('one member gets 4 sessions for a protocol until the servers have stopped', async () => {
  const { served, serve } = createServedTunnels()
  const f = await setupTunnelHost({ [TUNNEL_PROTOCOL]: { serve }, [OTHER]: { serve } }, { size: 2 })
  const transports = await Promise.all([1, 2, 3, 4].map(() => f.open(1).transport))
  await until(() => served.length === 4)
  const gate = Promise.withResolvers<void>()
  served[0]?.dispose.mockImplementation(() => gate.promise)
  const refused = async () => {
    await pass(1000)
    const knock = await f.knock(1)
    await until(() => knock.answers.length === 1)
    return kinds(knock.answers)
  }
  expect(await refused()).toEqual(['busy'])
  await (await f.open(1, OTHER).transport).dispose()
  await (await f.open(2).transport).dispose()
  await Promise.all(transports.map((transport) => transport.dispose()))
  await until(() => served.every((entry) => entry.dispose.mock.calls.length === 1))
  await turns(5)
  const free = await Promise.all([1, 2, 3].map(() => f.knock(1)))
  await until(() => free.every((knock) => knock.answers.length === 1))
  expect(kinds(free.flatMap((knock) => knock.answers))).toEqual([
    'accepted',
    'accepted',
    'accepted',
  ])
  expect(await refused()).toEqual(['busy'])
  gate.resolve()
  await turns(5)
  const last = await f.knock(1)
  await until(() => last.answers.length === 1)
  expect(kinds(last.answers)).toEqual(['accepted'])
  await f.stop()
})

test('the same opening during and after accept is accepted once', async () => {
  const { calls, accept } = heldAccept()
  const { served, serve } = createServedTunnels()
  const f = await setupTunnelHost({ [TUNNEL_PROTOCOL]: { serve, accept } })
  const knock = await f.knock(1)
  await until(() => calls.length === 1)
  await knock.send()
  await knock.send()
  await f.settled()
  expect(calls).toHaveLength(1)
  calls[0]?.answer(true)
  await until(() => knock.messages.length === 1)
  await pass(1000)
  await knock.send()
  await until(() => knock.messages.length === 2)
  expect(knock.messages[1]).toEqual(knock.messages[0])
  expect(calls).toHaveLength(1)
  const session = await knock.connect()
  await until(() => served.length === 1)
  await session.transport.dispose()
  await turns(5)
  await pass(1000)
  await knock.send()
  await f.settled()
  expect(knock.messages).toHaveLength(2)
  expect(calls).toHaveLength(1)
  await f.stop()
})

test('a lost answer is asked for again', async () => {
  const { served, serve } = createServedTunnels()
  const f = await setupTunnelHost({ [TUNNEL_PROTOCOL]: { serve } })
  let lost = 1
  f.world.hub.route = (message) => (message.senderDID === f.did && lost-- > 0 ? [] : [message])
  const attempt = f.open(1)
  await until(() => lost === 0)
  await pass(2000)
  await attempt.transport
  await until(() => served.length === 1)
  await f.stop()
})

test('an attempt whose answer fails while it is served waits for its server', async () => {
  const { served, serve } = createServedTunnels()
  const f = await setupTunnelHost({ [TUNNEL_PROTOCOL]: { serve } })
  const answered = Promise.withResolvers<void>()
  let isAnswer = true
  f.world.hub.afterPublish = async ({ senderDID }) => {
    if (senderDID !== f.did || !isAnswer) return
    isAnswer = false
    await answered.promise
    throw new TopicDeniedError()
  }
  await f.open(1).transport
  await until(() => served.length === 1)
  const stopped = Promise.withResolvers<void>()
  served[0]?.dispose.mockImplementation(() => stopped.promise)
  answered.resolve()
  await until(() => served[0]?.dispose.mock.calls.length === 1)
  await turns(10)
  expect(f.acceptor.entries()).toHaveLength(1)
  stopped.resolve()
  await until(() => f.acceptor.entries().length === 0)
  await f.stop()
})

test('an answer that is not followed by frame 0 ends the attempt after 10 s', async () => {
  const { serve } = createServedTunnels()
  const f = await setupTunnelHost({ [TUNNEL_PROTOCOL]: { serve } })
  const knock = await f.knock(1)
  await until(() => knock.answers.length === 1)
  await pass(9999)
  expect(f.acceptor.entries()).toHaveLength(1)
  await pass(1)
  await until(() => f.acceptor.entries().length === 0)
  expect(serve).not.toHaveBeenCalled()
  await f.stop()
})

test('a frame topic refused after a reconnect ends the session', async () => {
  const { served, serve } = createServedTunnels()
  const f = await setupTunnelHost({ [TUNNEL_PROTOCOL]: { serve } })
  const before = f.world.hub.topics(f.did)
  await f.open(1).transport
  await until(() => served.length === 1)
  const topicID = f.world.hub.topics(f.did).find((topic) => !before.includes(topic))
  if (topicID == null) throw new Error('Missing frame topic')
  f.world.hub.fire({ type: 'subscriptionFailed', topicID, error: new TopicDeniedError() })
  await until(() => f.acceptor.entries().length === 0)
  expect(served[0]?.dispose).toHaveBeenCalledOnce()
  expect(f.world.hub.topics(f.did)).toEqual(before)
  await f.stop()
})

test('a frame topic that does not open within 10 s ends the attempt', async () => {
  const { serve } = createServedTunnels()
  const f = await setupTunnelHost({ [TUNNEL_PROTOCOL]: { serve } })
  const gate = Promise.withResolvers<void>()
  let isWaiting = false
  f.world.hub.beforeSubscribe = async ({ subscriberDID }) => {
    if (subscriberDID !== f.did) return
    isWaiting = true
    await gate.promise
  }
  const knock = await f.knock(1)
  await until(() => isWaiting)
  await pass(9999)
  expect(f.acceptor.entries()).toHaveLength(1)
  await pass(1)
  gate.resolve()
  await until(() => f.acceptor.entries().length === 0)
  expect(knock.answers).toEqual([])
  await f.stop()
})

test('a topic the hub refuses drops the attempt without an answer', async () => {
  const { serve } = createServedTunnels()
  const f = await setupTunnelHost({ [TUNNEL_PROTOCOL]: { serve } })
  f.world.hub.beforeSubscribe = async ({ subscriberDID }) => {
    if (subscriberDID === f.did) throw new TopicDeniedError()
  }
  const knock = await f.knock(1)
  await f.settled()
  await until(() => f.acceptor.entries().length === 0)
  expect(knock.messages).toEqual([])
  await f.stop()
})

type Barrier = 'accept' | 'topic' | 'check'
const events = {
  commit: { reason: undefined },
  removal: { reason: 'removed' },
  stop: { reason: 'stopped' },
} as const
const barriers: Array<Barrier> = ['accept', 'topic', 'check']
async function hold(barrier: Barrier) {
  const { calls, accept } = heldAccept()
  const tunnels = createServedTunnels()
  const gate = Promise.withResolvers<void>()
  const f = await setupTunnelHost({
    [TUNNEL_PROTOCOL]: { serve: tunnels.serve, ...(barrier === 'accept' ? { accept } : {}) },
  })
  let isHeld = false
  const held = async () => {
    isHeld = true
    await gate.promise
  }
  const knock = await f.knock(1)
  if (barrier === 'accept') await until(() => calls.length === 1)
  if (barrier === 'topic') {
    f.world.hub.beforeSubscribe = async ({ subscriberDID }) => {
      if (subscriberDID === f.did) await held()
    }
    await until(() => isHeld)
  }
  if (barrier === 'check') {
    await until(() => knock.answers.length === 1)
    f.world.at(0).state.beforeRead = held
    await knock.connect()
    await until(() => isHeld)
  }
  return {
    ...f,
    ...tunnels,
    knock,
    calls,
    release: () => {
      f.world.hub.beforeSubscribe = async () => {}
      f.world.at(0).state.beforeRead = async () => {}
      for (const call of calls) call.answer(true)
      gate.resolve()
    },
    releaseIncoming: f.release,
    stop: f.stop,
  }
}

for (const barrier of barriers)
  for (const event of Object.keys(events) as Array<keyof typeof events>)
    test(`a ${event} at the step "${barrier}"`, async () => {
      const f = await hold(barrier)
      if (event === 'commit') await f.world.commit()
      if (event === 'removal') await f.world.commit({ removes: 0 })
      if (event === 'stop') f.acceptor.end({ error: new Error('stopped'), notify: true })
      f.release()
      const goesOn = event === 'commit' && barrier === 'check'
      if (goesOn) await until(() => f.served.length === 1)
      else await until(() => f.acceptor.entries().length === 0)
      await turns(5)
      expect(f.serve).toHaveBeenCalledTimes(goesOn ? 1 : 0)
      expect(f.knock.messages).toHaveLength(barrier === 'check' ? 1 : 0)
      if (event === 'stop' && barrier === 'accept')
        expect(f.calls[0]?.params.signal.aborted).toBe(true)
      await f.stop()
    })

test('an opening that is still read when a commit comes is dropped', async () => {
  const { serve } = createServedTunnels()
  const f = await setupTunnelHost({ [TUNNEL_PROTOCOL]: { serve } })
  const gate = Promise.withResolvers<void>()
  const read = vi.fn(() => gate.promise)
  f.world.at(0).state.beforeRead = read
  const knock = await f.knock(1)
  await until(() => read.mock.calls.length === 1)
  f.world.announce(0, { removed: [], added: [], rejoined: [], rekeyed: [] })
  gate.resolve()
  await f.settled()
  expect(knock.messages).toEqual([])
  expect(f.acceptor.entries()).toEqual([])
  await f.stop()
})

test('a serve that throws or returns something else tells the other side and the rest goes on', async () => {
  const { served, serve } = createServedTunnels()
  const f = await setupTunnelHost({ [TUNNEL_PROTOCOL]: { serve } })
  serve.mockImplementationOnce(() => {
    throw new Error('broken')
  })
  serve.mockImplementationOnce(() => ({}) as never)
  for (let index = 0; index < 2; index++) {
    const transport = await f.open(1).transport
    await expect(transport.read()).rejects.toEqual(closed('peer'))
  }
  const transport = await f.open(1).transport
  await until(() => served.length === 1)
  await transport.dispose()
  await f.stop()
})

test('a server is stopped at once after an error, and an error from it is logged', async () => {
  const { served, serve } = createServedTunnels()
  const f = await setupTunnelHost({ [TUNNEL_PROTOCOL]: { serve } })
  const attempt = f.open(1)
  await attempt.transport
  await until(() => served.length === 1)
  served[0]?.dispose.mockRejectedValue(new Error('failed'))
  attempt.end({ error: new Error('crashed'), notify: true })
  await until(() => served[0]?.dispose.mock.calls.length === 1)
  await until(() => f.acceptor.entries().length === 0)
  await f.stop()
  expect(served[0]?.dispose).toHaveBeenCalledOnce()
})

test('after a clean end the server has 5 s to read', async () => {
  const { served, serve } = createServedTunnels()
  const f = await setupTunnelHost({ [TUNNEL_PROTOCOL]: { serve } })
  for (let index = 0; index < 2; index++) {
    const transport = await f.open(1).transport
    await transport.write('last')
    await transport.dispose()
  }
  await until(() => served.length === 2)
  await turns(5)
  const [reading, idle] = served
  expect(reading?.dispose).not.toHaveBeenCalled()
  expect((await reading?.transport.read())?.value).toBe('last')
  expect((await reading?.transport.read())?.done).toBe(true)
  await until(() => reading?.dispose.mock.calls.length === 1)
  await pass(4999)
  expect(idle?.dispose).not.toHaveBeenCalled()
  await pass(1)
  await until(() => idle?.dispose.mock.calls.length === 1)
  await f.stop()
})

test('a server that ends by itself ends the session', async () => {
  const { served, serve } = createServedTunnels()
  const f = await setupTunnelHost({ [TUNNEL_PROTOCOL]: { serve } })
  const transport = await f.open(1).transport
  await until(() => served.length === 1)
  await served[0]?.transport.dispose()
  expect((await transport.read()).done).toBe(true)
  await until(() => f.acceptor.entries().length === 0)
  expect(served[0]?.dispose).toHaveBeenCalledOnce()
  await f.stop()
})

test('a refresh during accept asks again and the older answer has no effect', async () => {
  const { calls, accept } = heldAccept()
  const { serve } = createServedTunnels()
  const f = await setupTunnelHost({ [TUNNEL_PROTOCOL]: { serve, accept } })
  const knock = await f.knock(1)
  await until(() => calls.length === 1)
  await f.acceptor.refresh()
  calls[0]?.answer(false)
  await until(() => calls.length === 2)
  expect(knock.answers).toEqual([])
  calls[1]?.answer(true)
  await until(() => knock.answers.length === 1)
  expect(kinds(knock.answers)).toEqual(['accepted'])
  await f.stop()
})

test.each([true, false])(
  'a refresh between accept and the answer asks again: %s',
  async (allowed) => {
    const { calls, accept } = heldAccept()
    const { serve } = createServedTunnels()
    const f = await setupTunnelHost({ [TUNNEL_PROTOCOL]: { serve, accept } })
    const gate = Promise.withResolvers<void>()
    const subscribe = vi.fn(() => gate.promise)
    const knock = await f.knock(1)
    await until(() => calls.length === 1)
    f.world.hub.beforeSubscribe = subscribe
    calls[0]?.answer(true)
    await until(() => subscribe.mock.calls.length === 1)
    await f.acceptor.refresh()
    gate.resolve()
    await until(() => calls.length === 2)
    calls[1]?.answer(allowed)
    await until(() => knock.answers.length === 1)
    expect(kinds(knock.answers)).toEqual([allowed ? 'accepted' : 'refused'])
    await f.stop()
  },
)

test.each([true, false])('a refresh before serve asks again: %s', async (allowed) => {
  const { calls, accept } = heldAccept()
  const { served, serve } = createServedTunnels()
  const f = await setupTunnelHost({ [TUNNEL_PROTOCOL]: { serve, accept } })
  const knock = await f.knock(1)
  await until(() => calls.length === 1)
  calls[0]?.answer(true)
  await until(() => knock.answers.length === 1)
  await f.acceptor.refresh()
  const session = await knock.connect()
  await until(() => calls.length === 2)
  calls[1]?.answer(allowed)
  if (allowed) await until(() => served.length === 1)
  else {
    await expect(session.transport.read()).rejects.toEqual(closed('peer'))
    expect(serve).not.toHaveBeenCalled()
  }
  await f.stop()
})

test('a refresh asks once for each member and protocol and ends refused sessions', async () => {
  const { served, serve } = createServedTunnels()
  const allowed = new Set([TUNNEL_PROTOCOL, OTHER])
  const accept = vi.fn<Accept>(async ({ protocol }) => allowed.has(protocol))
  const f = await setupTunnelHost({
    [TUNNEL_PROTOCOL]: { serve, accept },
    [OTHER]: { serve, accept },
  })
  const [first, second, other] = await Promise.all([
    f.open(1).transport,
    f.open(1).transport,
    f.open(1, OTHER).transport,
  ])
  await until(() => served.length === 3)
  accept.mockClear()
  allowed.delete(TUNNEL_PROTOCOL)
  await f.acceptor.refresh()
  expect(accept).toHaveBeenCalledTimes(2)
  await expect(first?.read()).rejects.toEqual(closed('peer'))
  await expect(second?.read()).rejects.toEqual(closed('peer'))
  await other?.write('still here')
  await until(() => f.acceptor.entries().length === 1)
  const refused = await f.knock(1)
  await until(() => refused.answers.length === 1)
  expect(kinds(refused.answers)).toEqual(['refused'])
  allowed.add(TUNNEL_PROTOCOL)
  await f.acceptor.refresh()
  const again = await f.knock(1)
  await until(() => again.answers.length === 1)
  expect(kinds(again.answers)).toEqual(['accepted'])
  await f.stop()
})

test('two refreshes at once take the answer of the later one', async () => {
  const { calls, accept } = heldAccept()
  const { served, serve } = createServedTunnels()
  const f = await setupTunnelHost({ [TUNNEL_PROTOCOL]: { serve, accept } })
  const attempt = f.open(1)
  await until(() => calls.length === 1)
  calls[0]?.answer(true)
  await attempt.transport
  await until(() => served.length === 1)
  const settled = vi.fn()
  const first = f.acceptor.refresh().then(settled)
  const second = f.acceptor.refresh()
  await until(() => calls.length === 3)
  calls[1]?.answer(false)
  await turns(5)
  expect(settled).not.toHaveBeenCalled()
  calls[2]?.answer(true)
  await Promise.all([first, second])
  expect(attempt.session()).toBeDefined()
  expect(f.acceptor.entries()).toHaveLength(1)
  const third = f.acceptor.refresh()
  const fourth = f.acceptor.refresh()
  await until(() => calls.length === 5)
  calls[4]?.answer(false)
  await fourth
  await third
  expect(served[0]?.dispose).toHaveBeenCalledOnce()
  calls[3]?.answer(true)
  await f.stop()
})

test('a member that fills its share does not stop another one', async () => {
  const { served, serve } = createServedTunnels()
  const accept: Accept = ({ memberDID }) =>
    memberDID === f.world.at(1).did ? new Promise(() => {}) : Promise.resolve(true)
  const f = await setupTunnelHost({ [TUNNEL_PROTOCOL]: { serve, accept } }, { size: 2 })
  for (let index = 0; index < 30; index++) void f.knock(1)
  await turns(10)
  await f.open(2).transport
  await until(() => served.length === 1)
  expect(served[0]?.memberDID).toBe(f.world.at(2).did)
  f.acceptor.end({ error: new Error('stopped'), notify: false })
})

test('fifty-two openings at once get through while accept takes a second', async () => {
  const { served, serve } = createServedTunnels()
  const accept: Accept = () => new Promise((resolve) => setTimeout(resolve, 1000, true))
  const f = await setupTunnelHost({ [TUNNEL_PROTOCOL]: { serve, accept } }, { size: 13 })
  const attempts = Array.from({ length: 52 }, (_, index) => f.open((index % 13) + 1))
  let isOpen = false
  void Promise.all(attempts.map((attempt) => attempt.transport)).then(() => {
    isOpen = true
  })
  for (let step = 0; step < 80 && !isOpen; step++) {
    await turns(20)
    await pass(250)
  }
  expect(isOpen).toBe(true)
  await until(() => served.length === 52)
  await f.stop()
}, 120_000)
