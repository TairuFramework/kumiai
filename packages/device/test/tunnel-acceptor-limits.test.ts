import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import type { DeviceProtocols } from '../src/device-types.js'
import type { TunnelAcceptParams } from '../src/tunnel-types.js'
import { createServedTunnels, type KnockAnswer, setupTunnelHost } from './fixtures/tunnel-host.js'
import { TUNNEL_PROTOCOL } from './fixtures/tunnel-keys.js'
import { setupTunnelManagers } from './fixtures/tunnel-managers.js'
import { pass, turns, until, useFakeClock } from './fixtures/turns.js'

beforeEach(() => useFakeClock())
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

type Accept = (params: TunnelAcceptParams<DeviceProtocols>) => Promise<boolean>
type Host = Awaited<ReturnType<typeof setupTunnelHost>>
const kinds = (answers: Array<KnockAnswer>) =>
  answers.map((answer) => ('reason' in answer ? answer.reason : 'accepted'))

function switchedAccept() {
  const held: Array<(value: boolean) => void> = []
  const state = { isHeld: false, isAllowed: true }
  const accept = vi.fn<Accept>(() =>
    state.isHeld ? new Promise((resolve) => held.push(resolve)) : Promise.resolve(state.isAllowed),
  )
  return { state, held, accept }
}

async function openServed(f: Host, served: ReturnType<typeof createServedTunnels>['served']) {
  const transport = await f.open(1).transport
  await until(() => served.length === 1)
  const echo = async () => {
    await transport.write('still here')
    return (await served[0]?.transport.read())?.value
  }
  return { transport, echo }
}

test('a refresh asks for an open session while the places of the member are full', async () => {
  const { served, serve } = createServedTunnels()
  const { state, held, accept } = switchedAccept()
  const f = await setupTunnelHost({ [TUNNEL_PROTOCOL]: { serve, accept } })
  const { echo } = await openServed(f, served)
  state.isHeld = true
  for (let index = 0; index < 4; index++) {
    await f.knock(1)
    await f.settled()
  }
  await until(() => held.length === 4)
  state.isHeld = false
  accept.mockClear()
  await f.acceptor.refresh()
  expect(accept).toHaveBeenCalledOnce()
  expect(await echo()).toBe('still here')
  for (const answer of held) answer(false)
  await f.stop()
})

test('a refresh asks for an open session while the places of the device are full', async () => {
  const { served, serve } = createServedTunnels()
  const { accept } = switchedAccept()
  const f = await setupTunnelHost({ [TUNNEL_PROTOCOL]: { serve, accept } })
  const { echo } = await openServed(f, served)
  const { accepts } = f.world.at(0).slots
  const places = Array.from({ length: 64 }, () => accepts.tryTake())
  accept.mockClear()
  await f.acceptor.refresh()
  expect(accept).toHaveBeenCalledOnce()
  expect(await echo()).toBe('still here')
  const knock = await f.knock(1)
  await until(() => knock.answers.length === 1)
  expect(kinds(knock.answers)).toEqual(['busy'])
  for (const place of places) place?.()
  await f.stop()
})

test('a session that starts after a refresh is asked for without a place', async () => {
  const { served, serve } = createServedTunnels()
  const { accept } = switchedAccept()
  const f = await setupTunnelHost({ [TUNNEL_PROTOCOL]: { serve, accept } })
  const knock = await f.knock(1)
  await until(() => knock.answers.length === 1)
  await f.acceptor.refresh()
  const { accepts } = f.world.at(0).slots
  const places = Array.from({ length: 64 }, () => accepts.tryTake())
  await knock.connect()
  await until(() => served.length === 1)
  expect(accept).toHaveBeenCalledTimes(2)
  for (const place of places) place?.()
  await f.stop()
})

