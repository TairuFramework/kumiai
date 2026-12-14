import { EpochKeyMismatchError, NodeUnknownError, RateLimitedError } from '@kumiai/hub-protocol'
import { afterEach, expect, test, vi } from 'vitest'

import {
  AdoptionProtocolError,
  ControllerMismatchError,
  RollbackSuspectedError,
} from '../src/index.js'
import { adoptionFixture } from './fixtures/adoption-coordinator.js'
import { deferred } from './fixtures/single-connection-host.js'

afterEach(() => vi.useRealTimers())

test.each(['startup', 'reconnect', 'adoptedRotation'] as const)(
  'a transient %s failure retries and opens publication without any records',
  async (trigger) => {
    vi.useFakeTimers()
    const f = await adoptionFixture()
    await f.storage.port.clear(f.record.publishID)
    const info = f.chain.info
    f.chain.info = async () => {
      throw new RateLimitedError('slow')
    }
    const c = f.create()
    await expect(c.reconcile({ trigger })).rejects.toThrow('slow')
    expect(c.state()).toBe('blocked')
    expect(vi.getTimerCount()).toBe(1)
    f.chain.info = info
    await vi.advanceTimersByTimeAsync(60_000)
    await c.drained()
    expect(c.state()).toBe('ready')
    expect(vi.getTimerCount()).toBe(0)
  },
)

test('an unknown chain without records keeps retrying and reports timer errors', async () => {
  vi.useFakeTimers()
  const f = await adoptionFixture()
  await f.storage.port.clear(f.record.publishID)
  const info = f.chain.info
  f.chain.info = async () => {
    throw new NodeUnknownError('unregistered')
  }
  const c = f.create()
  expect(await c.reconcile({ trigger: 'startup' })).toEqual({ state: 'blocked', pending: 0 })
  expect(vi.getTimerCount()).toBe(1)
  await vi.advanceTimersByTimeAsync(2_000)
  await c.drained()
  expect(f.errors).toHaveLength(1)
  expect(vi.getTimerCount()).toBe(1)
  f.chain.info = info
  await vi.advanceTimersByTimeAsync(4_000)
  await c.drained()
  expect(c.state()).toBe('ready')
})

test('an unknown chain is rollback with a proof even when no duties remain', async () => {
  const f = await adoptionFixture()
  await f.storage.port.clear(f.record.publishID)
  f.params.readProved = async () => ({
    audience: f.record.audience,
    chainID: f.chainID,
    nodeID: f.record.childNodeID,
    epoch: 1,
  })
  f.chain.info = async () => {
    throw new NodeUnknownError('gone')
  }
  const c = f.create()
  await expect(c.reconcile({ trigger: 'startup' })).rejects.toBeInstanceOf(RollbackSuspectedError)
  await c.drained()
  expect(f.notices).toContainEqual(
    expect.objectContaining({ kind: 'rollbackSuspected', nodeID: f.record.childNodeID, epoch: 1 }),
  )
})

test('a failed submission recheck preserves ready state and retries once through onError', async () => {
  vi.useFakeTimers()
  const f = await adoptionFixture()
  f.sign(async () => {
    f.chain.info = async () => {
      throw new RateLimitedError('slow')
    }
    return { alg: 'Ed25519', bytes: new Uint8Array(64) }
  })
  const c = f.create()
  await c.reconcile({ trigger: 'startup' })
  await c.drained()
  expect(c.state()).toBe('ready')
  expect(f.errors).toHaveLength(1)
  expect(vi.getTimerCount()).toBe(1)
})

test.each(['algorithm', 'signature', 'unusable'] as const)(
  'a %s signer fault waits for a lifecycle trigger',
  async (kind) => {
    vi.useFakeTimers()
    const f = await adoptionFixture()
    f.sign(async () => {
      if (kind === 'algorithm')
        return Object.assign(
          { alg: 'Ed25519' as const, bytes: new Uint8Array(64) },
          { alg: 'unknown' },
        )
      if (kind === 'unusable')
        return Object.assign(
          { alg: 'Ed25519' as const, bytes: new Uint8Array(64) },
          { value: () => {} },
        )
      return { alg: 'Ed25519', bytes: new Uint8Array(64) }
    })
    const c = f.create()
    await c.reconcile({ trigger: 'startup' })
    await c.drained()
    expect(c.state()).toBe('ready')
    expect(f.errors).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(60_000)
    await c.drained()
    expect(f.requests).toHaveLength(1)
    await c.reconcile({ trigger: 'reconnect' })
    await c.drained()
    expect(f.requests).toHaveLength(2)
  },
)

