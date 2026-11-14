import { createMemorySourceWire } from '@kumiai/rpc-conformance'
import { expect, test, vi } from 'vitest'

import { createHostBoundary, cryptoHostMembers, wrapPeerHost } from '../src/host-boundary.js'
import { createGroupPeer } from '../src/peer.js'
import { createFakeCrypto, createTestCompletion } from './fixtures/fake-crypto.js'
import { FakeHub } from './fixtures/fake-hub.js'

function peerParams(keyRetention: number) {
  const hub = new FakeHub()
  const wire = createMemorySourceWire()
  const sourceInvocation = vi.fn(wire.assertInvocation)
  const sourceWire = { ...wire, assertInvocation: sourceInvocation }
  const calls = [
    vi.spyOn(hub, 'subscribe'),
    vi.spyOn(hub, 'unsubscribe'),
    vi.spyOn(hub, 'receive'),
    vi.spyOn(hub, 'fetchTopic'),
    vi.spyOn(hub, 'publish'),
  ]
  return {
    calls,
    sourceInvocation,
    params: {
      sourceWire,
      completion: createTestCompletion(),
      hub,
      crypto: { ...createFakeCrypto({ retainedEpochs: keyRetention }), keyRetention },
      localDID: 'alice',
      protocols: {},
      handlers: {},
    },
  }
}

test.each([33, Number.NaN, -1, 1.5])('createGroupPeer rejects keyRetention %s', async (value) => {
  const { params, calls, sourceInvocation } = peerParams(value)
  let peer: ReturnType<typeof createGroupPeer> | undefined
  let error: unknown
  try {
    try {
      peer = createGroupPeer(params)
    } catch (caught) {
      error = caught
    }
    expect(error).toBeInstanceOf(TypeError)
    expect(error).toHaveProperty(
      'message',
      value > 32
        ? 'Key retention exceeds the departing-topic window'
        : 'Key retention must be a non-negative integer',
    )
    for (const call of calls) expect(call).not.toHaveBeenCalled()
    expect(sourceInvocation).not.toHaveBeenCalled()
  } finally {
    await peer?.dispose()
    await peer?.drained()
  }
})

test('createGroupPeer snapshots a changing keyRetention getter once', async () => {
  const { params } = peerParams(4)
  let reads = 0
  Object.defineProperty(params.crypto, 'keyRetention', {
    get: () => (++reads === 1 ? 4 : 40),
  })
  const peer = createGroupPeer(params)
  try {
    await peer.resync()
    expect(reads).toBe(1)
  } finally {
    await peer.dispose()
    await peer.drained()
  }
})

test('createGroupPeer accepts keyRetention 32', async () => {
  const { params } = peerParams(32)
  const peer = createGroupPeer(params)
  try {
    await expect(peer.resync()).resolves.toBeUndefined()
  } finally {
    await peer.dispose()
    await peer.drained()
  }
})

test('key retention crosses the host boundary as data', () => {
  const boundary = createHostBoundary()
  const host = wrapPeerHost(boundary, { crypto: peerParams(4).params.crypto })
  expect(cryptoHostMembers).toHaveProperty('keyRetention', 'data')
  expect(host.crypto.keyRetention).toBe(4)
  boundary.close()
  expect(host.crypto.keyRetention).toBe(4)
})
