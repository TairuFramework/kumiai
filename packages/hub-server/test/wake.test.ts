import { openWakeHint, type WakeRegistration, type WakeSender } from '@kumiai/hub-protocol'
import { createMemoryWakeRegistry } from '@kumiai/hub-wake'
import { p256 } from '@noble/curves/nist.js'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import { createWakeDispatcher } from '../src/wake.js'

const privateKey = p256.utils.randomSecretKey()
const authSecret = crypto.getRandomValues(new Uint8Array(16))
const opener = { privateKey, authSecret }

const registration: WakeRegistration = {
  did: 'did:key:alice',
  kind: 'webpush',
  endpoint: 'https://push.example/alice',
  publicKey: Buffer.from(p256.getPublicKey(privateKey, false)).toString('base64url'),
  authSecret: Buffer.from(authSecret).toString('base64url'),
}

function createRecordingSender(verdict: 'delivered' | 'gone' | 'retry' = 'delivered') {
  const sent: Array<{ registration: WakeRegistration; body: Uint8Array }> = []
  const sender: WakeSender = {
    async send(params) {
      sent.push(params)
      return verdict
    },
  }
  return { sender, sent }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('createWakeDispatcher', () => {
  test('sends immediately on the first frame - the leading edge', async () => {
    const registry = createMemoryWakeRegistry()
    await registry.put(registration)
    const { sender, sent } = createRecordingSender()
    const dispatcher = createWakeDispatcher({
      canWake: () => true,
      registry,
      sender,
      debounceMs: 60_000,
    })

    dispatcher.notify({ did: 'did:key:alice', topicID: 'topic-a', sequenceID: '001' })
    await vi.waitFor(() => expect(sent).toHaveLength(1))

    const leadingEdge = sent[0]
    if (leadingEdge === undefined) throw new Error('expected a sent wake ping')
    expect(openWakeHint({ body: leadingEdge.body, opener })).toEqual({
      topicID: 'topic-a',
      sequenceID: '001',
      count: 1,
    })
    dispatcher.dispose()
  })

  test('coalesces a burst into one trailing ping carrying the latest frame', async () => {
    const registry = createMemoryWakeRegistry()
    await registry.put(registration)
    const { sender, sent } = createRecordingSender()
    const dispatcher = createWakeDispatcher({
      canWake: () => true,
      registry,
      sender,
      debounceMs: 60_000,
    })

    dispatcher.notify({ did: 'did:key:alice', topicID: 'topic-a', sequenceID: '001' })
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    for (const sequenceID of ['002', '003', '004']) {
      dispatcher.notify({ did: 'did:key:alice', topicID: 'topic-b', sequenceID })
    }
    expect(sent).toHaveLength(1)

    await vi.advanceTimersByTimeAsync(60_000)
    await vi.waitFor(() => expect(sent).toHaveLength(2))
    const trailingPing = sent[1]
    if (trailingPing === undefined) throw new Error('expected a trailing wake ping')
    expect(openWakeHint({ body: trailingPing.body, opener })).toEqual({
      topicID: 'topic-b',
      sequenceID: '004',
      count: 3,
    })
    dispatcher.dispose()
  })

  test('no trailing ping when nothing followed the leading edge', async () => {
    const registry = createMemoryWakeRegistry()
    await registry.put(registration)
    const { sender, sent } = createRecordingSender()
    const dispatcher = createWakeDispatcher({
      canWake: () => true,
      registry,
      sender,
      debounceMs: 60_000,
    })

    dispatcher.notify({ did: 'did:key:alice', topicID: 'topic-a', sequenceID: '001' })
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    await vi.advanceTimersByTimeAsync(65_000)
    expect(vi.getTimerCount()).toBe(0)
    expect(sent).toHaveLength(1)
    dispatcher.dispose()
  })

  test('online cancels the trailing ping - the device is already draining', async () => {
    const registry = createMemoryWakeRegistry()
    await registry.put(registration)
    const { sender, sent } = createRecordingSender()
    const dispatcher = createWakeDispatcher({
      canWake: () => true,
      registry,
      sender,
      debounceMs: 60_000,
    })

    dispatcher.notify({ did: 'did:key:alice', topicID: 'topic-a', sequenceID: '001' })
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    dispatcher.notify({ did: 'did:key:alice', topicID: 'topic-a', sequenceID: '002' })
    dispatcher.online('did:key:alice')

    await vi.advanceTimersByTimeAsync(65_000)
    expect(vi.getTimerCount()).toBe(0)
    expect(sent).toHaveLength(1)
    dispatcher.dispose()
  })

  test('online clears the entry, so the next frame is a fresh leading edge', async () => {
    const registry = createMemoryWakeRegistry()
    await registry.put(registration)
    const { sender, sent } = createRecordingSender()
    const dispatcher = createWakeDispatcher({
      canWake: () => true,
      registry,
      sender,
      debounceMs: 60_000,
    })

    dispatcher.notify({ did: 'did:key:alice', topicID: 'topic-a', sequenceID: '001' })
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    dispatcher.notify({ did: 'did:key:alice', topicID: 'topic-a', sequenceID: '002' })
    dispatcher.online('did:key:alice')

    dispatcher.notify({ did: 'did:key:alice', topicID: 'topic-c', sequenceID: '003' })
    await vi.waitFor(() => expect(sent).toHaveLength(2))
    const rearmedPing = sent[1]
    if (rearmedPing === undefined) throw new Error('expected a re-armed wake ping')
    expect(openWakeHint({ body: rearmedPing.body, opener })).toEqual({
      topicID: 'topic-c',
      sequenceID: '003',
      count: 1,
    })
    dispatcher.dispose()
  })

  test('a fresh window opens behind the trailing summary, so traffic stays coalesced', async () => {
    const registry = createMemoryWakeRegistry()
    await registry.put(registration)
    const { sender, sent } = createRecordingSender()
    const dispatcher = createWakeDispatcher({
      canWake: () => true,
      registry,
      sender,
      debounceMs: 60_000,
    })

    dispatcher.notify({ did: 'did:key:alice', topicID: 'topic-a', sequenceID: '001' })
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    dispatcher.notify({ did: 'did:key:alice', topicID: 'topic-a', sequenceID: '002' })
    await vi.advanceTimersByTimeAsync(60_000)
    await vi.waitFor(() => expect(sent).toHaveLength(2))

    dispatcher.notify({ did: 'did:key:alice', topicID: 'topic-a', sequenceID: '003' })
    await vi.advanceTimersByTimeAsync(1000)
    expect(sent).toHaveLength(2)

    await vi.advanceTimersByTimeAsync(60_000)
    await vi.waitFor(() => expect(sent).toHaveLength(3))
    const summaryPing = sent[2]
    if (summaryPing === undefined) throw new Error('expected a summary wake ping')
    expect(openWakeHint({ body: summaryPing.body, opener })).toEqual({
      topicID: 'topic-a',
      sequenceID: '003',
      count: 1,
    })
    dispatcher.dispose()
  })

  test('sends nothing for a DID with no registration', async () => {
    const registry = createMemoryWakeRegistry()
    const { sender, sent } = createRecordingSender()
    const dispatcher = createWakeDispatcher({
      canWake: () => true,
      registry,
      sender,
      debounceMs: 60_000,
    })

    dispatcher.notify({ did: 'did:key:nobody', topicID: 'topic-a', sequenceID: '001' })
    await vi.advanceTimersByTimeAsync(2000)
    expect(sent).toHaveLength(0)
    dispatcher.dispose()
  })

  test('a gone verdict deletes the registration', async () => {
    const registry = createMemoryWakeRegistry()
    await registry.put(registration)
    const { sender } = createRecordingSender('gone')
    const dispatcher = createWakeDispatcher({
      canWake: () => true,
      registry,
      sender,
      debounceMs: 60_000,
    })

    dispatcher.notify({ did: 'did:key:alice', topicID: 'topic-a', sequenceID: '001' })
    await vi.waitFor(async () => {
      expect(await registry.get('did:key:alice')).toBeNull()
    })
    dispatcher.dispose()
  })

  test('a retry verdict reports and keeps the registration', async () => {
    const registry = createMemoryWakeRegistry()
    await registry.put(registration)
    const { sender, sent } = createRecordingSender('retry')
    const errors: Array<{ did: string }> = []
    const dispatcher = createWakeDispatcher({
      canWake: () => true,
      registry,
      sender,
      debounceMs: 60_000,
      onError: (params) => errors.push({ did: params.did }),
    })

    dispatcher.notify({ did: 'did:key:alice', topicID: 'topic-a', sequenceID: '001' })
    await vi.waitFor(() => expect(errors).toHaveLength(1))
    expect(sent).toHaveLength(1)
    expect(await registry.get('did:key:alice')).not.toBeNull()
    dispatcher.dispose()
  })

  test('a throwing sender is reported, not propagated', async () => {
    const registry = createMemoryWakeRegistry()
    await registry.put(registration)
    const errors: Array<unknown> = []
    const dispatcher = createWakeDispatcher({
      canWake: () => true,
      registry,
      sender: {
        async send() {
          throw new Error('provider exploded')
        },
      },
      debounceMs: 60_000,
      onError: (params) => errors.push(params.error),
    })

    expect(() =>
      dispatcher.notify({ did: 'did:key:alice', topicID: 'topic-a', sequenceID: '001' }),
    ).not.toThrow()
    await vi.waitFor(() => expect(errors).toHaveLength(1))
    expect(errors[0]).toBeInstanceOf(Error)
    expect((errors[0] as Error).message).toBe('provider exploded')
    dispatcher.dispose()
  })

  test('dispose cancels a pending trailing ping and rejects any notify after teardown', async () => {
    const registry = createMemoryWakeRegistry()
    await registry.put(registration)
    const { sender, sent } = createRecordingSender()
    const dispatcher = createWakeDispatcher({
      canWake: () => true,
      registry,
      sender,
      debounceMs: 60_000,
    })

    dispatcher.notify({ did: 'did:key:alice', topicID: 'topic-a', sequenceID: '001' })
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    dispatcher.notify({ did: 'did:key:alice', topicID: 'topic-a', sequenceID: '002' })
    expect(vi.getTimerCount()).toBeGreaterThan(0)
    dispatcher.dispose()
    expect(vi.getTimerCount()).toBe(0)
    dispatcher.notify({ did: 'did:key:alice', topicID: 'topic-a', sequenceID: '003' })

    await vi.advanceTimersByTimeAsync(65_000)
    expect(vi.getTimerCount()).toBe(0)
    expect(sent).toHaveLength(1)
  })

  test('a hanging sender never delays notify, and the window still coalesces behind it', async () => {
    const registry = createMemoryWakeRegistry()
    await registry.put(registration)
    const sent: Array<{ registration: WakeRegistration; body: Uint8Array }> = []
    const order: Array<string> = []
    const sender: WakeSender = {
      send(params) {
        order.push('sender:called')
        sent.push(params)
        return new Promise<never>(() => {})
      },
    }
    const dispatcher = createWakeDispatcher({
      canWake: () => true,
      registry,
      sender,
      debounceMs: 60_000,
    })

    dispatcher.notify({ did: 'did:key:alice', topicID: 'topic-a', sequenceID: '001' })
    order.push('notify:returned')
    expect(order).toEqual(['notify:returned'])
    await vi.waitFor(() => expect(sent).toHaveLength(1))

    dispatcher.notify({ did: 'did:key:alice', topicID: 'topic-a', sequenceID: '002' })
    await vi.advanceTimersByTimeAsync(60_000)
    await vi.waitFor(() => expect(sent).toHaveLength(2))
    dispatcher.dispose()
  })

  test('dispose waits for in-flight sends', async () => {
    const registry = createMemoryWakeRegistry()
    await registry.put(registration)
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const sender: WakeSender = {
      async send() {
        await gate
        return 'delivered'
      },
    }
    const dispatcher = createWakeDispatcher({
      canWake: () => true,
      registry,
      sender,
      debounceMs: 60_000,
    })
    dispatcher.notify({ did: 'did:key:alice', topicID: 'topic-a', sequenceID: '001' })
    await vi.advanceTimersByTimeAsync(0)

    let disposed = false
    const disposing = dispatcher.dispose().then(() => {
      disposed = true
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(disposed).toBe(false)

    release()
    await disposing
    expect(disposed).toBe(true)
  })

  test('no registry write after dispose', async () => {
    const registry = createMemoryWakeRegistry()
    await registry.put(registration)
    const remove = vi.spyOn(registry, 'delete')
    let release: () => void = () => {}
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    const sender: WakeSender = {
      async send() {
        await gate
        return 'gone'
      },
    }
    const dispatcher = createWakeDispatcher({
      canWake: () => true,
      registry,
      sender,
      debounceMs: 60_000,
    })
    dispatcher.notify({ did: 'did:key:alice', topicID: 'topic-a', sequenceID: '001' })
    await vi.advanceTimersByTimeAsync(0)

    const disposing = dispatcher.dispose()
    release()
    await disposing

    expect(remove).not.toHaveBeenCalled()
  })
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

async function setup(
  canWake: (params: {
    did: string
    topicID: string
    sequenceID: string
  }) => boolean | Promise<boolean>,
) {
  const registry = createMemoryWakeRegistry()
  await registry.put(registration)
  const { sender, sent } = createRecordingSender()
  const errors: Array<unknown> = []
  const dispatcher = createWakeDispatcher({
    registry,
    sender,
    canWake,
    debounceMs: 1000,
    onError: ({ error }) => errors.push(error),
  })
  const notify = (topicID: string, sequenceID = topicID) =>
    dispatcher.notify({ did: registration.did, topicID, sequenceID })
  const hints = () => sent.map(({ body }) => openWakeHint({ body, opener }))
  return { registry, dispatcher, notify, hints, errors }
}

test('refused first frame leaves the next allowed frame immediate', async () => {
  const h = await setup(({ topicID }) => topicID !== 'deny')
  h.notify('deny')
  await vi.advanceTimersByTimeAsync(0)
  expect(h.hints()).toEqual([])
  expect(vi.getTimerCount()).toBe(0)
  h.notify('allow')
  await vi.advanceTimersByTimeAsync(0)
  expect(h.hints()).toEqual([{ topicID: 'allow', sequenceID: 'allow', count: 1 }])
  await h.dispatcher.dispose()
})

test.each([false, true])(
  'trailing checks exclude revoked topics and their counts - fallback %s',
  async (fallback) => {
    let revoked = false
    const h = await setup(({ topicID }) => !revoked || topicID === 'b')
    h.notify('leading')
    await vi.advanceTimersByTimeAsync(0)
    if (fallback) {
      h.notify('b', 'b1')
      h.notify('b', 'b2')
    }
    h.notify('a')
    await vi.advanceTimersByTimeAsync(0)
    revoked = true
    await vi.advanceTimersByTimeAsync(1000)
    expect(h.hints()).toEqual([
      { topicID: 'leading', sequenceID: 'leading', count: 1 },
      ...(fallback ? [{ topicID: 'b', sequenceID: 'b2', count: 2 }] : []),
    ])
    await h.dispatcher.dispose()
  },
)

test('seventeen topics drop the oldest topic and its count', async () => {
  const h = await setup(() => true)
  h.notify('leading')
  await vi.advanceTimersByTimeAsync(0)
  h.notify('t0')
  h.notify('t0')
  for (let i = 1; i < 17; i++) h.notify(`t${i}`)
  await vi.advanceTimersByTimeAsync(1000)
  expect(h.hints()[1]).toEqual({ topicID: 't16', sequenceID: 't16', count: 16 })
  await h.dispatcher.dispose()
})

test('checks finishing out of order keep the later sequence', async () => {
  const gate = deferred<boolean>()
  const h = await setup(({ sequenceID }) => (sequenceID === 'old' ? gate.promise : true))
  h.notify('leading')
  await vi.advanceTimersByTimeAsync(0)
  h.notify('a', 'old')
  h.notify('a', 'new')
  await vi.advanceTimersByTimeAsync(0)
  gate.resolve(true)
  await vi.advanceTimersByTimeAsync(1000)
  expect(h.hints()[1]).toEqual({ topicID: 'a', sequenceID: 'new', count: 2 })
  await h.dispatcher.dispose()
})

test('a frame during a refused trailing check stays in the next window', async () => {
  const gate = deferred<boolean>()
  let trailing = false
  const h = await setup(({ topicID }) => (trailing && topicID === 'old' ? gate.promise : true))
  h.notify('leading')
  await vi.advanceTimersByTimeAsync(0)
  h.notify('old')
  await vi.advanceTimersByTimeAsync(0)
  trailing = true
  await vi.advanceTimersByTimeAsync(1000)
  h.notify('new')
  await vi.advanceTimersByTimeAsync(0)
  gate.resolve(false)
  await vi.advanceTimersByTimeAsync(0)
  expect(h.hints()).toHaveLength(1)
  await vi.advanceTimersByTimeAsync(1000)
  expect(h.hints()[1]).toEqual({ topicID: 'new', sequenceID: 'new', count: 1 })
  await h.dispatcher.dispose()
})

for (const stage of ['first', 'trailing', 'registration']) {
  for (const action of ['online', 'dispose']) {
    test(`${action} during ${stage} prevents sending and disposal waits`, async () => {
      const gate = deferred<boolean>()
      let held = stage === 'first'
      const h = await setup(() => (held ? gate.promise : true))
      if (stage === 'registration')
        vi.spyOn(h.registry, 'get').mockImplementation(async () => {
          await gate.promise
          return registration
        })
      if (stage === 'trailing') {
        h.notify('leading')
        await vi.advanceTimersByTimeAsync(0)
        h.notify('held')
        await vi.advanceTimersByTimeAsync(0)
        held = true
        await vi.advanceTimersByTimeAsync(1000)
      } else {
        h.notify('held')
        await vi.advanceTimersByTimeAsync(0)
      }
      let finished = false
      const disposing =
        action === 'dispose'
          ? h.dispatcher.dispose().then(() => {
              finished = true
            })
          : undefined
      if (action === 'online') h.dispatcher.online(registration.did)
      expect(vi.getTimerCount()).toBe(0)
      await vi.advanceTimersByTimeAsync(0)
      if (action === 'dispose') expect(finished).toBe(false)
      gate.resolve(true)
      await disposing
      await vi.advanceTimersByTimeAsync(0)
      expect(vi.getTimerCount()).toBe(0)
      await vi.advanceTimersByTimeAsync(2000)
      expect(h.hints()).toEqual(
        stage === 'trailing' ? [{ topicID: 'leading', sequenceID: 'leading', count: 1 }] : [],
      )
      await h.dispatcher.dispose()
    })
  }
}

test('an old check cannot interfere with a new state after online', async () => {
  const gate = deferred<boolean>()
  const h = await setup(({ topicID }) => (topicID === 'old' ? gate.promise : true))
  h.notify('old')
  h.dispatcher.online(registration.did)
  h.notify('new')
  await vi.advanceTimersByTimeAsync(0)
  gate.resolve(true)
  await vi.advanceTimersByTimeAsync(2000)
  expect(h.hints()).toEqual([{ topicID: 'new', sequenceID: 'new', count: 1 }])
  await h.dispatcher.dispose()
})

test.each(['throw', 'reject'])(
  'a failing topic check is reported and other topics still wake - %s',
  async (mode) => {
    let failing = false
    const h = await setup(({ topicID }) => {
      if (failing && topicID === 'a') {
        if (mode === 'throw') throw new Error('refused')
        return Promise.reject(new Error('refused'))
      }
      return true
    })
    h.notify('leading')
    await vi.advanceTimersByTimeAsync(0)
    h.notify('b')
    h.notify('a')
    await vi.advanceTimersByTimeAsync(0)
    failing = true
    await vi.advanceTimersByTimeAsync(1000)
    expect(h.errors).toHaveLength(1)
    expect(h.hints()[1]).toEqual({ topicID: 'b', sequenceID: 'b', count: 1 })
    await h.dispatcher.dispose()
  },
)

test('notify after disposal does not start an access check', async () => {
  const canWake = vi.fn(() => true)
  const h = await setup(canWake)
  await h.dispatcher.dispose()
  h.notify('closed')
  await vi.advanceTimersByTimeAsync(0)
  expect(canWake).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
  expect(h.hints()).toEqual([])
})
