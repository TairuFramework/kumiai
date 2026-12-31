import { TopicDeniedError } from '@kumiai/hub-protocol'
import { getScheduler } from '@sozai/runtime'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import { GroupForgottenError, HubChangingError, HubUnavailableError } from '../src/errors.js'
import { checkTunnelDefinitions } from '../src/tunnels.js'
import { TUNNEL_PROTOCOL } from './fixtures/tunnel-keys.js'
import { setupTunnelManagers } from './fixtures/tunnel-managers.js'
import { pass, turns, until, useFakeClock } from './fixtures/turns.js'

beforeEach(() => useFakeClock())
afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const closed = (detail: string) => expect.objectContaining({ name: 'TunnelClosedError', detail })
const outcome = (work: Promise<unknown>) =>
  work.then(
    () => 'done',
    (error: unknown) => error,
  )

const isInvalid = (reason: string) => expect.objectContaining({ reason, category: 'invalid' })

test.each([
  ['device/files', 'PROTOCOL_RESERVED'],
  ['kumiai/files', 'PROTOCOL_RESERVED'],
  ['', 'TUNNEL_DEFINITION_INVALID'],
  ['x'.repeat(257), 'TUNNEL_DEFINITION_INVALID'],
  ['é'.repeat(129), 'TUNNEL_DEFINITION_INVALID'],
])('the tunnel name "%s" is refused with %s', (name, reason) => {
  expect(() => checkTunnelDefinitions({ [name]: {} })).toThrow(isInvalid(reason))
})

test.each([999, 86_400_001, 1000.5, Number.NaN, Number.POSITIVE_INFINITY])(
  'the idle time %s is refused',
  (idleTimeoutMs) => {
    expect(() => checkTunnelDefinitions({ files: { idleTimeoutMs } })).toThrow(
      isInvalid('TUNNEL_DEFINITION_INVALID'),
    )
  },
)

test('names and idle times at the limits are taken', () => {
  checkTunnelDefinitions({
    ['é'.repeat(128)]: { idleTimeoutMs: 1000 },
    files: { idleTimeoutMs: 86_400_000 },
  })
})

test('a group that serves nothing makes no request', async () => {
  const f = await setupTunnelManagers({ host: { [TUNNEL_PROTOCOL]: {} } })
  await f.world.rotate()
  await pass(60_000)
  expect(f.world.hub.requests).toEqual([])
  await f.stop()
})

test('the incoming topic waits for the hub and for the log', async () => {
  const f = await setupTunnelManagers({ start: false })
  const { link, did } = f.world.at(0)
  f.node(0).settled()
  await turns(20)
  f.node(0).attach(link)
  await turns(20)
  expect(f.world.hub.topics(did)).toEqual([])
  f.node(0).settled()
  await f.listening()
  await f.stop()
})

test('a hundred commits leave one incoming topic', async () => {
  const f = await setupTunnelManagers()
  const { did } = f.world.at(0)
  const [before] = f.world.hub.topics(did)
  for (let index = 0; index < 100; index++) {
    await f.world.rotate()
    if (index % 10 === 0) await turns(5)
  }
  await turns(50)
  await f.listening()
  expect(f.world.hub.topics(did)).not.toEqual([before])
  expect(f.world.hub.held()).toBe(2)
  await f.stop()
}, 60_000)

test('the new incoming topic is open before the old one is released', async () => {
  const f = await setupTunnelManagers()
  const { did } = f.world.at(0)
  const gate = Promise.withResolvers<void>()
  const subscribe = vi.fn(() => gate.promise)
  f.world.hub.beforeSubscribe = subscribe
  const [before] = f.world.hub.topics(did)
  await f.world.rotate()
  await until(() => subscribe.mock.calls.length === 1)
  expect(f.world.hub.topics(did)).toEqual([before])
  gate.resolve()
  await until(() => f.world.hub.count('unsubscribe', did) === 1)
  await turns(3)
  expect(f.world.hub.topics(did)).toHaveLength(1)
  expect(f.world.hub.topics(did)).not.toEqual([before])
  await f.stop()
})

test('a commit replaces an incoming topic that is still being opened', async () => {
  const f = await setupTunnelManagers()
  const { did } = f.world.at(0)
  const gate = Promise.withResolvers<void>()
  const subscribe = vi.fn(() => gate.promise)
  f.world.hub.beforeSubscribe = subscribe
  await f.world.rotate()
  await until(() => subscribe.mock.calls.length === 1)
  await f.world.rotate()
  await until(() => subscribe.mock.calls.length === 2)
  gate.resolve()
  await turns(50)
  expect(f.world.hub.topics(did)).toHaveLength(1)
  expect(f.world.hub.held()).toBe(2)
  await f.stop()
})

