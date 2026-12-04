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
  test('sends immediately on the first frame — the leading edge', async () => {
    const registry = createMemoryWakeRegistry()
    await registry.put(registration)
    const { sender, sent } = createRecordingSender()
    const dispatcher = createWakeDispatcher({ registry, sender, debounceMs: 60_000 })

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
    const dispatcher = createWakeDispatcher({ registry, sender, debounceMs: 60_000 })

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
    const dispatcher = createWakeDispatcher({ registry, sender, debounceMs: 60_000 })

    dispatcher.notify({ did: 'did:key:alice', topicID: 'topic-a', sequenceID: '001' })
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    await vi.advanceTimersByTimeAsync(65_000)
    expect(sent).toHaveLength(1)
    dispatcher.dispose()
  })

  test('online cancels the trailing ping — the device is already draining', async () => {
    const registry = createMemoryWakeRegistry()
    await registry.put(registration)
    const { sender, sent } = createRecordingSender()
    const dispatcher = createWakeDispatcher({ registry, sender, debounceMs: 60_000 })

    dispatcher.notify({ did: 'did:key:alice', topicID: 'topic-a', sequenceID: '001' })
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    dispatcher.notify({ did: 'did:key:alice', topicID: 'topic-a', sequenceID: '002' })
    dispatcher.online('did:key:alice')

    await vi.advanceTimersByTimeAsync(65_000)
    expect(sent).toHaveLength(1)
    dispatcher.dispose()
  })

  test('online clears the entry, so the next frame is a fresh leading edge', async () => {
    const registry = createMemoryWakeRegistry()
    await registry.put(registration)
    const { sender, sent } = createRecordingSender()
    const dispatcher = createWakeDispatcher({ registry, sender, debounceMs: 60_000 })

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
    const dispatcher = createWakeDispatcher({ registry, sender, debounceMs: 60_000 })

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
    const dispatcher = createWakeDispatcher({ registry, sender, debounceMs: 60_000 })

    dispatcher.notify({ did: 'did:key:nobody', topicID: 'topic-a', sequenceID: '001' })
    await vi.advanceTimersByTimeAsync(2000)
    expect(sent).toHaveLength(0)
    dispatcher.dispose()
  })

  test('a gone verdict deletes the registration', async () => {
    const registry = createMemoryWakeRegistry()
    await registry.put(registration)
    const { sender } = createRecordingSender('gone')
    const dispatcher = createWakeDispatcher({ registry, sender, debounceMs: 60_000 })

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
    const dispatcher = createWakeDispatcher({ registry, sender, debounceMs: 60_000 })

    dispatcher.notify({ did: 'did:key:alice', topicID: 'topic-a', sequenceID: '001' })
    await vi.waitFor(() => expect(sent).toHaveLength(1))
    dispatcher.notify({ did: 'did:key:alice', topicID: 'topic-a', sequenceID: '002' })
    expect(vi.getTimerCount()).toBeGreaterThan(0)
    dispatcher.dispose()
    expect(vi.getTimerCount()).toBe(0)
    dispatcher.notify({ did: 'did:key:alice', topicID: 'topic-a', sequenceID: '003' })

    await vi.advanceTimersByTimeAsync(65_000)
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
    const dispatcher = createWakeDispatcher({ registry, sender, debounceMs: 60_000 })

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
    const dispatcher = createWakeDispatcher({ registry, sender, debounceMs: 60_000 })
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
    const dispatcher = createWakeDispatcher({ registry, sender, debounceMs: 60_000 })
    dispatcher.notify({ did: 'did:key:alice', topicID: 'topic-a', sequenceID: '001' })
    await vi.advanceTimersByTimeAsync(0)

    const disposing = dispatcher.dispose()
    release()
    await disposing

    expect(remove).not.toHaveBeenCalled()
  })
})
