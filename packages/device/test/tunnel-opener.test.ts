import { AuthorizationDeniedError, TopicDeniedError } from '@kumiai/hub-protocol'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import type { TunnelOpenAttempt } from '../src/tunnel-opener.js'
import { openTunnelAttempt } from '../src/tunnel-opener.js'
import { TUNNEL_PROTOCOL } from './fixtures/tunnel-keys.js'
import { listenForTunnels } from './fixtures/tunnel-listener.js'
import { createTunnelWorld } from './fixtures/tunnel-world.js'
import { pass, turns, until, useFakeClock } from './fixtures/turns.js'

beforeEach(() => useFakeClock())
afterEach(() => {
  vi.useRealTimers()
})

type OpenParams = { memberDID?: string; signal?: AbortSignal; caughtUp?: Promise<void> }
type Result = { value?: Awaited<TunnelOpenAttempt['transport']>; error?: unknown }

async function setup(size = 1) {
  const world = await createTunnelWorld({ size })
  const alice = world.at(0)
  const bob = world.at(1)
  const listener = await listenForTunnels(world, 1)
  const open = (params: OpenParams = {}) => {
    const attempt = openTunnelAttempt({
      context: alice.context,
      memberDID: bob.did,
      protocol: TUNNEL_PROTOCOL,
      caughtUp: Promise.resolve(),
      ...params,
    })
    alice.listeners.add(attempt)
    const result: Result = {}
    void attempt.transport.then(
      (value) => {
        result.value = value
      },
      (error) => {
        result.error = error
      },
    )
    return { attempt, result }
  }
  const sentTo = (topicID?: string) =>
    world.hub.published.filter(
      (params) => params.senderDID === alice.did && params.topicID === topicID,
    )
  const openings = () => listener.messages.map((message) => message.payload)
  const request = async (index = 0) => {
    await until(() => listener.received.length > index)
    const entry = listener.received[index]
    if (entry == null) throw new Error('Missing request')
    return entry
  }
  const expectReleased = async () => {
    await listener.close()
    await turns(3)
    expect(world.hub.held()).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
    for (let index = 0; index < 8; index++) expect(alice.slots.outgoing.tryTake()).not.toBeNull()
  }
  return { world, alice, bob, listener, open, sentTo, openings, request, expectReleased }
}
type Fixture = Awaited<ReturnType<typeof setup>>
const closed = (reason: string) => expect.objectContaining({ name: 'TunnelClosedError', reason })

test('an accepted opening gives a transport and frees its place', async () => {
  const f = await setup()
  const { attempt, result } = f.open()
  const { accept } = await f.request()
  const { session } = await accept()
  const transport = await attempt.transport
  expect([
    f.world.hub.count('subscribe', f.alice.did),
    f.world.hub.count('unsubscribe', f.alice.did),
    f.world.hub.count('publish', f.alice.did),
  ]).toEqual([2, 1, 2])
  await transport.write('hello')
  expect((await session.transport.read()).value).toBe('hello')
  await session.transport.write('hi')
  expect((await transport.read()).value).toBe('hi')
  await transport.dispose()
  await attempt.finished
  expect(result.error).toBeUndefined()
  await f.expectReleased()
})

test.each(['refused', 'busy', 'unsupported'] as const)('a refusal rejects: %s', async (reason) => {
  const f = await setup()
  const { attempt } = f.open()
  await (await f.request()).refuse(reason)
  await expect(attempt.transport).rejects.toMatchObject({ name: 'TunnelRefusedError', reason })
  await attempt.finished
  await f.expectReleased()
})

test('only another current member can be reached, and nothing is sent before', async () => {
  const f = await setup()
  const before = f.world.hub.requests.length
  for (const memberDID of [f.alice.did, 'did:key:unknown', 'nobody']) {
    const { attempt } = f.open({ memberDID })
    await expect(attempt.transport).rejects.toMatchObject({ name: 'TunnelMemberError', memberDID })
    await attempt.finished
  }
  expect(f.world.hub.requests).toHaveLength(before)
  await f.expectReleased()
})