test('a real security block survives timer checks until a lifecycle check succeeds', async () => {
  vi.useFakeTimers()
  const f = await adoptionFixture()
  f.chain.control = async () => JSON.parse('{}')
  const c = f.create()
  await c.reconcile({ trigger: 'startup' })
  await c.drained()
  expect(c.state()).toBe('blocked')
  await c.reconcile({ trigger: 'timer' })
  await c.drained()
  expect(c.state()).toBe('blocked')
  expect(f.requests).toHaveLength(1)
  f.sign(async () => null)
  await c.reconcile({ trigger: 'reconnect' })
  await c.drained()
  expect(c.state()).toBe('ready')
})

test('a running check resolves disposed after its callback unwinds', async () => {
  const f = await adoptionFixture()
  const entered = deferred<void>()
  const release = deferred<void>()
  f.params.catchUp = async () => {
    entered.resolve()
    await release.promise
    return 'complete'
  }
  const c = f.create()
  const result = c.reconcile({ trigger: 'startup' })
  await entered.promise
  c.dispose()
  release.resolve()
  expect(await result).toEqual({ state: 'disposed', pending: 0 })
  await c.drained()
})

test('a settled record is not offered to the signer after the lane barrier', async () => {
  const f = await adoptionFixture()
  const c = f.create()
  await f.runInLane(async () => {
    await c.checkInLane({ trigger: 'startup' })
    await f.storage.port.clear(f.record.publishID)
  })
  await c.drained()
  expect(f.requests).toEqual([])
  expect(f.errors).toEqual([])
})

test('malformed stored records identify their durable publish ID', async () => {
  const f = await adoptionFixture()
  await f.storage.port.clear(f.record.publishID)
  await f.storage.port.put({ ...f.record, parentEpoch: -1 })
  const c = f.create()
  await expect(c.reconcile({ trigger: 'startup' })).rejects.toThrow(f.record.publishID)
  expect(c.state()).toBe('blocked')
})

test('typed security errors expose immutable diagnostic data', () => {
  const mismatch = new ControllerMismatchError({ hubIndex: 2, localIndex: 1 })
  const rollback = new RollbackSuspectedError({ nodeID: 'node', epoch: 3 })
  expect(mismatch).toMatchObject({ hubIndex: 2, localIndex: 1 })
  expect(rollback).toMatchObject({ nodeID: 'node', epoch: 3 })
  expect(new AdoptionProtocolError({ message: 'broken' }).message).toBe('broken')
})

test('a transient lifecycle recovery after a security block retains its recovery retry', async () => {
  vi.useFakeTimers()
  const f = await adoptionFixture()
  f.chain.control = async () => JSON.parse('{}')
  const c = f.create()
  await c.reconcile({ trigger: 'startup' })
  await c.drained()
  expect(c.state()).toBe('blocked')
  const info = f.chain.info
  f.chain.info = async () => {
    throw new RateLimitedError('recovery unavailable')
  }
  await expect(c.reconcile({ trigger: 'reconnect' })).rejects.toThrow('recovery unavailable')
  expect(c.state()).toBe('blocked')
  expect(vi.getTimerCount()).toBe(1)
  f.chain.info = info
  f.sign(async () => null)
  await vi.advanceTimersByTimeAsync(60_000)
  await c.drained()
  expect(c.state()).toBe('ready')
})

test('a typed protocol error thrown by the signer does not create a security block', async () => {
  vi.useFakeTimers()
  const f = await adoptionFixture()
  f.sign(async () => {
    throw new AdoptionProtocolError({ message: 'signer unavailable' })
  })
  const c = f.create()
  await c.reconcile({ trigger: 'startup' })
  await c.drained()
  expect(c.state()).toBe('ready')
  expect(f.errors).toHaveLength(1)
  expect(vi.getTimerCount()).toBe(1)
})

test('a child state change does not retry a faulty signature for unchanged statement and key', async () => {
  vi.useFakeTimers()
  const f = await adoptionFixture()
  f.sign(async () => ({ alg: 'Ed25519', bytes: new Uint8Array(64) }))
  const c = f.create()
  await c.reconcile({ trigger: 'startup' })
  await c.drained()
  const info = f.chain.info
  f.chain.info = async (params) => {
    const result = await info(params)
    return {
      ...result,
      ...(result.nodes == null
        ? {}
        : {
            nodes: result.nodes.map((node) =>
              node.nodeID === f.record.childNodeID ? { ...node, state: 'dead' as const } : node,
            ),
          }),
    }
  }
  await vi.advanceTimersByTimeAsync(60_000)
  await c.drained()
  expect(f.requests).toHaveLength(1)
  expect(f.errors).toHaveLength(1)
})