test('an incoming topic of an older epoch that opens late does not replace the newer one', async () => {
  const f = await setupTunnelManagers()
  const { did } = f.world.at(0)
  const gates: Array<PromiseWithResolvers<void>> = []
  const topicIDs: Array<string> = []
  f.world.hub.beforeSubscribe = ({ topicID }) => {
    const gate = Promise.withResolvers<void>()
    topicIDs.push(topicID)
    gates.push(gate)
    return gate.promise
  }
  for (const count of [1, 2]) {
    await f.world.rotate()
    await until(() => gates.length === count)
  }
  gates[1]?.resolve()
  await turns(10)
  gates[0]?.resolve()
  await turns(10)
  expect(f.world.hub.topics(did)).toEqual([topicIDs[1]])
  await f.stop()
})

test('a refused incoming topic is tried again and warned about once', async () => {
  const f = await setupTunnelManagers({ start: false })
  const { link, did } = f.world.at(0)
  const refuse = vi.fn(async () => {
    throw new TopicDeniedError()
  })
  f.world.hub.beforeSubscribe = refuse
  f.node(0).attach(link)
  f.node(0).settled()
  await until(() => refuse.mock.calls.length === 1)
  let calls = 1
  for (const delay of [250, 500, 1000, 2000, 4000, 8000, 16_000, 30_000, 30_000]) {
    await turns(5)
    await pass(delay - 1)
    expect(refuse).toHaveBeenCalledTimes(calls)
    await pass(1)
    calls++
    await until(() => refuse.mock.calls.length === calls)
  }
  expect(f.warn).toHaveBeenCalledOnce()
  f.world.hub.beforeSubscribe = async () => {}
  await turns(5)
  await pass(30_000)
  await until(() => f.world.hub.topics(did).length === 1)
  await f.stop()
})

test('an incoming topic whose receiver ends is opened again and sessions go on', async () => {
  const f = await setupTunnelManagers()
  const { did } = f.world.at(0)
  const transport = await f.open()
  await until(() => f.served.length === 1)
  const error = new TopicDeniedError()
  const [topicID] = f.world.hub.topics(did)
  if (topicID == null) throw new Error('Missing topic')
  f.world.hub.fire({ type: 'subscriptionFailed', topicID, error })
  await until(() => !f.world.hub.topics(did).includes(topicID))
  await turns(5)
  await pass(250)
  await until(() => f.world.hub.topics(did).includes(topicID))
  await transport.write('still here' as never)
  expect((await f.served[0]?.transport.read())?.value).toBe('still here')
  await f.stop()
})

test('open names what is missing', async () => {
  const local = await setupTunnelManagers({ hasHub: false })
  await expect(local.open()).rejects.toMatchObject({
    name: 'NoHubError',
    message: 'A tunnel needs a group with a hub',
  })
  await local.stop()
  const f = await setupTunnelManagers()
  const { did: memberDID } = f.world.at(0)
  for (const protocol of ['unknown', 'toString'])
    await expect(f.node(1).open({ protocol, memberDID })).rejects.toMatchObject({
      reason: 'TUNNEL_PROTOCOL_UNKNOWN',
      message: expect.stringContaining(protocol),
    })
  const reason = new Error('aborted')
  await expect(f.open(1, AbortSignal.abort(reason))).rejects.toBe(reason)
  f.node(1).state.isMoving = true
  await expect(f.open()).rejects.toBeInstanceOf(HubChangingError)
  await f.stop()
  for (const refusal of [new HubChangingError('tunnels'), new GroupForgottenError()]) {
    f.node(1).state.refusal = refusal
    await expect(f.open()).rejects.toBe(refusal)
  }
})

test('a group that moves gives up its incoming topic and keeps its sessions', async () => {
  const f = await setupTunnelManagers()
  const { did } = f.world.at(0)
  const transport = await f.open()
  await until(() => f.served.length === 1)
  f.node(0).state.isMoving = true
  f.node(0).moving()
  await turns(5)
  expect(f.world.hub.topics(did)).toHaveLength(1)
  await transport.write('still here' as never)
  expect((await f.served[0]?.transport.read())?.value).toBe('still here')
  await f.world.rotate()
  await turns(20)
  expect(f.world.hub.topics(did)).toHaveLength(1)
  await f.stop()
})

const none = { removed: [], added: [], rejoined: [], rekeyed: [] }
test.each([
  { name: 'removed', changes: { ...none, removed: [1] } },
  { name: 'rejoined', changes: { ...none, rejoined: [1] } },
  { name: 'rekeyed', changes: { ...none, rekeyed: [1] } },
  { name: 'unknown', changes: null },
])('sessions with a leaf that is $name end without a message', async ({ changes }) => {
  const f = await setupTunnelManagers()
  await f.open()
  await until(() => f.served.length === 1)
  await turns(5)
  const { length } = f.world.hub.published
  const read = outcome(f.served[0]?.transport.read() ?? Promise.resolve())
  f.world.announce(0, changes)
  expect(await read).toEqual(closed('removed'))
  await turns(5)
  expect(f.world.hub.published).toHaveLength(length)
  await f.stop()
})

