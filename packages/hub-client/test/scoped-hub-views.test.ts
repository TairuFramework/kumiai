import { createHash } from 'node:crypto'
import { Client } from '@enkaku/client'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { normalizeDID, randomIdentity, type SigningIdentity } from '@kokuin/token'
import type { HubProtocol, StoredMessage } from '@kumiai/hub-protocol'
import type { AuthorizeHook } from '@kumiai/hub-server'
import { createHub, createMemoryStore } from '@kumiai/hub-server'
import type { HubReceiveSubscription, MailboxHub } from '@kumiai/hub-tunnel'
import { TimeoutInterruption } from '@sozai/async'
import { createRuntime as createClockRuntime } from '@sozai/runtime'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { createBufferedPeerHubView } from '../src/buffered-peer-hub-view.js'
import { createHubLike, type ReconnectingDeviceHub } from '../src/hub-like.js'
import { createPeerScopedHubView } from '../src/peer-scoped-hub-view.js'
import { createSenderScopedHubView, publishWithin } from '../src/sender-scoped-hub-view.js'
import { deviceIdentity } from './fixtures/device.js'

type HubTransports = DirectTransports<
  AnyServerMessageOf<HubProtocol>,
  AnyClientMessageOf<HubProtocol>
>

const disposers: Array<() => Promise<void>> = []

afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const dispose of disposers.splice(0)) {
    await dispose()
  }
})

function wireTopic(seed: string): string {
  return createHash('sha256').update(seed).digest('base64url')
}

function text(message: StoredMessage | undefined): string | undefined {
  return message == null ? undefined : new TextDecoder().decode(message.payload)
}

async function peer4() {
  return await deviceIdentity()
}

type DeviceOptions = { embedLongForm?: boolean }

function startHub(authorize?: AuthorizeHook): {
  device: (identity: SigningIdentity, options?: DeviceOptions) => ReconnectingDeviceHub
} {
  const hubIdentity = randomIdentity()
  const serverTransports: HubTransports = new DirectTransports()
  const hub = createHub({
    authorize,
    transport: serverTransports.server,
    store: createMemoryStore(),
    identity: hubIdentity,
    purge: false,
  })
  const devices: Array<ReconnectingDeviceHub> = []
  const transports: Array<HubTransports> = []

  disposers.push(async () => {
    for (const device of devices) {
      await device.dispose()
    }
    for (const clientTransports of transports) {
      await clientTransports.dispose().catch(() => {})
    }
    await serverTransports.dispose().catch(() => {})
  })

  return {
    device: (identity, options = {}) => {
      const device = createHubLike({
        runtime: createClockRuntime(),
        createClient: () => {
          const clientTransports: HubTransports = new DirectTransports()
          transports.push(clientTransports)
          hub.server.handle(clientTransports.server)
          return new Client<HubProtocol>({
            transport: clientTransports.client,
            identity,
            serverID: hubIdentity.id,
            ...(options.embedLongForm != null ? { embedLongForm: options.embedLongForm } : {}),
          })
        },
        localDID: identity.id,
        ackFlushMs: 10,
        ackFlushMax: 1,
      })
      devices.push(device)
      return device
    },
  }
}

type PublishParams = {
  device: ReconnectingDeviceHub
  sender: SigningIdentity
  topicID: string
  payload: string
}

async function publish({ device, sender, topicID, payload }: PublishParams): Promise<void> {
  await device.publish({
    senderDID: sender.id,
    topicID,
    payload: new TextEncoder().encode(payload),
  })
}

