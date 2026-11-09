import { LOG_FORKED, LOG_TOO_LARGE, MAX_EPOCH_EVENTS, MAX_LOG_EVENTS } from '@kokuin/controller'
import { type CryptoProvider, nobleCrypto } from '@kokuin/crypto'
import { encode, mlsMessageEncoder } from 'ts-mls'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import { restoreGroup } from '../src/group-create.js'
import type { GroupHandle } from '../src/group-handle.js'
import { mergeLifecycleProofLogs } from '../src/lifecycle-proof.js'
import * as registry from '../src/registry.js'
import { buildEpoch } from './fixtures/controller-epoch.js'
import {
  agent,
  controllerID,
  lowLevelWelcome,
  pipelineGroup,
  rawCommit,
  timedBinding,
} from './fixtures/lifecycle-pipeline.js'

beforeEach(() => {
  vi.spyOn(Date, 'now').mockReturnValue(100_000)
})
afterEach(() => vi.restoreAllMocks())

async function pair(crypto?: CryptoProvider, epochEvents = false) {
  const controllerLog = epochEvents ? (await buildEpoch({ members: 1 })).log : undefined
  const { group } = await pipelineGroup({ controllerLog })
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

test.each([
  { durable: true, failAt: 2, proofMessage: false },
  { durable: false, failAt: 2, proofMessage: false },
  { durable: true, failAt: 3, proofMessage: false },
  { durable: false, failAt: 3, proofMessage: false },
  { durable: true, failAt: 2, proofMessage: true },
  { durable: false, failAt: 2, proofMessage: true },
])(
  'verification $failAt after epoch advancement preserves provider failure and rolls back (persist: $durable, proof message: $proofMessage)',
  async ({ durable, failAt, proofMessage }) => {
    const failure = new Error(
      proofMessage
        ? `${LOG_FORKED}: ${controllerID}`
        : 'Native crypto request failed during later refold verification',
    )
    let receiving: GroupHandle | undefined
    let verifications = 0
    const assertBackend = () => {
      if (receiving?.epoch === 2n && ++verifications === failAt) throw failure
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
    const { receiver, message } = await pair(crypto, failAt > 2)
    receiving = receiver
    const state = receiver.state
    const checkpoint = structuredClone(state)
    const previousRegistry = receiver.registry
    const ledger = receiver.ledger
    const roster = receiver.roster
    const admission = receiver.sendAdmission()
    expect(previousRegistry.controllers.size).toBe(1)
    const persist = vi.fn()
    await expect(
      receiver.processMessage({ message, ...(durable ? { persist } : {}) }),
    ).rejects.toBe(failure)
    expect(verifications).toBe(failAt)
    expect(persist).not.toHaveBeenCalled()
    expect(receiver.state).toBe(state)
    expect(receiver.state).toEqual(checkpoint)
    expect(receiver.epoch).toBe(1n)
    expect(receiver.registry).toBe(previousRegistry)
    expect(receiver.registry.controllers.size).toBe(1)
    expect(receiver.ledger).toBe(ledger)
    expect(receiver.roster).toBe(roster)
    expect(receiver.sendAdmission()).toEqual(admission)
    receiving = undefined
    await receiver.processMessage({ message, ...(durable ? { persist } : {}) })
    expect(receiver.epoch).toBe(2n)
    expect(receiver.registry.controllers.size).toBe(1)
    expect(persist).toHaveBeenCalledTimes(durable ? 1 : 0)
  },
)

test('lifecycle proof merge preserves a provider error resembling a log-limit refusal', async () => {
  const { receiver } = await pair()
  const log = [...receiver.registry.controllers.values()][0]?.recordedLog
  const controller = receiver.anchor.controller
  if (log == null || controller == null) throw new Error('Missing recorded controller log')
  const failure = new Error(`${LOG_TOO_LARGE}: provider queue full`)
  const crypto: CryptoProvider = {
    ...nobleCrypto,
    verifyBatch: async () => {
      throw failure
    },
  }
  await expect(mergeLifecycleProofLogs(controller, log, log, { crypto })).rejects.toBe(failure)
})

test('a returned verification refusal inside authoritative ingestion still drops the proof', async () => {
  const { receiver } = await pair()
  let verifications = 0
  const crypto: CryptoProvider = {
    ...nobleCrypto,
    verifyBatch: async (items) => {
      if (++verifications === 2) return items.map(() => false)
      return await nobleCrypto.verifyBatch(items)
    },
  }
  const onDrop = vi.fn()
  const folded = await registry.foldControl({
    entries: [...receiver.ledger],
    anchor: receiver.anchor,
    groupID: receiver.groupID,
    crypto,
    onDrop,
  })
  expect(verifications).toBe(2)
  expect(folded.registry.controllers.size).toBe(0)
  expect(onDrop).toHaveBeenCalledExactlyOnceWith({
    entryID: receiver.ledger[0]?.entryID,
    type: registry.DEVICE_ENTRY_TYPE,
    reason: 'invalid lifecycle proof',
  })
})

test.each(['first', 'second'] as const)(
  'lifecycle proof merge rejects an oversized %s log before verification',
  async (side) => {
    const { did, log } = await buildEpoch({ members: 1 })
    const event = log.events[0]
    if (event == null) throw new Error('Missing epoch event')
    const oversized = {
      chain: log.chain,
      events: Array.from({ length: MAX_EPOCH_EVENTS + 2 + MAX_LOG_EVENTS }, () => event),
    }
    const verifyBatch = vi.fn(nobleCrypto.verifyBatch)
    const crypto = { ...nobleCrypto, verifyBatch }
    await expect(
      mergeLifecycleProofLogs(
        did,
        side === 'first' ? oversized : log,
        side === 'second' ? oversized : log,
        { crypto },
      ),
    ).rejects.toMatchObject({ name: 'RevokeProofError', reason: 'too-large' })
    expect(verifyBatch).not.toHaveBeenCalled()
  },
)
