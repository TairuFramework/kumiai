import { encodeEventFrame } from '@kumiai/broadcast'
import type { HubFetchTopicParams, HubFetchTopicResult } from '@kumiai/hub-tunnel'
import { describe, expect, test, vi } from 'vitest'

import { encodeAppAAD } from '../src/app-aad.js'
import type { PendingAppFrame } from '../src/crypto.js'
import { isFrameAhead } from '../src/crypto.js'
import { createInboxPath } from '../src/directed.js'
import { encodeDirectedPayload } from '../src/directed-tag.js'
import { createHubMux } from '../src/hub-mux.js'
import { APP_TOPIC_LABEL, commitTopic, protocolTopic } from '../src/topic.js'
import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import { createFakeCrypto, fakeEpochSecret } from './fixtures/fake-crypto.js'
import { buildLedgerCommit, type MakeMLSPeerParams, makeMLSPeer } from './fixtures/peer.js'

const secret = new Uint8Array(32).fill(0xa4)
const topicID = protocolTopic({
  secret: fakeEpochSecret({ epoch: 1, label: APP_TOPIC_LABEL }),
  epoch: 1,
  protocol: 'chat',
})

function durableBob(hub: DurableFakeHub, options: MakeMLSPeerParams['options'] = {}) {
  const rows = new Map<string, PendingAppFrame>()
  const crypto = createFakeCrypto({
    epoch: 1,
    localDID: 'bob',
    pending: {
      async persistOpened(_state, record) {
        rows.set(record.frame.id, record)
      },
      async list() {
        return [...rows.values()]
      },
      async complete(id) {
        rows.delete(id)
      },
    },
  })
  return makeMLSPeer({
    hub,
    localDID: 'bob',
    recoverySecret: secret,
    options: { ...options, crypto },
  })
}

describe('future-epoch app retention', () => {
  test('an omitted commit cannot move the cursor past an honest next-epoch frame', async () => {
    class OmittingHub extends DurableFakeHub {
      omitForBob = false
      override async fetchTopic(params: HubFetchTopicParams): Promise<HubFetchTopicResult> {
        if (
          this.omitForBob &&
          params.subscriberDID === 'bob' &&
          params.topicID === commitTopic(secret)
        ) {
          return { messages: [], head: null, oldest: null, ...{ gap: false } }
        }
        return super.fetchTopic(params)
      }
    }
    const hub = new OmittingHub()
    const seen = vi.fn()
    const handlers = { 'chat/posted': (ctx: { data: unknown }) => seen(ctx.data) }
    const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret: secret })
    const bob = durableBob(hub, { handlers })
    await bob.peer.protocol('chat').to('alice')
    await bob.peer.dispose()
    hub.detach('bob')

    await alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [] }) })
    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'epoch two' } })
    await vi.waitFor(() =>
      expect(hub.published.some((item) => item.topicID === topicID)).toBe(true),
    )
    const frame = hub.published.find((item) => item.topicID === topicID)
    expect(frame).toBeDefined()
    hub.omitForBob = true
    const restarted = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret: secret,
      options: { restartOf: bob, handlers },
    })
    await restarted.peer.protocol('chat').to('alice')
    expect(restarted.mls.epoch()).toBe(1)
    expect(seen).not.toHaveBeenCalled()
    expect(restarted.appCursorStore.stored(topicID)).toBeNull()

    hub.omitForBob = false
    hub.reattach('bob')
    hub.redeliver('bob')
    await vi.waitFor(() => expect(restarted.mls.epoch()).toBe(2))
    await vi.waitFor(() => expect(seen).toHaveBeenCalledWith({ text: 'epoch two' }))
    expect(restarted.appCursorStore.stored(topicID)).toBe(frame?.sequenceID)
    await alice.peer.dispose()
    await restarted.peer.dispose()
  })

  test('a forged far-future frame stalls once and an operator drop persists across restart', async () => {
    const hub = new DurableFakeHub()
    const notices = vi.fn()
    const seen = vi.fn()
    const handlers = { 'chat/posted': (ctx: { data: unknown }) => seen(ctx.data) }
    const bob = durableBob(hub, { handlers, onAppDeliveryStalled: notices })
    await bob.peer.protocol('chat').to('alice')
    await bob.peer.dispose()
    hub.detach('bob')

    const forged = createFakeCrypto({ epoch: 65535, localDID: 'mallory' })
    const blocked = await hub.publish({
      senderDID: 'mallory',
      topicID,
      retain: 'log',
      payload: await forged.wrap({
        bytes: encodeEventFrame({ prc: 'chat/posted', data: { text: 'forged' } }),
        aad: encodeAppAAD({ topicID, intent: 'log' }),
      }),
    })
    const restarted = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret: secret,
      options: {
        restartOf: bob,
        handlers,
        onAppDeliveryStalled: notices,
      },
    })
    await restarted.peer.protocol('chat').to('alice')
    await restarted.peer.replay()
    expect(notices).toHaveBeenCalledTimes(1)
    expect(notices).toHaveBeenCalledWith(
      expect.objectContaining({
        position: blocked.sequenceID,
        reason: 'future-epoch',
      }),
    )
    expect(restarted.appCursorStore.stored(topicID)).toBeNull()
    expect(seen).not.toHaveBeenCalled()

    await restarted.peer.dropAppFrame({ topicID, position: blocked.sequenceID })
    expect(restarted.appCursorStore.stored(topicID)).toBe(blocked.sequenceID)
    await restarted.peer.dispose()
    const again = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret: secret,
      options: {
        restartOf: restarted,
        handlers,
        onAppDeliveryStalled: notices,
      },
    })
    await again.peer.protocol('chat').to('alice')
    expect(again.appCursorStore.stored(topicID)).toBe(blocked.sequenceID)
    expect(notices).toHaveBeenCalledTimes(1)
    await again.peer.dispose()
  })
})

