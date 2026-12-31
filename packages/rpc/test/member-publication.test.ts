import { normalizeDID } from '@kokuin/token'
import { encodeFrame as encodeBroadcastFrame, encodeEventFrame } from '@kumiai/broadcast'
import { decodeFrame, encodeFrame } from '@kumiai/hub-tunnel'
import { FakeHub } from '@kumiai/rpc-testing'
import { defer } from '@sozai/async'
import { createRuntime, getScheduler } from '@sozai/runtime'
import { expect, test, vi } from 'vitest'

import { decodeAppAAD, encodeAppAAD } from '../src/app-aad.js'
import { createAppOutboxAcceptance } from '../src/app-outbox.js'
import { decodeDirectedPayload, encodeDirectedPayload } from '../src/directed-tag.js'
import { createHostBoundary } from '../src/host-boundary.js'
import { createHubMux } from '../src/hub-mux.js'
import { createLogDelivery } from '../src/log-delivery.js'
import { createEpochRuntime, type MemberLaneContext } from '../src/peer-epoch.js'
import { defineGroupProtocol } from '../src/protocol.js'
import { inboxTopic } from '../src/topic.js'
import { createFakeCrypto } from './fixtures/fake-crypto.js'
import { createMemoryAppOutbox } from './fixtures/outbox.js'

const installedGeneration = {}

const room = defineGroupProtocol({
  posted: { type: 'event', retain: 'log', data: { type: 'object' } },
  typing: { type: 'event', data: { type: 'object' } },
  double: { type: 'request', param: { type: 'object' }, result: { type: 'object' } },
})

function fixture(
  options: {
    secondProtocol?: boolean
    disposed?: () => boolean
    handler?: () => Promise<object>
  } = {},
) {
  const hub = new FakeHub()
  const order: Array<string> = []
  const subscribe = hub.subscribe.bind(hub)
  vi.spyOn(hub, 'subscribe').mockImplementation((params) => {
    order.push(`retain:${params.topicID}`)
    return subscribe(params)
  })
  const mux = createHubMux({ hub, localDID: 'alice' })
  mux.start()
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
    checkRefusal: async ({ error }) => {
      throw error
    },
    sealingState: async () => state,
    assertPublishing: () => {
      if (gated) throw new Error('gated')
    },
  }
  const seen = vi.fn()
  const prepare = vi.spyOn(member, 'prepare')
  const unwrap = vi.fn(base.unwrap)
  const wrap = vi.fn(base.wrap)
  const runtime = createEpochRuntime({
    boundary: createHostBoundary(),
    mux,
    crypto: { ...base, wrap, unwrap },
    localDID: 'alice',
    protocols: { room, ...(options.secondProtocol ? { other: room } : {}) },
    handlers: {
      room: { posted: () => {}, typing: seen, double: options.handler ?? (() => ({})) },
      other: { posted: () => {}, typing: seen, double: options.handler ?? (() => ({})) },
    },
    suppress: undefined,
    runtime: undefined,
    appLogRetentionSeconds: 60,
    installed: () => ({ anchor: anchor, epoch: 0, generation: installedGeneration }),
    sealBarrier: () => undefined,
    sealError: () => undefined,
    isDisposed: options.disposed ?? (() => false),
    note: () => {},
    requestAppPull: async () => {},
    member,
  })
  return {
    runtime,
    seen,
    prepare,
    member,
    hub,
    order,
    mux,
    wrap,
    unwrap,
    base,
    prepared,
    replace: () => {
      state = { nodeID: 'child', epoch: 2, handle: {} }
      base.setEpoch(2)
    },
    gate: (closed = true) => {
      gated = closed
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
    const entered = defer<void>()
    const release = defer<void>()
    let original: Uint8Array | undefined
    f.wrap.mockImplementationOnce(async (params) => {
      original = await f.base.wrap(params)
      entered.resolve()
      await release.promise
      return original
    })
    const sealing = f.runtime.sealForSegment({ name: 'room', bytes: new Uint8Array([1]) })
    await entered.promise
    f.replace()
    release.resolve()
    const sent = await sealing
    expect(sent.payload).not.toEqual(original)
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
    for (const node of ['parent', 'child']) {
      if (node === 'child') f.replace()
      await f.runtime.surfaceFor('room').dispatch('typing', { data: {} })
      await f.runtime.surfaceFor('room').dispatch('posted', { data: {} })
      for (const sent of [bus.mock.calls.at(-1)?.[0], retained.mock.calls.at(-1)?.[0]]) {
        expect(sent?.node).toBe(node)
        expect(sent?.topicID.startsWith('final:')).toBe(true)
        expect(
          decodeAppAAD(f.base.frameAAD(sent?.payload ?? new Uint8Array()) ?? new Uint8Array())
            ?.topicID,
        ).toBe(sent?.topicID)
      }
    }
    expect(bus.mock.calls[0]?.[0].topicID).toBe(bus.mock.calls[1]?.[0].topicID)
  } finally {
    await f.runtime.teardownEpoch()
    await f.mux.dispose()
  }
})

