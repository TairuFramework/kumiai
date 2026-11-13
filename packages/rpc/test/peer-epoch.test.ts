import { createMemorySourceWire } from '@kumiai/rpc-conformance'
import { describe, expect, test, vi } from 'vitest'

import type { Anchor } from '../src/anchor.js'
import type * as Directed from '../src/directed.js'
import { PeerDisposedError } from '../src/errors.js'
import { createHostBoundary } from '../src/host-boundary.js'
import { createHubMux } from '../src/hub-mux.js'
import { createOpenOnceInventory } from '../src/open-once.js'
import { createEpochRuntime } from '../src/peer-epoch.js'
import { createFakeCrypto, createTestCompletion } from './fixtures/fake-crypto.js'
import { FakeHub } from './fixtures/fake-hub.js'

const captured = vi.hoisted(() => ({
  sealReply: undefined as undefined | ((did: string, bytes: Uint8Array) => Promise<unknown>),
}))
vi.mock('../src/directed.js', async (original) => {
  const module = await original<typeof Directed>()
  return {
    ...module,
    createUnroutedTagResponder: (
      params: Parameters<typeof module.createUnroutedTagResponder>[0],
    ) => {
      captured.sealReply = params.sealReply
      return module.createUnroutedTagResponder(params)
    },
  }
})

describe('directed reply lifecycle', () => {
  test('directed reply disposal ends anchor-change retries', async () => {
    const crypto = createFakeCrypto({ epoch: 1, localDID: 'local' })
    let resume!: () => void
    let entered!: () => void
    const paused = new Promise<void>((r) => {
      resume = r
    })
    const started = new Promise<void>((r) => {
      entered = r
    })
    const wrap = crypto.wrap.bind(crypto)
    const wraps = vi.spyOn(crypto, 'wrap').mockImplementation(async (...args) => {
      entered()
      await paused
      return wrap(...args)
    })
    const hub = new FakeHub()
    const publish = vi.spyOn(hub, 'publish')
    const mux = createHubMux({ sourceWire: createMemorySourceWire(), hub, localDID: 'local' })
    let disposed = false
    let at: Anchor = { epoch: 1, secret: new Uint8Array(32).fill(7) }
    const epoch = createEpochRuntime({
      inventory: createOpenOnceInventory(),
      boundary: createHostBoundary(),
      mux,
      crypto,
      localDID: 'local',
      protocols: {},
      handlers: {},
      completion: createTestCompletion(),
      suppress: undefined,
      runtime: undefined,
      appLogRetentionSeconds: 100,
      anchor: () => at,
      sealBarrier: () => undefined,
      sealError: () => undefined,
      isDisposed: () => disposed,
      safetyHold: () => null,
      note: () => {},
      requestAppPull: async () => {},
    })
    try {
      await epoch.buildEpoch()
      if (!captured.sealReply) throw new Error('Missing directed reply callback')
      const reply = captured.sealReply('recipient', new Uint8Array([1])).catch((e: unknown) => e)
      await started
      at = { epoch: 2, secret: new Uint8Array(32).fill(8) }
      disposed = true
      resume()
      const result = await reply
      expect(wraps, 'disposal prevents the next anchor retry wrap').toHaveBeenCalledTimes(1)
      expect(result).toBeInstanceOf(PeerDisposedError)
      expect(publish).toHaveBeenCalledTimes(0)
    } finally {
      resume()
      await epoch.teardownEpoch()
      await mux.dispose()
    }
  })
})