test('a check of an earlier refresh that never settles counts as refused', async () => {
  const { served, serve } = createServedTunnels()
  const { state, held, accept } = switchedAccept()
  const f = await setupTunnelHost({ [TUNNEL_PROTOCOL]: { serve, accept } })
  const { transport } = await openServed(f, served)
  const read = transport.read().catch((error: unknown) => error)
  state.isHeld = true
  accept.mockClear()
  void f.acceptor.refresh()
  await until(() => held.length === 1)
  expect(accept.mock.calls[0]?.[0].signal.aborted).toBe(false)
  const refreshed = f.acceptor.refresh()
  await pass(4900)
  expect(f.acceptor.entries()).toHaveLength(1)
  await pass(200)
  await refreshed
  expect(accept).toHaveBeenCalledOnce()
  expect(accept.mock.calls[0]?.[0].signal.aborted).toBe(true)
  expect(await read).toMatchObject({ name: 'TunnelClosedError', reason: 'peer' })
  held[0]?.(true)
  state.isHeld = false
  await turns(5)
  const knock = await f.knock(1)
  await until(() => knock.answers.length === 1)
  expect(kinds(knock.answers)).toEqual(['accepted'])
  await f.stop()
})

test('refreshes that overlap keep an allowed session when accept obeys its signal', async () => {
  const { served, serve } = createServedTunnels()
  const accept = vi.fn<Accept>(async ({ signal }) => {
    await turns(3)
    signal.throwIfAborted()
    return true
  })
  const f = await setupTunnelHost({ [TUNNEL_PROTOCOL]: { serve, accept } })
  const { echo } = await openServed(f, served)
  accept.mockClear()
  const refreshes = [f.acceptor.refresh()]
  await until(() => accept.mock.calls.length === 1)
  refreshes.push(f.acceptor.refresh(), f.acceptor.refresh())
  await Promise.all(refreshes)
  expect(accept).toHaveBeenCalledTimes(2)
  expect(await echo()).toBe('still here')
  await f.stop()
})

test('attempts and sessions of one member and protocol share the check of a refresh', async () => {
  const { served, serve } = createServedTunnels()
  const { state, held, accept } = switchedAccept()
  const f = await setupTunnelHost({ [TUNNEL_PROTOCOL]: { serve, accept } })
  const { echo } = await openServed(f, served)
  const gate = Promise.withResolvers<void>()
  let waiting = 0
  f.world.hub.beforeSubscribe = async ({ subscriberDID }) => {
    if (subscriberDID !== f.did) return
    waiting++
    await gate.promise
  }
  const knocks = [await f.knock(1), await f.knock(1)]
  await until(() => waiting === 2)
  state.isHeld = true
  accept.mockClear()
  const refreshed = f.acceptor.refresh()
  gate.resolve()
  await turns(20)
  expect(accept).toHaveBeenCalledOnce()
  held[0]?.(true)
  await refreshed
  await until(() => knocks.every((knock) => knock.answers.length === 1))
  expect(kinds(knocks.flatMap((knock) => knock.answers))).toEqual(['accepted', 'accepted'])
  expect(accept).toHaveBeenCalledOnce()
  expect(await echo()).toBe('still here')
  await f.stop()
})

test('a stop aborts the check of a refresh', async () => {
  const { served, serve } = createServedTunnels()
  const { state, held, accept } = switchedAccept()
  const f = await setupTunnelHost({ [TUNNEL_PROTOCOL]: { serve, accept } })
  await openServed(f, served)
  state.isHeld = true
  accept.mockClear()
  const refreshed = f.acceptor.refresh()
  await until(() => held.length === 1)
  f.acceptor.end({ error: new Error('stopped'), notify: false })
  await refreshed
  expect(accept.mock.calls[0]?.[0].signal.aborted).toBe(true)
  held[0]?.(true)
  await f.stop()
})

test('one member gets 8 access calls of the device', async () => {
  const { serve } = createServedTunnels()
  const { state, held, accept } = switchedAccept()
  state.isHeld = true
  const names = ['first', 'second', 'third']
  const f = await setupTunnelHost(
    Object.fromEntries(names.map((name) => [name, { serve, accept }])),
    { size: 2 },
  )
  for (const name of ['first', 'second'])
    for (let index = 0; index < 4; index++) {
      await f.knock(1, name)
      await f.settled()
      await pass(500)
    }
  await until(() => held.length === 8)
  await pass(500)
  const ninth = await f.knock(1, 'third')
  await until(() => ninth.answers.length === 1)
  expect(kinds(ninth.answers)).toEqual(['busy'])
  expect(accept).toHaveBeenCalledTimes(8)
  await f.knock(2, 'third')
  await until(() => held.length === 9)
  for (const answer of held) answer(false)
  await turns(5)
  expect(f.world.at(0).slots.memberAccepts.size()).toBe(0)
  await f.stop()
})