test('future mailbox frames stay unacknowledged within existing limits', async () => {
  const hub = new DurableFakeHub()
  const acks: Array<string> = []
  const receive = hub.receive.bind(hub)
  vi.spyOn(hub, 'receive').mockImplementation((params) => {
    const subscription = receive(params)
    return {
      ...subscription,
      ack: (position) => {
        acks.push(position)
        subscription.ack?.(position)
      },
    }
  })
  const mux = createHubMux({ hub, localDID: 'bob' })
  mux.start()
  const receiver = createFakeCrypto({ epoch: 1, localDID: 'bob' })
  const sender = createFakeCrypto({ epoch: 2, localDID: 'alice' })
  const redelivered: Array<Uint8Array> = []
  const unwrap = vi.fn((bytes: Uint8Array) => receiver.unwrap({ bytes }))
  const path = createInboxPath({
    mux,
    topicID: 'inbox',
    unwrap,
    retainOnFailure: (_message, error) => isFrameAhead(error),
  })
  const unsubscribe = path((message) => redelivered.push(message.payload))
  try {
    const futureFrame = new Uint8Array([1, 2, 3])
    await hub.publish({
      senderDID: 'alice',
      topicID: 'inbox',
      payload: await sender.wrap({ bytes: encodeDirectedPayload('chat', futureFrame) }),
    })
    await vi.waitFor(() => expect(unwrap).toHaveBeenCalledOnce())
    const acksBeforeOpen = acks.slice()
    expect(acksBeforeOpen).toEqual([])
    hub.detach('bob')
    receiver.setEpoch(2)
    hub.reattach('bob')
    hub.redeliver('bob')
    await vi.waitFor(() => expect(redelivered).toEqual([futureFrame]))
    await vi.waitFor(() => expect(hub.ackedCount('bob')).toBe(1))
  } finally {
    unsubscribe()
    await mux.dispose()
  }
})

test('advancing past an unopened mailbox epoch may discard the frame without a mailbox barrier', async () => {
  const hub = new DurableFakeHub()
  const mux = createHubMux({ hub, localDID: 'bob' })
  mux.start()
  const receiver = createFakeCrypto({ epoch: 3, localDID: 'bob' })
  const sender = createFakeCrypto({ epoch: 2, localDID: 'alice' })
  const delivered = vi.fn()
  const unsubscribe = createInboxPath({
    mux,
    topicID: 'inbox',
    unwrap: (bytes) => receiver.unwrap({ bytes }),
    retainOnFailure: (_message, error) => isFrameAhead(error),
  })(delivered)
  try {
    await hub.publish({
      senderDID: 'alice',
      topicID: 'inbox',
      payload: await sender.wrap({ bytes: encodeDirectedPayload('chat', new Uint8Array([1])) }),
    })
    await vi.waitFor(() => expect(hub.ackedCount('bob')).toBe(1))
    expect(delivered).not.toHaveBeenCalled()
  } finally {
    unsubscribe()
    await mux.dispose()
  }
})