test('the time for an answer starts when the hub took the opening, which is repeated', async () => {
  const f = await setup()
  const gate = Promise.withResolvers<void>()
  f.world.hub.beforePublish = () => gate.promise
  const { attempt, result } = f.open()
  await until(() => f.world.hub.published.length === 1)
  await pass(5000)
  expect(f.world.hub.published).toHaveLength(1)
  f.world.hub.beforePublish = async () => {}
  gate.resolve()
  await pass(9999)
  expect(result.error).toBeUndefined()
  const messages = f.openings()
  expect(messages).toHaveLength(6)
  for (const message of messages) expect(message).toEqual(messages[0])
  await pass(1)
  expect(result.error).toMatchObject({ name: 'TunnelTimeoutError' })
  await attempt.finished
  await f.expectReleased()
})

test('an attempt ends after 30 s with the last error of the hub', async () => {
  const f = await setup()
  const cause = new Error('connection lost')
  f.world.hub.beforePublish = async () => {
    throw cause
  }
  const { attempt, result } = f.open()
  await until(() => f.world.hub.published.length === 1)
  await pass(29_999)
  expect(result.error).toBeUndefined()
  expect(f.world.hub.published).toHaveLength(15)
  await pass(1)
  expect(result.error).toMatchObject({ name: 'TunnelTimeoutError', cause })
  await attempt.finished
  await f.expectReleased()
})

test('an attempt waits at most 30 s for the log of its group', async () => {
  const f = await setup()
  const before = f.world.hub.requests.length
  const { attempt, result } = f.open({ caughtUp: new Promise(() => {}) })
  await pass(29_999)
  expect(result.error).toBeUndefined()
  await pass(1)
  expect(result.error).toMatchObject({ name: 'TunnelTimeoutError' })
  await attempt.finished
  expect(f.world.hub.requests).toHaveLength(before)
  await f.expectReleased()
})

test('a subscription that fails for a moment is tried again', async () => {
  const f = await setup()
  let failures = 2
  f.world.hub.beforeSubscribe = async () => {
    if (failures-- > 0) throw new Error('connection lost')
  }
  const { attempt } = f.open()
  await turns(20)
  await pass(250)
  await pass(500)
  await (await f.request()).accept()
  await (await attempt.transport).dispose()
  await attempt.finished
  await f.expectReleased()
})

const refusals: Record<string, (f: Fixture, error: Error) => void> = {
  'answer topic': (f, error) => {
    f.world.hub.beforeSubscribe = async () => {
      throw error
    }
  },
  opening: (f, error) => {
    f.world.hub.beforePublish = async () => {
      throw error
    }
  },
  'frame topic': (f, error) => {
    let own = 0
    f.world.hub.beforeSubscribe = async ({ subscriberDID }) => {
      if (subscriberDID === f.alice.did && ++own === 2) throw error
    }
  },
  'frame 0': (f, error) => {
    let own = 0
    f.world.hub.beforePublish = async ({ senderDID }) => {
      if (senderDID === f.alice.did && ++own === 2) throw error
    }
  },
}
for (const [step, refuse] of Object.entries(refusals))
  for (const error of [new TopicDeniedError(), new AuthorizationDeniedError()])
    test(`a hub that refuses the ${step} rejects the call with ${error.name}`, async () => {
      const f = await setup()
      refuse(f, error)
      const { attempt, result } = f.open()
      if (step.startsWith('frame')) await (await f.request()).accept()
      await until(() => result.error != null)
      expect(result.error).toBe(error)
      await attempt.finished
      await f.expectReleased()
    })

test('an answer topic refused after a reconnect rejects the call', async () => {
  const f = await setup()
  const { attempt, result } = f.open()
  const { request } = await f.request()
  const error = new TopicDeniedError()
  f.world.hub.fire({ type: 'subscriptionFailed', topicID: request.answerTopicID, error })
  await until(() => result.error != null)
  expect(result.error).toBe(error)
  await attempt.finished
  await f.expectReleased()
})

test('a frame topic refused after a reconnect ends the session', async () => {
  const f = await setup()
  const { attempt } = f.open()
  const { accept } = await f.request()
  await accept()
  const transport = await attempt.transport
  const reading = transport.read().catch((error: unknown) => error)
  const [topicID] = f.world.hub.topics(f.alice.did)
  if (topicID == null) throw new Error('Missing frame topic')
  const error = new TopicDeniedError()
  f.world.hub.fire({ type: 'subscriptionFailed', topicID, error })
  expect(await reading).toBe(error)
  await attempt.finished
  await f.expectReleased()
})