test('sessions stay open when other leaves change', async () => {
  const f = await setupTunnelManagers()
  const transport = await f.open()
  await until(() => f.served.length === 1)
  await f.world.commit()
  await transport.write('still here' as never)
  expect((await f.served[0]?.transport.read())?.value).toBe('still here')
  await f.stop()
})

test('a displaced handle ends attempts and sessions and keeps the incoming topic', async () => {
  const f = await setupTunnelManagers()
  const transport = await f.open()
  await until(() => f.served.length === 1)
  const { did } = f.world.at(0)
  const [topicID] = f.world.hub.topics(did)
  const subscriptions = f.world.hub.count('subscribe', did)
  const read = outcome(transport.read())
  const readServed = outcome(f.served[0]?.transport.read() ?? Promise.resolve())
  f.node(0).displaced()
  f.node(1).displaced()
  expect(await read).toEqual(closed('removed'))
  expect(await readServed).toEqual(closed('removed'))
  await turns(10)
  expect(f.world.hub.topics(did)).toEqual([topicID])
  expect(f.world.hub.count('subscribe', did)).toBe(subscriptions)
  await (await f.open()).write('again' as never)
  await until(() => f.served.length === 2)
  expect((await f.served[1]?.transport.read())?.value).toBe('again')
  await f.stop()
})

test('a displaced handle also ends an attempt that has no peer yet', async () => {
  const f = await setupTunnelManagers()
  const gate = Promise.withResolvers<void>()
  f.world.at(1).state.beforeRead = () => gate.promise
  const opening = outcome(f.open())
  await turns(3)
  f.node(1).displaced()
  expect(await opening).toEqual(closed('removed'))
  gate.resolve()
  await f.stop()
})

test('sessions are checked once a minute', async () => {
  const f = await setupTunnelManagers()
  const transport = await f.open()
  await until(() => f.served.length === 1)
  const reads = vi.fn(async () => {})
  f.world.at(0).state.beforeRead = reads
  for (let minute = 1; minute <= 2; minute++) {
    for (let step = 0; step < 3; step++) {
      await pass(20_000)
      await transport.write(step as never)
      await f.served[0]?.transport.read()
    }
    await until(() => reads.mock.calls.length === minute)
  }
  const cause = new Error('the capability cannot be read')
  f.world.at(0).state.beforeRead = async () => {
    throw cause
  }
  const read = outcome(transport.read())
  for (let step = 0; step < 3; step++) {
    await pass(20_000)
    void outcome(transport.write(step as never))
    await turns(5)
  }
  expect(await read).toEqual(closed('peer'))
  await until(() => f.served[0]?.dispose.mock.calls.length === 1)
  f.world.at(0).state.beforeRead = async () => {}
  await f.stop()
})

test('a session that is accepted during a check is checked too', async () => {
  const other = 'test/other'
  const f = await setupTunnelManagers({ member: { [TUNNEL_PROTOCOL]: {}, [other]: {} } })
  const { did: memberDID, state } = f.world.at(0)
  await outcome(f.node(1).open({ protocol: other, memberDID }))
  await pass(59_990)
  const gate = Promise.withResolvers<void>()
  const held = vi.fn(() => gate.promise)
  state.beforeRead = held
  const opening = f.open()
  await until(() => held.mock.calls.length === 1)
  await pass(20)
  state.beforeRead = async () => {}
  gate.resolve()
  const transport = await opening
  await until(() => f.served.length === 1)
  const reads = vi.fn(async () => {})
  state.beforeRead = reads
  for (let minute = 1; minute <= 2; minute++) {
    for (let step = 0; step < 3; step++) {
      await pass(20_000)
      await transport.write(step as never)
      await f.served[0]?.transport.read()
    }
    await until(() => reads.mock.calls.length === minute)
  }
  await f.stop()
})

test('a check that finds the member gone ends the session', async () => {
  const f = await setupTunnelManagers()
  await f.open()
  await until(() => f.served.length === 1)
  const read = outcome(f.served[0]?.transport.read() ?? Promise.resolve())
  f.world.at(0).listeners.clear()
  await f.world.commit({ removes: 0 })
  for (let step = 0; step < 3; step++) {
    await pass(20_000)
    void outcome(f.served[0]?.transport.write(step) ?? Promise.resolve())
    await turns(5)
  }
  expect(await read).toEqual(closed('removed'))
  await f.stop()
})

