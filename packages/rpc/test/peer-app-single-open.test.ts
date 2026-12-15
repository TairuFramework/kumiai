import type { BusEvents } from '@kumiai/broadcast'
import { describe, expect, test } from 'vitest'

import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import { createFakeCrypto, type FakeCrypto } from './fixtures/fake-crypto.js'
import { makeMLSPeer } from './fixtures/peer.js'

const flush = () => new Promise((r) => setTimeout(r, 50))

describe('the app lane opens each live frame once', () => {
  test('one published frame costs the receiver exactly one unwrap', async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x51)
    const seen: Array<unknown> = []

    const base = createFakeCrypto({ epoch: 1, localDID: 'bob' })
    const opens: Array<number> = []
    const counting: FakeCrypto = {
      ...base,
      unwrap: ({ bytes }) => {
        opens.push(bytes.length)
        return base.unwrap({ bytes })
      },
    }

    const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret, options: { epoch: 1 } })
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: {
        epoch: 1,
        crypto: counting,
        handlers: { 'chat/posted': (ctx: { data: unknown }) => void seen.push(ctx.data) },
      },
    })
    await flush()

    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'once' } })
    await flush()

    expect(seen).toEqual([{ text: 'once' }])
    expect(opens).toHaveLength(1)

    await alice.peer.dispose()
    await bob.peer.dispose()
  })
})

test('restored retired records survive failed guards without handler delivery or completion', async () => {
  const { createAppLane } = await import('../src/app-lane.js')
  const { createHubMux } = await import('../src/hub-mux.js')
  const hub = new DurableFakeHub()
  const mux = createHubMux({ hub, localDID: 'bob' })
  mux.start()
  const completed: Array<string> = []
  const records = [
    {
      frame: {
        id: 'saved',
        topicID: 'retired-topic',
        protocol: 'retired',
        segment: 1,
        position: '20',
      },
      payload: new Uint8Array(),
      senderDID: 'alice',
    },
  ]
  let refused = true
  const guardedTopics: Array<string> = []
  const lane = createAppLane({
    logSource: 'hub:A',
    mux,
    crypto: {
      ...createFakeCrypto(),
      pending: {
        list: async () => records,
        complete: async (id) => {
          completed.push(id)
        },
      },
    },
    localDID: 'bob',
    protocols: {},
    eventHandlers: new Map(),
    retentionSeconds: 60,
    anchor: () => ({ secret: new Uint8Array(32), epoch: 1 }),
    groupID: () => 'group',
    guardRestored: async (pending) => {
      for (const record of pending) guardedTopics.push(record.frame.topicID)
      if (refused) throw new Error('binding vanished')
    },
  })
  await expect(lane.restore(records)).rejects.toThrow('binding vanished')
  expect(completed).toEqual([])
  expect(records).toHaveLength(1)
  refused = false
  await lane.restore(records)
  refused = true
  await expect(lane.dropFrame('retired-topic', '20')).rejects.toThrow('binding vanished')
  expect(lane.pendingRecords()).toEqual(records)
  expect(completed).toEqual([])
  expect(guardedTopics).toContain('retired-topic')
  refused = false
  await lane.dropFrame('retired-topic', '20')
  expect(completed).toEqual(['saved'])
  lane.dispose()
  await mux.dispose()
})

test.each(['current', 'retired', 'unknown'])(
  '%s trusted records guard before delivery and completion and deduplicate restoration',
  async (kind) => {
    const { createAppLane } = await import('../src/app-lane.js')
    const { createHubMux } = await import('../src/hub-mux.js')
    const { defineGroupProtocol } = await import('../src/protocol.js')
    const { EventEmitter } = await import('@sozai/event')
    const { encodeEventFrame } = await import('@kumiai/broadcast')
    const { vi } = await import('vitest')
    const hub = new DurableFakeHub()
    const mux = createHubMux({ hub, localDID: 'bob' })
    mux.start()
    const record = {
      frame: {
        id: kind,
        topicID: `${kind}-topic`,
        protocol: kind === 'unknown' ? 'unknown' : 'chat',
        segment: 1,
        position: '20',
      },
      payload: encodeEventFrame({ prc: 'posted', data: {} }),
      senderDID: 'alice',
    }
    const order: Array<string> = []
    let refuse = false
    const events = new EventEmitter<BusEvents>()
    events.on('posted', () => {
      order.push('handler')
    })
    const complete = vi.fn(async () => {
      order.push('complete')
    })
    const lane = createAppLane({
      logSource: 'hub:A',
      mux,
      crypto: { ...createFakeCrypto(), pending: { list: async () => [record], complete } },
      localDID: 'bob',
      protocols: { chat: defineGroupProtocol({ posted: { type: 'event', retain: 'log' } }) },
      eventHandlers: new Map([['chat', events]]),
      retentionSeconds: 60,
      anchor: () => ({ secret: new Uint8Array(32), epoch: 1 }),
      groupID: () => 'group',
      prepare: async () => 'empty',
      guardRestored: async (records) => {
        for (const r of records) order.push(`guard:${r.frame.topicID}`)
        if (refuse) throw new Error('vanished')
      },
    })
    await lane.restore([record, record])
    expect(lane.pendingRecords()).toEqual([record])
    refuse = true
    await expect(lane.deliver()).rejects.toThrow('vanished')
    if (kind === 'unknown')
      await expect(lane.dropFrame(record.frame.topicID, '20')).rejects.toThrow('vanished')
    await vi.waitFor(() =>
      expect(order.filter((x) => x.startsWith('guard:')).length).toBeGreaterThan(1),
    )
    expect(order).not.toContain('handler')
    expect(complete).not.toHaveBeenCalled()
    expect(lane.pendingRecords()).toEqual([record])
    refuse = false
    if (kind === 'unknown') await lane.dropFrame(record.frame.topicID, '20')
    else {
      lane.retryDelivery()
      await vi.waitFor(() => expect(complete).toHaveBeenCalledTimes(1))
    }
    expect(order.indexOf(`guard:${record.frame.topicID}`)).toBeLessThan(order.indexOf('complete'))
    if (kind !== 'unknown') expect(order.indexOf('handler')).toBeLessThan(order.indexOf('complete'))
    lane.dispose()
    await mux.dispose()
  },
)
