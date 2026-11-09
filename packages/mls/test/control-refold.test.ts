import { type CryptoProvider, nobleCrypto } from '@kokuin/crypto'
import { encode, mlsMessageEncoder } from 'ts-mls'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import { restoreGroup } from '../src/group-create.js'
import type { GroupHandle } from '../src/group-handle.js'
import * as registry from '../src/registry.js'
import {
  agent,
  lowLevelWelcome,
  pipelineGroup,
  rawCommit,
  timedBinding,
} from './fixtures/lifecycle-pipeline.js'

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(100_000)
})
afterEach(() => vi.restoreAllMocks())

async function pair(crypto?: CryptoProvider) {
  const { group } = await pipelineGroup()
  const peer = agent(51)
  const { author, joined } = await lowLevelWelcome(
    group,
    peer,
    await timedBinding({ identity: peer, iat: 90, exp: 190 }),
  )
  const receiver = await restoreGroup({
    state: structuredClone(joined.state),
    credential: joined.credential,
    ledgerEntries: joined.ledgerTokens,
    options: { crypto, commitPolicy: () => 'accept' },
  })
  const commit = await rawCommit({ group: author })
  return { receiver, message: encode(mlsMessageEncoder, commit.commit) }
}

test.each([true, false])(
  'a provider failure in the final control refold rolls back receive (persist: %s)',
  async (durable) => {
    const failure = new Error('Native crypto request failed during final refold')
    let receiving: GroupHandle | undefined
    const assertBackend = () => {
      if (receiving?.epoch === 2n) throw failure
    }
    const crypto: CryptoProvider = {
      ...nobleCrypto,
      verify: async (item) => {
        assertBackend()
        return await nobleCrypto.verify(item)
      },
      verifyBatch: async (items) => {
        assertBackend()
        return await nobleCrypto.verifyBatch(items)
      },
    }
    const { receiver, message } = await pair(crypto)
    receiving = receiver
    const state = receiver.state
    const checkpoint = structuredClone(state)
    const registry = receiver.registry
    expect(registry.controllers.size).toBe(1)
    const persist = vi.fn()
    await expect(
      receiver.processMessage({ message, ...(durable ? { persist } : {}) }),
    ).rejects.toBe(failure)
    expect(persist).not.toHaveBeenCalled()
    expect(receiver.state).toBe(state)
    expect(receiver.state).toEqual(checkpoint)
    expect(receiver.epoch).toBe(1n)
    expect(receiver.registry).toBe(registry)
    expect(receiver.registry.controllers.size).toBe(1)
    // The retained checkpoint is usable after the backend recovers.
    receiving = undefined
    await receiver.processMessage({ message, ...(durable ? { persist } : {}) })
    expect(receiver.epoch).toBe(2n)
    expect(receiver.registry.controllers.size).toBe(1)
  },
)

test.each([true, false])(
  'an escaping async control projection rolls back receive (persist: %s)',
  async (durable) => {
    const { receiver, message } = await pair()
    const failure = new Error('Control projection unavailable')
    const fold = registry.foldControl
    const projection = vi.spyOn(registry, 'foldControl').mockImplementation(async (params) => {
      if (receiver.epoch === 2n) throw failure
      return await fold(params)
    })
    const state = receiver.state
    const checkpoint = structuredClone(state)
    const previousRegistry = receiver.registry
    const persist = vi.fn()
    try {
      await expect(
        receiver.processMessage({ message, ...(durable ? { persist } : {}) }),
      ).rejects.toBe(failure)
      expect(persist).not.toHaveBeenCalled()
      expect(receiver.state).toBe(state)
      expect(receiver.state).toEqual(checkpoint)
      expect(receiver.epoch).toBe(1n)
      expect(receiver.registry).toBe(previousRegistry)
    } finally {
      projection.mockRestore()
    }
    await receiver.processMessage({ message, ...(durable ? { persist } : {}) })
    expect(receiver.epoch).toBe(2n)
  },
)