test.each(['store', 'replay', 'catchUp'] as const)(
  'transient timer %s errors restore publication and retry once',
  async (phase) => {
    vi.useFakeTimers()
    const f = await adoptionFixture()
    f.sign(async () => null)
    const c = f.create()
    await c.reconcile({ trigger: 'startup' })
    await c.drained()
    let fail = true
    const transient = () => {
      if (fail) {
        fail = false
        throw new Error('temporary failure')
      }
    }
    if (phase === 'store') {
      const list = f.storage.port.list
      f.storage.port.list = async () => {
        transient()
        return list()
      }
    }
    if (phase === 'replay')
      f.params.replayJournal = async () => {
        transient()
      }
    if (phase === 'catchUp')
      f.params.catchUp = async () => {
        transient()
        return 'complete'
      }
    await vi.advanceTimersByTimeAsync(60_000)
    await c.drained()
    expect(c.state()).toBe('ready')
    expect(f.errors).toHaveLength(1)
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(120_000)
    await c.drained()
    expect(c.state()).toBe('ready')
    expect(f.requests).toHaveLength(2)
  },
)

test('epoch key refusal blocks and reports its child until a lifecycle recovery succeeds', async () => {
  vi.useFakeTimers()
  const f = await adoptionFixture()
  f.chain.control = async () => {
    throw new EpochKeyMismatchError('wrong epoch key')
  }
  const c = f.create()
  await c.reconcile({ trigger: 'startup' })
  await c.drained()
  expect(c.state()).toBe('blocked')
  expect(f.errors).toHaveLength(1)
  expect(f.notices).toContainEqual(
    expect.objectContaining({ kind: 'epochKeyMismatch', nodeID: f.record.childNodeID }),
  )
  expect(vi.getTimerCount()).toBe(0)
})

test('observing a cleared duty forgets its signer fault before the publish ID is reused', async () => {
  const f = await adoptionFixture()
  f.sign(async () => ({ alg: 'Ed25519', bytes: new Uint8Array(64) }))
  const c = f.create()
  await c.reconcile({ trigger: 'startup' })
  await c.drained()
  await f.storage.port.clear(f.record.publishID)
  await c.reconcile({ trigger: 'timer' })
  await c.drained()
  await f.storage.port.put(f.record)
  await c.reconcile({ trigger: 'timer' })
  await c.drained()
  expect(f.requests).toHaveLength(2)
})

test('disposal prevents a queued check from beginning any store read', async () => {
  const f = await adoptionFixture()
  const entered = deferred<void>()
  const release = deferred<void>()
  const blocker = f.runInLane(async () => {
    entered.resolve()
    await release.promise
  })
  await entered.promise
  let reads = 0
  const list = f.storage.port.list
  f.storage.port.list = async () => {
    reads++
    return list()
  }
  const c = f.create()
  const result = c.reconcile({ trigger: 'startup' })
  c.dispose()
  release.resolve()
  await blocker
  expect(await result).toEqual({ state: 'disposed', pending: 0 })
  await c.drained()
  expect(reads).toBe(0)
})

test('a protocol rejection from an already started control cannot replace disposed state', async () => {
  const f = await adoptionFixture()
  const entered = deferred<void>()
  const release = deferred<void>()
  f.chain.control = async () => {
    entered.resolve()
    await release.promise
    throw new AdoptionProtocolError({ message: 'late failure' })
  }
  const c = f.create()
  await c.reconcile({ trigger: 'startup' })
  await entered.promise
  c.dispose()
  release.resolve()
  await c.drained()
  expect(c.state()).toBe('disposed')
  expect(f.errors).toEqual([])
})

test('an unresolved lifecycle check retains its security block until recovery succeeds', async () => {
  const f = await adoptionFixture()
  const info = f.chain.info
  f.chain.info = async () => {
    throw new AdoptionProtocolError({ message: 'invalid chain' })
  }
  const c = f.create()
  await expect(c.reconcile({ trigger: 'startup' })).rejects.toThrow('invalid chain')
  f.chain.info = async () => {
    throw new NodeUnknownError('chain unavailable')
  }
  expect(await c.reconcile({ trigger: 'reconnect' })).toEqual({ state: 'blocked', pending: 1 })
  f.chain.info = info
  f.sign(async () => null)
  expect(await c.reconcile({ trigger: 'hostRequest' })).toEqual({ state: 'blocked', pending: 1 })
  await c.drained()
  expect(f.requests).toEqual([])
  expect(await c.reconcile({ trigger: 'reconnect' })).toEqual({ state: 'ready', pending: 1 })
  await c.drained()
  expect(f.requests).toHaveLength(1)
})