test('a stop ends sessions with the reason and tells the other side', async () => {
  const f = await setupTunnelManagers()
  const transport = await f.open()
  await until(() => f.served.length === 1)
  const read = outcome(transport.read())
  const readServed = outcome(f.served[0]?.transport.read() ?? Promise.resolve())
  const error = new Error('forgotten')
  await f.node(1).close(error)
  expect(await read).toMatchObject({ name: 'TunnelClosedError', detail: 'stopped', cause: error })
  expect(await readServed).toEqual(closed('peer'))
  await f.stop()
})

test('a move of the group ends sessions with the reason hub', async () => {
  const f = await setupTunnelManagers()
  const transport = await f.open()
  const read = outcome(transport.read())
  f.node(1).state.refusal = new HubChangingError('tunnels')
  const cause = new HubUnavailableError('hub', { interrupted: true })
  await f.node(1).close(cause)
  expect(await read).toMatchObject({ name: 'TunnelClosedError', detail: 'hub', cause })
  await f.stop()
})

test('a stop rejects a pending call like a new one', async () => {
  const f = await setupTunnelManagers({ host: { [TUNNEL_PROTOCOL]: {} } })
  const opening = outcome(f.open())
  await until(() => f.world.hub.published.length === 1)
  const refusal = new GroupForgottenError()
  f.node(1).state.refusal = refusal
  await f.node(1).close(new GroupForgottenError({ interrupted: true }))
  expect(await opening).toBe(refusal)
  await f.stop()
})

test('a stop waits at most 2 s for a hub that does not answer', async () => {
  const f = await setupTunnelManagers()
  await f.open()
  await until(() => f.served.length === 1)
  await turns(5)
  f.world.hub.beforePublish = () => new Promise(() => {})
  f.world.hub.beforeUnsubscribe = () => new Promise(() => {})
  const settled = vi.fn()
  void f.node(0).close(new Error('stopped')).then(settled)
  await pass(1999)
  expect(settled).not.toHaveBeenCalled()
  await pass(1)
  expect(settled).toHaveBeenCalledOnce()
  await f.node(0).drained()
  void f.node(1).close(new Error('stopped'))
  await turns(3)
  await pass(2000)
  await f.node(1).drained()
  expect(vi.getTimerCount()).toBe(0)
})

test('drained waits for accept and for the servers', async () => {
  const answer = Promise.withResolvers<boolean>()
  const stopped = Promise.withResolvers<void>()
  const accept = vi.fn(() => answer.promise)
  const dispose = vi.fn(() => stopped.promise)
  const f = await setupTunnelManagers({
    host: { [TUNNEL_PROTOCOL]: { serve: () => ({ dispose }) }, slow: { accept, serve: vi.fn() } },
    member: { [TUNNEL_PROTOCOL]: {}, slow: {} },
  })
  await f.listening()
  const { did: memberDID } = f.world.at(0)
  await f.open()
  void outcome(f.node(1).open({ protocol: 'slow', memberDID }))
  await until(() => accept.mock.calls.length === 1)
  await turns(10)
  const drained = vi.fn()
  await f.node(0).close(new Error('stopped'))
  void f.node(0).drained().then(drained)
  await turns(5)
  expect(dispose).toHaveBeenCalledOnce()
  answer.resolve(true)
  await turns(5)
  expect(drained).not.toHaveBeenCalled()
  stopped.resolve()
  await until(() => drained.mock.calls.length === 1)
  await f.stop()
})

test('a manager that was closed before its hub came ignores it', async () => {
  const f = await setupTunnelManagers({ start: false })
  await f.node(0).close(new Error('stopped'))
  const on = vi.fn(() => () => {})
  f.node(0).attach({ ...f.world.at(0).link, events: { on } } as never)
  f.node(0).settled()
  expect(on).not.toHaveBeenCalled()
  await f.world.rotate()
  await turns(20)
  expect(f.world.hub.requests).toEqual([])
  await f.stop()
})

test('without a connection a stop sends nothing', async () => {
  const f = await setupTunnelManagers()
  await f.open()
  await until(() => f.served.length === 1)
  await turns(5)
  f.world.hub.fire({ type: 'reconnecting' } as never)
  const { length } = f.world.hub.published
  await f.stop()
  expect(f.world.hub.published).toHaveLength(length)
})

test('the check of tunnel members is work of the given scheduler until the group stops', async () => {
  const f = await setupTunnelManagers()
  await f.open()
  const scheduler = getScheduler(f.world.at(1).context.runtime)
  expect(scheduler.pending()).toMatchObject([{ name: 'tunnel peer check', kind: 'alarm' }])
  await f.stop()
  expect(scheduler.pending()).toEqual([])
})