test('cached directed clients cannot publish when the gate closes during wrapping', async () => {
  const f = fixture()
  const entered = defer<void>()
  const release = defer<void>()
  const controller = new AbortController()
  const sent = vi.spyOn(f.mux.mailbox, 'publish').mockResolvedValue({ sequenceID: '1' })
  try {
    await f.runtime.buildEpoch()
    const client = await f.runtime.surfaceFor('room').to('bob')
    expect(await f.runtime.surfaceFor('room').to('bob')).toBe(client)
    f.wrap.mockImplementationOnce(async (params) => {
      const payload = await f.base.wrap(params)
      entered.resolve()
      await release.promise
      return payload
    })
    const request = client.request('double', { param: {}, signal: controller.signal })
    void request.catch(() => {})
    await entered.promise
    f.gate()
    release.resolve()
    await expect(request).rejects.toThrow()
    expect(sent.mock.calls).toEqual([])
  } finally {
    release.resolve()
    controller.abort()
    await f.runtime.teardownEpoch()
    await f.mux.dispose()
  }
})

test('a refused event is rejected and later sends of its protocol still go out', async () => {
  const f = fixture()
  try {
    await f.runtime.buildEpoch()
    const sent = vi.spyOn(f.mux.bus, 'publish').mockResolvedValue()
    const surface = f.runtime.surfaceFor('room')
    f.gate()
    await expect(surface.dispatch('typing', { data: {} })).rejects.toThrow('gated')
    expect(sent.mock.calls).toEqual([])
    f.gate(false)
    await surface.dispatch('typing', { data: {} })
    expect(sent).toHaveBeenCalledOnce()
  } finally {
    await f.runtime.teardownEpoch()
    await f.mux.dispose()
  }
})

test('a directed session answers later requests after one refused reply', async () => {
  const f = fixture()
  const refused = vi.spyOn(f.member, 'assertPublishing')
  const replies: Array<unknown> = []
  vi.spyOn(f.mux.mailbox, 'publish').mockImplementation(async (sent) => {
    const opened = await f.base.unwrap({ bytes: sent.payload })
    const frame = decodeFrame(decodeDirectedPayload(opened.payload).frame)
    replies.push(frame.kind === 'message' ? frame.body.payload : frame.kind)
    return { sequenceID: '1' }
  })
  const sender = createFakeCrypto({ epoch: f.base.epoch(), localDID: 'bob' })
  try {
    await f.runtime.buildEpoch()
    f.gate()
    await deliverRequest(f, 'room', { sender })
    await vi.waitFor(() => expect(refused).toHaveBeenCalled())
    f.gate(false)
    await deliverRequest(f, 'room', { sender, seq: 1 })
    await vi.waitFor(() =>
      expect(replies).toEqual([expect.objectContaining({ typ: 'result', rid: 'request-1' })]),
    )
  } finally {
    await f.runtime.teardownEpoch()
    await f.mux.dispose()
  }
})