test('one member that opens and closes makes a device send few requests', async () => {
  const { serve } = createServedTunnels()
  const f = await setupTunnelHost({ [TUNNEL_PROTOCOL]: { serve } }, { size: 2 })
  const requests = () =>
    (['publish', 'subscribe', 'unsubscribe'] as const).reduce(
      (total, kind) => total + f.world.hub.count(kind, f.did),
      0,
    )
  const round = async () => {
    for (let index = 0; index < 5; index++) {
      const knock = await f.knock(1)
      await f.settled()
      await turns(5)
      if (knock.answers.length > 0) (await knock.connect()).close({ kind: 'clean' })
      await turns(10)
      await knock.release()
    }
    await pass(1000)
  }
  await round()
  const before = requests()
  for (let second = 0; second < 10; second++) await round()
  expect((requests() - before) / 10).toBeLessThanOrEqual(4)
  const other = await f.knock(2)
  await until(() => other.answers.length === 1)
  await f.stop()
}, 60_000)

test('four commits while answers are lost do not make the member busy', async () => {
  const f = await setupTunnelManagers()
  const host = f.world.at(0).did
  let isLost = true
  let answers = 0
  f.world.hub.route = (message) => {
    if (message.senderDID !== host) return [message]
    answers++
    return isLost ? [] : [message]
  }
  const opening = f.open()
  void opening.catch(() => {})
  for (let index = 1; index <= 4; index++) {
    for (let step = 0; step < 90 && answers < index; step++) await pass(100)
    expect(answers).toBe(index)
    isLost = index < 4
    await f.world.commit()
  }
  let isDone = false
  void opening
    .finally(() => {
      isDone = true
    })
    .catch(() => {})
  for (let step = 0; step < 90 && !isDone; step++) await pass(100)
  const transport = await opening
  await transport.write('here' as never)
  await until(() => f.served.length === 1)
  expect((await f.served[0]?.transport.read())?.value).toBe('here')
  await f.stop()
}, 60_000)

test('only waiting attempts of an older epoch give up their places', async () => {
  const { served, serve } = createServedTunnels()
  const f = await setupTunnelHost({ [TUNNEL_PROTOCOL]: { serve } }, { size: 2 })
  const { echo } = await openServed(f, served)
  const knock = async () => {
    await pass(1000)
    const next = await f.knock(1)
    await until(() => next.answers.length === 1)
    return kinds(next.answers)[0]
  }
  for (let index = 0; index < 3; index++) expect(await knock()).toBe('accepted')
  expect(await knock()).toBe('busy')
  await f.world.commit()
  await f.listen()
  for (let index = 0; index < 3; index++) expect(await knock()).toBe('accepted')
  await until(() => f.acceptor.entries().length === 4)
  expect(await knock()).toBe('busy')
  expect(await echo()).toBe('still here')
  await f.stop()
})

test('a waiting attempt keeps its place when another protocol is full', async () => {
  const { serve } = createServedTunnels()
  const names = ['first', 'second']
  const f = await setupTunnelHost(Object.fromEntries(names.map((name) => [name, { serve }])), {
    size: 2,
  })
  const knock = async (name: string) => {
    await pass(1000)
    const next = await f.knock(1, name)
    await until(() => next.answers.length === 1)
    return { next, kind: kinds(next.answers)[0] }
  }
  const waiting = await knock('first')
  await f.world.commit()
  await f.listen()
  for (let index = 0; index < 4; index++) expect((await knock('second')).kind).toBe('accepted')
  expect((await knock('second')).kind).toBe('busy')
  await waiting.next.connect()
  await until(() => serve.mock.calls.length === 1)
  await f.stop()
})