type Step = 'handle' | 'answer topic' | 'opening' | 'answer' | 'check' | 'frame topic' | 'frame 0'
const early: Array<Step> = ['handle', 'answer topic', 'opening', 'answer']
const late: Array<Step> = ['check', 'frame topic', 'frame 0']

async function reach(f: Fixture, step: Step) {
  const entered = Promise.withResolvers<void>()
  const gate = Promise.withResolvers<void>()
  let counts = { read: 0, subscribe: 0, publish: 0 }
  const hold = async (kind: keyof typeof counts, at: number) => {
    if (++counts[kind] !== at) return
    entered.resolve()
    await gate.promise
  }
  const position = {
    handle: ['read', 1],
    'answer topic': ['subscribe', 1],
    opening: ['publish', 1],
    answer: ['read', 0],
    check: ['read', 2],
    'frame topic': ['subscribe', 2],
    'frame 0': ['publish', 2],
  } as const
  const [kind, at] = position[step]
  f.alice.state.beforeRead = () => (kind === 'read' ? hold(kind, at) : Promise.resolve())
  f.world.hub.beforeSubscribe = async ({ subscriberDID }) => {
    if (kind === 'subscribe' && subscriberDID === f.alice.did) await hold(kind, at)
  }
  f.world.hub.beforePublish = async ({ senderDID }) => {
    if (kind === 'publish' && senderDID === f.alice.did) await hold(kind, at)
  }
  const opened = f.open()
  if (late.includes(step)) await (await f.request()).accept()
  if (step === 'answer') await f.request()
  else await entered.promise
  return {
    ...opened,
    release: () => {
      counts = { read: 99, subscribe: 99, publish: 99 }
      gate.resolve()
    },
  }
}

test.each(early)('a commit at the step "%s" starts the opening again', async (step) => {
  const f = await setup()
  const { attempt, release } = await reach(f, step)
  const seen = f.listener.received.length
  await f.world.commit()
  await f.listener.renew()
  release()
  await turns(20)
  await pass(2000)
  const { accept, message } = await f.request(seen)
  await accept()
  const transport = await attempt.transport
  if (seen > 0) expect(message.payload).not.toEqual(f.listener.received[0]?.message.payload)
  await transport.dispose()
  await attempt.finished
  await f.expectReleased()
})

test.each(late)('a commit at the step "%s" does not disturb the opening', async (step) => {
  const f = await setup()
  const { attempt, release } = await reach(f, step)
  await f.world.commit()
  release()
  const transport = await attempt.transport
  expect(f.listener.received).toHaveLength(1)
  await transport.dispose()
  await attempt.finished
  await f.expectReleased()
})

test.each([...early, ...late])('a removal at the step "%s" ends the opening', async (step) => {
  const f = await setup()
  const { attempt, result, release } = await reach(f, step)
  await f.world.commit({ removes: 0 })
  release()
  await until(() => result.error != null)
  const early = step === 'handle'
  expect(result.error).toEqual(
    early ? expect.objectContaining({ name: 'TunnelMemberError' }) : closed('removed'),
  )
  await attempt.finished
  await f.expectReleased()
})

test.each(['answer', 'frame topic'] as const)(
  'unknown changes at the step "%s" end the opening',
  async (step) => {
    const f = await setup()
    const { attempt, result, release } = await reach(f, step)
    f.world.announce(0, null)
    release()
    await until(() => result.error != null)
    expect(result.error).toEqual(closed('removed'))
    await attempt.finished
    await f.expectReleased()
  },
)

test.each(['place', 'log', ...early, ...late] as const)(
  'an abort at the step "%s" rejects with its reason',
  async (step) => {
    const f = await setup()
    const controller = new AbortController()
    const reason = new Error('changed my mind')
    const places: Array<(() => void) | null> = []
    if (step === 'place')
      for (let index = 0; index < 8; index++) places.push(f.alice.slots.outgoing.tryTake())
    const { open } = f
    f.open = (params) => open({ ...params, signal: controller.signal })
    const { attempt, result, release } =
      step === 'place' || step === 'log'
        ? {
            ...f.open(step === 'log' ? { caughtUp: new Promise(() => {}) } : {}),
            release: () => {},
          }
        : await reach(f, step)
    await turns()
    controller.abort(reason)
    await until(() => result.error != null)
    expect(result.error).toBe(reason)
    release()
    for (const place of places) place?.()
    await attempt.finished
    await f.expectReleased()
  },
)

