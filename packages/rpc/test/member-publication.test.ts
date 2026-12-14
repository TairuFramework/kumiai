import { FakeHub } from '@kumiai/rpc-testing'
import { expect, test, vi } from 'vitest'

import { decodeAppAAD } from '../src/app-aad.js'
import { createHostBoundary } from '../src/host-boundary.js'
import { createHubMux } from '../src/hub-mux.js'
import { createEpochRuntime, type MemberLaneContext } from '../src/peer-epoch.js'
import { defineGroupProtocol } from '../src/protocol.js'
import { createFakeCrypto } from './fixtures/fake-crypto.js'

const room = defineGroupProtocol({
  posted: { type: 'event', retain: 'log', data: { type: 'object' } },
  typing: { type: 'event', data: { type: 'object' } },
  double: { type: 'request', param: { type: 'object' }, result: { type: 'object' } },
})

function fixture() {
  const hub = new FakeHub()
  const order: Array<string> = []
  const subscribe = hub.subscribe.bind(hub)
  vi.spyOn(hub, 'subscribe').mockImplementation((params) => {
    order.push(`retain:${params.topicID}`)
    return subscribe(params)
  })
  const mux = createHubMux({ hub, localDID: 'alice' })
  const base = createFakeCrypto({ epoch: 1, localDID: 'alice' })
  const anchor = { secret: new Uint8Array(32).fill(1), epoch: 1 }
  let state = { nodeID: 'parent', epoch: 1, handle: {} }
  let gated = false
  const prepared: Array<string> = []
  const member: MemberLaneContext = {
    resolve: (tag) => `final:${tag}`,
    prepare: async (tag) => {
      prepared.push(tag)
      order.push(`bind:final:${tag}`)
    },
    sealingState: async () => state,
    assertPublishing: () => {
      if (gated) throw new Error('gated')
    },
  }
  const wrap = vi.fn(base.wrap)
  const runtime = createEpochRuntime({
    boundary: createHostBoundary(),
    mux,
    crypto: { ...base, wrap },
    localDID: 'alice',
    protocols: { room },
    handlers: { room: { posted: () => {}, typing: () => {}, double: () => ({}) } },
    suppress: undefined,
    runtime: undefined,
    appLogRetentionSeconds: 60,
    anchor: () => anchor,
    sealBarrier: () => undefined,
    sealError: () => undefined,
    isDisposed: () => false,
    note: () => {},
    requestAppPull: async () => {},
    member,
  })
  return {
    runtime,
    hub,
    order,
    mux,
    wrap,
    base,
    prepared,
    replace: () => {
      state = { nodeID: 'child', epoch: 2, handle: {} }
      base.setEpoch(2)
    },
    gate: () => {
      gated = true
    },
  }
}

test('sealing captures node despite an unchanged anchor', async () => {
  const f = fixture()
  const parent = fixture()
  try {
    const parentFrame = await parent.runtime.sealForSegment({
      name: 'room',
      bytes: new Uint8Array([1]),
    })
    expect(parentFrame.node).toBe('parent')
    f.wrap.mockImplementationOnce(async (params) => {
      const bytes = await f.base.wrap(params)
      f.replace()
      return bytes
    })
    const sent = await f.runtime.sealForSegment({ name: 'room', bytes: new Uint8Array([1]) })
    expect(sent.node).toBe('child')
    expect(sent.topicID).toBe(parentFrame.topicID)
    expect(f.wrap).toHaveBeenCalledTimes(2)
    expect(decodeAppAAD(f.base.frameAAD(sent.payload) ?? new Uint8Array())?.topicID).toBe(
      sent.topicID,
    )
    expect(sent.topicID.startsWith('final:')).toBe(true)
    expect(f.prepared).toHaveLength(2)
  } finally {
    await parent.mux.dispose()
    await f.mux.dispose()
  }
})

test('every lazy member lane binds before first use', async () => {
  const f = fixture()
  try {
    await f.runtime.buildEpoch()
    expect(f.prepared).toHaveLength(2)
    await f.runtime.surfaceFor('room').to('bob')
    expect(f.prepared).toHaveLength(3)
    for (const event of f.order.filter((entry) => entry.startsWith('retain:'))) {
      const topicID = event.slice('retain:'.length)
      const bindIndex = f.order.indexOf(`bind:${topicID}`)
      const retainOrSendIndex = f.order.indexOf(event)
      expect(bindIndex).toBeGreaterThanOrEqual(0)
      expect(bindIndex).toBeLessThan(retainOrSendIndex)
    }
  } finally {
    await f.runtime.teardownEpoch()
    await f.mux.dispose()
  }
})