describe('createPeerScopedHubView', () => {
  test("peer-scoped view drops another sender's frame before the consumer sees it", async () => {
    const hub = startHub(() => true)
    const receiver = randomIdentity()
    const peer = randomIdentity()
    const other = randomIdentity()
    const topicID = wireTopic('peer-scoped:drop')

    const view = createPeerScopedHubView({ hub: hub.device(receiver), peerDID: peer.id })
    await view.subscribe({ subscriberDID: receiver.id, topicID })
    const iterator = view.receive({ subscriberDID: receiver.id })[Symbol.asyncIterator]()

    await publish({ device: hub.device(other), sender: other, topicID, payload: 'from-other' })
    await publish({ device: hub.device(peer), sender: peer, topicID, payload: 'from-peer' })

    const first = await iterator.next()
    expect(first.done).toBe(false)
    expect(first.value?.senderDID).toBe(peer.id)
    expect(text(first.value)).toBe('from-peer')
    await iterator.return?.()
  })

  test('peer-scoped view receives the canonical sender from a long-form authenticated issuer', async () => {
    const hub = startHub(() => true)
    const receiver = randomIdentity()
    const peer = await peer4()
    const other = await peer4()
    const topicID = wireTopic('peer-scoped:long-form')

    const view = createPeerScopedHubView({
      hub: hub.device(receiver),
      peerDID: normalizeDID(peer.id),
    })
    await view.subscribe({ subscriberDID: receiver.id, topicID })
    const iterator = view.receive({ subscriberDID: receiver.id })[Symbol.asyncIterator]()

    await publish({
      device: hub.device(other, { embedLongForm: true }),
      sender: other,
      topicID,
      payload: 'from-other',
    })
    await publish({
      device: hub.device(peer, { embedLongForm: true }),
      sender: peer,
      topicID,
      payload: 'from-peer',
    })

    const first = await iterator.next()
    expect(first.done).toBe(false)
    expect(first.value?.senderDID).toBe(normalizeDID(peer.id))
    expect(first.value?.senderDID).not.toBe(peer.longForm)
    expect(text(first.value)).toBe('from-peer')
    await iterator.return?.()
  })

  test('acknowledged frames replayed to a new receive session are skipped before decryption', async () => {
    const frame = (sequenceID: string): StoredMessage => ({
      senderDID: 'did:key:peer',
      sequenceID,
      topicID: 't',
      payload: new Uint8Array(),
    })
    const batches = [[frame('1')], [frame('1'), frame('2')]]
    const acknowledged: Array<string> = []
    const hub: MailboxHub = {
      publish: async () => ({ sequenceID: '0' }),
      subscribe: async () => {},
      receive: (): HubReceiveSubscription => {
        const frames = batches.shift() ?? []
        let index = 0
        const iterator: AsyncIterator<StoredMessage> = {
          next: async (): Promise<IteratorResult<StoredMessage>> => {
            const value = frames[index++]
            return value == null ? { value: undefined, done: true } : { value, done: false }
          },
        }
        return {
          [Symbol.asyncIterator]: () => iterator,
          return: () => {},
          ack: (sequenceID: string) => {
            acknowledged.push(sequenceID)
          },
        }
      },
    }
    const view = createPeerScopedHubView({ hub, peerDID: 'did:key:peer' })
    const first = view.receive({ subscriberDID: 'self' })
    expect((await first[Symbol.asyncIterator]().next()).value?.sequenceID).toBe('1')
    first.ack?.('1')
    first.return?.()
    expect(view.isAcknowledged('1')).toBe(true)
    const second = view.receive({ subscriberDID: 'self' })
    expect((await second[Symbol.asyncIterator]().next()).value?.sequenceID).toBe('2')
    expect(acknowledged).toEqual(['1', '1'])
  })

  test('peer-scoped view subscribes once per topic and never unsubscribes', async () => {
    const hub = startHub(() => true)
    const receiver = randomIdentity()
    const peer = randomIdentity()
    const first = wireTopic('peer-scoped:armed-1')
    const second = wireTopic('peer-scoped:armed-2')

    const device = hub.device(receiver)
    const subscribe = vi.spyOn(device, 'subscribe')
    const unsubscribe = vi.spyOn(device, 'unsubscribe')
    const view = createPeerScopedHubView({ hub: device, peerDID: peer.id })

    await view.subscribe({ subscriberDID: receiver.id, topicID: first })
    await view.subscribe({ subscriberDID: receiver.id, topicID: first })
    await view.subscribe({ subscriberDID: receiver.id, topicID: second })
    expect(subscribe.mock.calls.map(([params]) => params.topicID)).toEqual([first, second])

    await view.unsubscribe?.({ subscriberDID: receiver.id, topicID: first })
    expect(unsubscribe).not.toHaveBeenCalled()

    await view.subscribe({ subscriberDID: receiver.id, topicID: first })
    expect(subscribe).toHaveBeenCalledTimes(2)

    const iterator = view.receive({ subscriberDID: receiver.id })[Symbol.asyncIterator]()
    await publish({
      device: hub.device(peer),
      sender: peer,
      topicID: first,
      payload: 'after-unsubscribe',
    })
    const delivered = await iterator.next()
    expect(delivered.value?.topicID).toBe(first)
    expect(text(delivered.value)).toBe('after-unsubscribe')
    await iterator.return?.()
  })
})