test('a directed client whose request was refused is replaced by the next one', async () => {
  const f = fixture()
  const controller = new AbortController()
  try {
    await f.runtime.buildEpoch()
    const sent = vi.spyOn(f.mux.mailbox, 'publish').mockResolvedValue({ sequenceID: '1' })
    const surface = f.runtime.surfaceFor('room')
    const client = await surface.to('bob')
    f.gate()
    await expect(client.request('double', { param: {} })).rejects.toThrow()
    f.gate(false)
    const next = await surface.to('bob')
    expect(next).not.toBe(client)
    const request = next.request('double', { param: {}, signal: controller.signal })
    void request.catch(() => {})
    await vi.waitFor(() => expect(sent).toHaveBeenCalled())
  } finally {
    controller.abort()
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

test('failed later preparation leaves no abandoned listeners after retry or teardown', async () => {
  const f = fixture({ secondProtocol: true })
  let listeners = 0
  const onInbound = f.mux.onInbound
  const inbound = vi.spyOn(f.mux, 'onInbound').mockImplementation((params) => {
    listeners++
    const unsubscribe = onInbound(params)
    return () => {
      listeners--
      unsubscribe()
    }
  })
  const sender = createFakeCrypto({ epoch: 1, localDID: 'bob' })
  try {
    f.prepare
      .mockImplementationOnce(async () => {})
      .mockImplementationOnce(async () => {})
      .mockRejectedValueOnce(new Error('bind failed'))
    await expect(f.runtime.buildEpoch()).rejects.toThrow('bind failed')
    expect(f.runtime.hasInboxLane()).toBe(false)
    expect(listeners).toBe(0)
    await f.runtime.buildEpoch()
    const topicID = inbound.mock.calls.find(
      ([p]) => p.topicID !== inbound.mock.calls[0]?.[0].topicID,
    )?.[0].topicID
    if (topicID == null) throw new Error('missing protocol subscription')
    const deliver = async () =>
      f.hub.publish({
        senderDID: 'bob',
        topicID,
        payload: await sender.wrap({
          bytes: encodeEventFrame({ prc: 'typing', data: {} }),
          aad: encodeAppAAD({ topicID, intent: 'ephemeral' }),
        }),
      })
    await deliver()
    await vi.waitFor(() => expect(f.seen).toHaveBeenCalledTimes(1))
    await f.runtime.teardownEpoch()
    expect(listeners).toBe(0)
    f.unwrap.mockClear()
    await deliver()
    await f.mux.dispose()
    expect(f.seen).toHaveBeenCalledTimes(1)
    expect(f.unwrap).not.toHaveBeenCalled()
  } finally {
    await f.runtime.teardownEpoch()
    await f.mux.dispose()
  }
})

async function deliverRequest(
  f: ReturnType<typeof fixture>,
  protocol: string,
  { sender = createFakeCrypto({ epoch: f.base.epoch(), localDID: 'bob' }), seq = 0 } = {},
) {
  const topicID = f.order.find((entry) => entry.startsWith('retain:'))?.slice(7)
  if (topicID == null) throw new Error('missing inbox')
  await f.hub.publish({
    senderDID: 'bob',
    topicID,
    payload: await sender.wrap({
      aad: encodeAppAAD({ topicID, intent: 'ephemeral' }),
      bytes: encodeDirectedPayload(
        protocol,
        encodeFrame({
          v: 1,
          sessionID: 'request-session',
          seq,
          kind: 'message',
          body: {
            header: { typ: 'JWT', alg: 'none' },
            payload: {
              typ: 'request',
              rid: seq === 0 ? 'request-id' : `request-${seq}`,
              prc: 'double',
              prm: {},
            },
          },
        }),
      ),
    }),
  })
}

test.each(['room', 'missing'])(
  'real %s replies prepare and seal the final recipient lane after a delayed handler',
  async (protocol) => {
    const entered = defer<void>()
    const release = defer<void>()
    const f = fixture({
      handler: async () => {
        entered.resolve()
        await release.promise
        return {}
      },
    })
    const sent = vi.spyOn(f.mux.mailbox, 'publish').mockImplementation(async (frame) => {
      f.order.push(`send:${frame.topicID}`)
      return { sequenceID: '1' }
    })
    try {
      await f.runtime.buildEpoch()
      if (protocol === 'missing') f.replace()
      await deliverRequest(f, protocol)
      if (protocol === 'room') {
        await entered.promise
        expect(sent).not.toHaveBeenCalled()
        f.replace()
        release.resolve()
      }
      await vi.waitFor(() => expect(sent).toHaveBeenCalledOnce())
      const frame = sent.mock.calls[0]?.[0]
      expect(frame?.node).toBe('child')
      if (frame == null) throw new Error('missing reply')
      const opened = await f.base.unwrap({ bytes: frame.payload })
      const reply = decodeFrame(decodeDirectedPayload(opened.payload).frame)
      expect(reply.kind === 'message' && reply.body.payload.rid).toBe('request-id')
      expect(reply.sessionID).toBe('request-session')
      expect(
        decodeAppAAD(f.base.frameAAD(frame?.payload ?? new Uint8Array()) ?? new Uint8Array())
          ?.topicID,
      ).toBe(frame?.topicID)
      const bindIndex = f.order.indexOf(`bind:${frame?.topicID}`)
      expect(bindIndex).toBeGreaterThanOrEqual(0)
      expect(bindIndex).toBeLessThan(f.order.indexOf(`send:${frame?.topicID}`))
    } finally {
      release.resolve()
      await f.runtime.teardownEpoch()
      await f.mux.dispose()
    }
  },
)

test.each(['room', 'missing'])(
  'real %s delayed replies cannot dispatch when preparation closes the gate',
  async (protocol) => {
    const entered = defer<void>()
    const release = defer<void>()
    const completed = defer<void>()
    const f = fixture()
    const sent = vi.spyOn(f.mux.mailbox, 'publish').mockResolvedValue({ sequenceID: '1' })
    try {
      await f.runtime.buildEpoch()
      f.prepare.mockImplementation(async () => {
        entered.resolve()
        await release.promise
      })
      const check = f.member.assertPublishing
      vi.spyOn(f.member, 'assertPublishing').mockImplementation(() => {
        try {
          check()
        } finally {
          if (sent.mock.calls.length === 0) completed.resolve()
        }
      })
      await deliverRequest(f, protocol)
      await entered.promise
      f.gate()
      release.resolve()
      await vi.waitFor(() => expect(f.member.assertPublishing).toHaveBeenCalledTimes(2))
      await completed.promise
      expect(sent.mock.calls).toEqual([])
    } finally {
      release.resolve()
      await f.runtime.teardownEpoch()
      await f.mux.dispose()
    }
  },
)

test.each(['typing', 'posted'])(
  'real %s dispatch checks the gate after held preparation',
  async (procedure) => {
    const f = fixture()
    const entered = defer<void>()
    const release = defer<void>()
    const sent = vi.spyOn(f.mux, 'publish').mockResolvedValue({ sequenceID: '1' })
    const bus = vi.spyOn(f.mux.bus, 'publish').mockResolvedValue()
    try {
      await f.runtime.buildEpoch()
      f.prepare.mockImplementation(async () => {
        entered.resolve()
        await release.promise
      })
      const dispatch = f.runtime.surfaceFor('room').dispatch(procedure, { data: {} })
      void dispatch.catch(() => {})
      await entered.promise
      f.gate()
      release.resolve()
      await expect(dispatch).rejects.toThrow('gated')
      expect(sent.mock.calls).toEqual([])
      expect(bus.mock.calls).toEqual([])
    } finally {
      release.resolve()
      await f.runtime.teardownEpoch()
      await f.mux.dispose()
    }
  },
)

test('recipient spelling is normalized before binding and frame addressing', async () => {
  const f = fixture()
  const spelling = 'did:peer:4zABC:eyJ'
  const sent = vi.spyOn(f.mux.mailbox, 'publish').mockResolvedValue({ sequenceID: '1' })
  const controller = new AbortController()
  const normalized = normalizeDID(spelling)
  expect(normalized).not.toBe(spelling)
  try {
    await f.runtime.buildEpoch()
    const client = await f.runtime.surfaceFor('room').to(spelling)
    expect(await f.runtime.surfaceFor('room').to(normalized)).toBe(client)
    const request = client
      .request('double', { param: {}, signal: controller.signal })
      .catch(() => {})
    await vi.waitFor(() => expect(sent).toHaveBeenCalledOnce())
    const topicID = `final:${inboxTopic({ secret: new Uint8Array(32).fill(1), epoch: 1, memberDID: normalized })}`
    expect(sent.mock.calls[0]?.[0].topicID).toBe(topicID)
    expect(f.order.indexOf(`bind:${topicID}`)).toBeGreaterThanOrEqual(0)
    controller.abort()
    await request
  } finally {
    await f.runtime.teardownEpoch()
    await f.mux.dispose()
  }
})

test('outbox uses real member sealing after node replacement with an unchanged anchor', async () => {
  const f = fixture()
  const queue = createAppOutboxAcceptance({
    scheduler: getScheduler(createRuntime()),
    outbox: createMemoryAppOutbox(),
    limit: 10,
    admission: () => ({ admissible: true, epoch: 1 }),
  })
  const floor = { epoch: 1, position: null, covered: true }
  const sent = defer<{ topicID: string; payload: Uint8Array; node?: string }>()
  const delivery = createLogDelivery({
    queue,
    ready: async () => {},
    floor: () => floor,
    held: () => false,
    probe: async () => ({ head: null, oldest: null, messages: [], gap: false }),
    pull: async () => true,
    heal: async () => {},
    seal: async () => ({
      ...(await f.runtime.sealForSegment({
        name: 'room',
        bytes: encodeEventFrame({ prc: 'posted', data: {} }),
        intent: 'log',
      })),
      floor,
    }),
    put: async () => {},
    assertPublishing: f.member.assertPublishing,
    publish: async (frame) => {
      sent.resolve(frame)
    },
    remove: async () => {},
    clear: async () => {},
    cleared: () => {},
    deliveredWindowMs: 1000,
    deliveredLimit: 10,
  })
  try {
    await queue.ready()
    await queue.accept({ protocol: 'room', prc: 'posted', data: new Uint8Array() })
    f.replace()
    delivery.trigger()
    const frame = await sent.promise
    expect(frame.node).toBe('child')
    expect(decodeAppAAD(f.base.frameAAD(frame.payload) ?? new Uint8Array())).toEqual({
      topicID: frame.topicID,
      intent: 'log',
    })
  } finally {
    delivery.close()
    queue.close()
    await f.mux.dispose()
  }
})

test.each([false, true])(
  'bus responders seal delayed replies with current member identity (gated: %s)',
  async (gated) => {
    const entered = defer<void>()
    const release = defer<void>()
    const f = fixture({
      handler: async () => {
        entered.resolve()
        await release.promise
        return {}
      },
    })
    const sent = vi.spyOn(f.mux.bus, 'publish').mockResolvedValue()
    const checked = vi.spyOn(f.member, 'assertPublishing')
    try {
      await f.runtime.buildEpoch()
      const topicID = f.order.filter((e) => e.startsWith('retain:'))[1]?.slice(7)
      if (topicID == null) throw new Error('missing protocol lane')
      const sender = createFakeCrypto({ epoch: 1, localDID: 'bob' })
      await f.hub.publish({
        senderDID: 'bob',
        topicID,
        payload: await sender.wrap({
          aad: encodeAppAAD({ topicID, intent: 'ephemeral' }),
          bytes: encodeBroadcastFrame({
            payload: {
              typ: 'ctrl',
              prc: 'double',
              data: { kind: 'req', rid: 'bus-request', prm: {} },
            },
          }),
        }),
      })
      await entered.promise
      expect(sent.mock.calls).toEqual([])
      if (gated) f.gate()
      else f.replace()
      release.resolve()
      if (gated) {
        await vi.waitFor(() => expect(checked).toHaveBeenCalled())
        expect(sent.mock.calls).toEqual([])
      } else {
        await vi.waitFor(() => expect(sent).toHaveBeenCalledOnce())
        expect(sent.mock.calls[0]?.[0].node).toBe('child')
      }
    } finally {
      release.resolve()
      await f.runtime.teardownEpoch()
      await f.mux.dispose()
    }
  },
)

test('disposal during preparation constructs no further runtime listeners', async () => {
  let disposed = false
  const f = fixture({ disposed: () => disposed })
  const entered = defer<void>()
  const release = defer<void>()
  const inbound = vi.spyOn(f.mux, 'onInbound')
  try {
    f.prepare.mockImplementationOnce(async () => {
      entered.resolve()
      await release.promise
    })
    const building = f.runtime.buildEpoch()
    await entered.promise
    disposed = true
    release.resolve()
    await expect(building).rejects.toThrow('Peer is disposed')
    expect(inbound).not.toHaveBeenCalled()
    expect(f.runtime.hasInboxLane()).toBe(false)
  } finally {
    release.resolve()
    await f.runtime.teardownEpoch()
    await f.mux.dispose()
  }
})