test('an abort after the opening ends the session', async () => {
  const f = await setup()
  const controller = new AbortController()
  const { attempt } = f.open({ signal: controller.signal })
  const { session } = await (await f.request()).accept()
  const transport = await attempt.transport
  const reason = new Error('enough')
  controller.abort(reason)
  await expect(transport.read()).rejects.toBe(reason)
  await expect(session.transport.read()).rejects.toMatchObject({ reason: 'peer' })
  await attempt.finished
  await f.expectReleased()
})

test('a copy of the group that is behind sends nothing', async () => {
  const f = await setup()
  f.alice.state.epochAhead = 1
  const { attempt } = f.open()
  await turns(20)
  await pass(250)
  await turns(20)
  expect(f.world.hub.requests.filter(({ did }) => did === f.alice.did)).toEqual([])
  f.alice.state.epochAhead = 0
  await pass(250)
  await (await f.request()).accept()
  await (await attempt.transport).dispose()
  await attempt.finished
  await f.expectReleased()
})

test('restarts do not extend the time for an answer', async () => {
  const f = await setup()
  const { attempt, result } = f.open()
  await f.request()
  await pass(6000)
  await f.world.commit()
  await f.listener.renew()
  await pass(3999)
  expect(result.error).toBeUndefined()
  await pass(1)
  expect(result.error).toMatchObject({ name: 'TunnelTimeoutError' })
  await attempt.finished
  await f.expectReleased()
})

test('a lost opening and a lost answer are covered by repeats', async () => {
  const f = await setup()
  let lost = 1
  f.world.hub.route = (message) => (lost-- > 0 ? [] : [message])
  const { attempt } = f.open()
  await until(() => f.world.hub.published.length === 1)
  await pass(2000)
  const { accept, request } = await f.request()
  lost = 1
  const { answer } = await accept()
  await pass(2000)
  expect(f.listener.messages.length).toBeGreaterThan(1)
  await f.listener.send(request.answerTopicID, answer)
  await (await attempt.transport).dispose()
  await attempt.finished
  await f.expectReleased()
})

test('a lost frame 0 is repeated and the opening resolves', async () => {
  const f = await setup()
  const { attempt } = f.open()
  const { accept } = await f.request()
  let lost = true
  f.world.hub.route = (message) => {
    if (message.senderDID !== f.alice.did || !lost) return [message]
    lost = false
    return []
  }
  const { session } = await accept()
  const transport = await attempt.transport
  await transport.write('behind the gap')
  await pass(2000)
  expect((await session.transport.read()).value).toBe('behind the gap')
  await transport.dispose()
  await attempt.finished
  await f.expectReleased()
})

test('forged, foreign and repeated answers have no effect', async () => {
  const f = await setup()
  const { attempt, result } = f.open()
  const { accept, request, message } = await f.request()
  await f.listener.send(request.answerTopicID, new Uint8Array([1, 2, 3]))
  await f.listener.send(request.answerTopicID, message.payload)
  await turns(5)
  expect(result.error).toBeUndefined()
  const { answer } = await accept()
  await f.listener.send(request.answerTopicID, answer)
  const transport = await attempt.transport
  await transport.write('still fine')
  expect(f.listener.sessions).toHaveLength(1)
  await transport.dispose()
  await attempt.finished
  await f.expectReleased()
})

test('eight attempts run at once and the ninth starts its time when it gets a place', async () => {
  const f = await setup()
  const attempts = Array.from({ length: 9 }, () => f.open())
  await until(() => f.listener.received.length === 8)
  await pass(9000)
  expect(f.listener.received.length).toBe(8 * 5)
  await (await f.request()).refuse('busy')
  await until(() => attempts[0]?.result.error != null)
  await until(() => f.world.hub.published.length > 8 * 5 + 1)
  await pass(1000)
  expect(attempts.filter(({ result }) => result.error != null)).toHaveLength(8)
  await pass(8999)
  expect(attempts[8]?.result.error).toBeUndefined()
  await pass(1)
  expect(attempts[8]?.result.error).toMatchObject({ name: 'TunnelTimeoutError' })
  await Promise.all(attempts.map(({ attempt }) => attempt.finished))
  await f.expectReleased()
})