test('cached clients and delayed replies obey dispatch gates', async () => {
  const f = fixture()
  try {
    f.wrap.mockImplementationOnce(async (params) => {
      const bytes = await f.base.wrap(params)
      f.gate()
      return bytes
    })
    await expect(
      f.runtime.sealForSegment({ name: 'room', bytes: new Uint8Array([1]) }),
    ).rejects.toThrow('gated')
  } finally {
    await f.mux.dispose()
  }
})

test('identical ciphertext retains its node through reconnect retry', async () => {
  const f = fixture()
  try {
    const original = await f.runtime.sealForSegment({ name: 'room', bytes: new Uint8Array([1]) })
    const send = vi.spyOn(f.hub, 'publish')
    send.mockRejectedValueOnce(new Error('disconnected'))
    send.mockResolvedValue({ sequenceID: '1' })
    await expect(f.mux.publish(original)).rejects.toThrow('disconnected')
    f.replace()
    await f.mux.publish(original)
    const retried = send.mock.calls[1]?.[0]
    expect(retried?.payload).toEqual(original.payload)
    expect(retried?.node).toBe(original.node)
    const rebuilt = await f.runtime.sealForSegment({ name: 'room', bytes: new Uint8Array([1]) })
    expect(rebuilt.node).toBe('child')
    expect(rebuilt.payload).not.toEqual(original.payload)
  } finally {
    await f.mux.dispose()
  }
})

test('bus and retained dispatch preserve the sealing frame', async () => {
  const f = fixture()
  try {
    const bus = vi.spyOn(f.mux.bus, 'publish').mockResolvedValue()
    const retained = vi.spyOn(f.mux, 'publish').mockResolvedValue({ sequenceID: '1' })
    await f.runtime.buildEpoch()
    await f.runtime.surfaceFor('room').dispatch('typing', { data: {} })
    await f.runtime.surfaceFor('room').dispatch('posted', { data: {} })
    expect(bus.mock.calls[0]?.[0].node).toBe('parent')
    expect(retained.mock.calls[0]?.[0].node).toBe('parent')
    for (const sent of [bus.mock.calls[0]?.[0], retained.mock.calls[0]?.[0]]) {
      expect(sent?.topicID.startsWith('final:')).toBe(true)
    }
  } finally {
    await f.runtime.teardownEpoch()
    await f.mux.dispose()
  }
})

test('cached directed clients cannot publish when the gate closes during wrapping', async () => {
  const f = fixture()
  const sent = vi.spyOn(f.mux.mailbox, 'publish').mockResolvedValue({ sequenceID: '1' })
  try {
    await f.runtime.buildEpoch()
    const client = await f.runtime.surfaceFor('room').to('bob')
    expect(await f.runtime.surfaceFor('room').to('bob')).toBe(client)
    f.wrap.mockImplementationOnce(async (params) => {
      const payload = await f.base.wrap(params)
      f.gate()
      return payload
    })
    await expect(
      client.request('double', { param: {}, signal: AbortSignal.timeout(30) }),
    ).rejects.toThrow()
    expect(sent.mock.calls).toEqual([])
  } finally {
    await f.runtime.teardownEpoch()
    await f.mux.dispose()
  }
})

test('member receive lanes can prepare while publication is gated', async () => {
  const f = fixture()
  try {
    f.gate()
    await f.runtime.buildEpoch()
    expect(f.prepared).toHaveLength(2)
    await expect(f.runtime.surfaceFor('room').dispatch('posted', { data: {} })).rejects.toThrow(
      'gated',
    )
    expect(f.wrap).not.toHaveBeenCalled()
  } finally {
    await f.runtime.teardownEpoch()
    await f.mux.dispose()
  }
})

test('directed requests bind and seal against the final inbox', async () => {
  const f = fixture()
  const sent = vi.spyOn(f.mux.mailbox, 'publish').mockImplementation(async (frame) => {
    f.order.push(`send:${frame.topicID}`)
    return { sequenceID: '1' }
  })
  try {
    await f.runtime.buildEpoch()
    const client = await f.runtime.surfaceFor('room').to('bob')
    await expect(
      client.request('double', { param: {}, signal: AbortSignal.timeout(30) }),
    ).rejects.toThrow()
    const frame = sent.mock.calls[0]?.[0]
    expect(frame?.node).toBe('parent')
    expect(frame?.topicID.startsWith('final:')).toBe(true)
    expect(
      decodeAppAAD(f.base.frameAAD(frame?.payload ?? new Uint8Array()) ?? new Uint8Array())
        ?.topicID,
    ).toBe(frame?.topicID)
    const bindIndex = f.order.indexOf(`bind:${frame?.topicID}`)
    const retainOrSendIndex = f.order.indexOf(`send:${frame?.topicID}`)
    expect(bindIndex).toBeGreaterThanOrEqual(0)
    expect(bindIndex).toBeLessThan(retainOrSendIndex)
  } finally {
    await f.runtime.teardownEpoch()
    await f.mux.dispose()
  }
})