describe('createSenderScopedHubView', () => {
  test("sender-scoped view forwards the caller's topic scope and adds senderDID", async () => {
    const hub = startHub(() => true)
    const receiver = randomIdentity()
    const peer = randomIdentity()
    const other = randomIdentity()
    const wanted = wireTopic('sender-scoped:wanted')
    const elsewhere = wireTopic('sender-scoped:elsewhere')

    const device = Object.assign(hub.device(receiver), {
      publishSignal: new AbortController().signal,
    })
    const receive = vi.spyOn(device, 'receive')
    const view = createSenderScopedHubView({ hub: device, peerDID: peer.id })
    expect(view.publishSignal).toBe(device.publishSignal)
    await view.subscribe({ subscriberDID: receiver.id, topicID: wanted })
    await view.subscribe({ subscriberDID: receiver.id, topicID: elsewhere })

    const iterator = view
      .receive({ subscriberDID: receiver.id, topicID: wanted })
      [Symbol.asyncIterator]()
    expect(receive).toHaveBeenCalledWith({
      subscriberDID: receiver.id,
      topicID: wanted,
      senderDID: peer.id,
    })

    await publish({
      device: hub.device(other),
      sender: other,
      topicID: wanted,
      payload: 'other-on-wanted',
    })
    await publish({
      device: hub.device(peer),
      sender: peer,
      topicID: elsewhere,
      payload: 'peer-on-elsewhere',
    })
    await publish({
      device: hub.device(peer),
      sender: peer,
      topicID: wanted,
      payload: 'peer-on-wanted',
    })

    const first = await iterator.next()
    expect(first.done).toBe(false)
    expect(first.value?.senderDID).toBe(peer.id)
    expect(first.value?.topicID).toBe(wanted)
    expect(text(first.value)).toBe('peer-on-wanted')
    await iterator.return?.()
  })

  test('publishWithin rejects with TimeoutInterruption after timeoutMs and clears its timer', async () => {
    vi.useFakeTimers()
    const peerDID = 'did:key:peer'

    const pending = publishWithin({ sent: new Promise<never>(() => {}), timeoutMs: 50, peerDID })
    const settled = Promise.all([
      expect(pending).rejects.toBeInstanceOf(TimeoutInterruption),
      expect(pending).rejects.toThrow(
        `hub tunnel publish to ${peerDID} did not reach a hub within 50ms`,
      ),
    ])
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(49)
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(1)
    await settled
    expect(vi.getTimerCount()).toBe(0)

    await expect(
      publishWithin({ sent: Promise.resolve({ sequenceID: '1' }), timeoutMs: 50, peerDID }),
    ).resolves.toEqual({ sequenceID: '1' })
    expect(vi.getTimerCount()).toBe(0)
  })
})

test('mailbox scoped views preserve checked identity metadata on eventless hubs', async () => {
  const gate = Object.freeze({
    expectedStoreID: 'store',
    ready: vi.fn(async () => {}),
    drained: vi.fn(async () => {}),
  })
  const hub: MailboxHub = {
    connectionGate: gate,
    info: vi.fn(async () => ({ storeID: 'store' })),
    publish: vi.fn(async () => ({ sequenceID: '1' })),
    subscribe: vi.fn(),
    receive: vi.fn(),
  }
  const peerDID = randomIdentity().id
  const buffered = createBufferedPeerHubView({
    hub,
    peerDID,
    hubStoreID: 'store',
    monotonicNow: () => 0,
    groupID: 'group',
    epochs: {
      inspectEpoch: () => undefined,
      currentEpoch: () => null,
      onEpochChanged: () => () => {},
    },
  })
  for (const view of [
    createPeerScopedHubView({ hub, peerDID }),
    createSenderScopedHubView({ hub, peerDID }),
    buffered,
  ]) {
    expect(view.connectionGate).toBe(gate)
    expect(await view.info?.()).toEqual({ storeID: 'store' })
    expect('chain' in view).toBe(false)
    expect('fetchTopic' in view).toBe(false)
    expect(view.events).toBeUndefined()
  }
  expect(() => createSenderScopedHubView({ hub, peerDID, hubStoreID: 'other' })).toThrow(
    'expectation',
  )
  expect(hub.receive).not.toHaveBeenCalled()
  expect(hub.subscribe).not.toHaveBeenCalled()
  buffered.dispose()
})
