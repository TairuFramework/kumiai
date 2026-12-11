import { RateLimitedError } from '@kumiai/hub-protocol'
import { ed25519 } from '@noble/curves/ed25519.js'
import { afterEach, expect, test, vi } from 'vitest'

import { AdoptionProtocolError } from '../src/index.js'
import { adoptionFixture, adoptionKey } from './fixtures/adoption-coordinator.js'
import { deferred } from './fixtures/single-connection-host.js'

afterEach(() => vi.useRealTimers())

test('host approval after null signs a fresh statement and settles the duty', async () => {
  const f = await adoptionFixture()
  f.sign(async () => null)
  const c = f.create()
  await c.reconcile({ trigger: 'startup' })
  await c.drained()
  const first = f.requests[0]
  f.advanceSequence()
  f.sign(async (request) => {
    return { alg: 'Ed25519', bytes: ed25519.sign(request.statement, adoptionKey(5).secretKey) }
  })
  expect(await c.reconcile({ trigger: 'hostRequest' })).toEqual({ state: 'ready', pending: 1 })
  await c.drained()
  expect(f.requests).toHaveLength(2)
  expect(f.requests[1]?.statement).not.toEqual(first?.statement)
  expect(f.controls).toHaveLength(1)
  expect(await f.storage.port.list()).toEqual([])
  expect(f.errors).toEqual([])
})

test('host approval retries a signer fault with the same statement and key', async () => {
  const f = await adoptionFixture()
  f.sign(async () => ({ alg: 'Ed25519', bytes: new Uint8Array(64) }))
  const c = f.create()
  await c.reconcile({ trigger: 'startup' })
  await c.drained()
  f.sign(async (request) => {
    return { alg: 'Ed25519', bytes: ed25519.sign(request.statement, adoptionKey(5).secretKey) }
  })
  await c.reconcile({ trigger: 'hostRequest' })
  await c.drained()
  expect(f.requests).toHaveLength(2)
  expect(f.controls).toHaveLength(1)
  expect(f.errors).toHaveLength(1)
})

test.each(['null', 'fault'] as const)(
  'host approval arriving before the coordinator handles %s is retained',
  async (outcome) => {
    const f = await adoptionFixture()
    const c = f.create()
    let approval: Promise<unknown> | undefined
    f.sign(async (request) => {
      if (f.requests.length === 1) {
        approval = c.reconcile({ trigger: 'hostRequest' })
        await approval
        return outcome === 'null' ? null : { alg: 'Ed25519', bytes: new Uint8Array(64) }
      }
      return { alg: 'Ed25519', bytes: ed25519.sign(request.statement, adoptionKey(5).secretKey) }
    })
    await c.reconcile({ trigger: 'startup' })
    await c.drained()
    await approval
    expect(f.requests).toHaveLength(2)
    expect(f.controls).toHaveLength(1)
    expect(await f.storage.port.list()).toEqual([])
  },
)

test.each([false, true])(
  'host requests during an open signer coalesce, disposal=%s',
  async (dispose) => {
    const f = await adoptionFixture()
    let laneCalls = 0
    f.params.runInLane = (work) => {
      laneCalls++
      return f.runInLane(work)
    }
    const entered = deferred<void>()
    const release = deferred<null>()
    f.sign(async () => {
      if (f.requests.length === 1) {
        entered.resolve()
        return release.promise
      }
      return null
    })
    const c = f.create()
    await c.reconcile({ trigger: 'startup' })
    await entered.promise
    await Promise.all(Array.from({ length: 5 }, () => c.reconcile({ trigger: 'hostRequest' })))
    expect(f.requests).toHaveLength(1)
    await f.runInLane(async () => {})
    if (dispose) c.dispose()
    const before = laneCalls
    release.resolve(null)
    await c.drained()
    expect(f.requests).toHaveLength(dispose ? 1 : 2)
    expect(c.state()).toBe(dispose ? 'disposed' : 'ready')
    if (dispose) expect(laneCalls).toBe(before)
  },
)

test.each([false, true])(
  'a transient host check restores state and retains retry without duties=%s',
  async (empty) => {
    vi.useFakeTimers()
    const f = await adoptionFixture()
    if (empty) await f.storage.port.clear(f.record.publishID)
    f.sign(async () => null)
    const c = f.create()
    await c.reconcile({ trigger: 'startup' })
    await c.drained()
    const info = f.chain.info
    f.chain.info = async () => {
      throw new RateLimitedError('approval check unavailable')
    }
    await expect(c.reconcile({ trigger: 'hostRequest' })).rejects.toThrow(
      'approval check unavailable',
    )
    expect(c.state()).toBe('ready')
    expect(vi.getTimerCount()).toBe(1)
    f.chain.info = info
    await vi.advanceTimersByTimeAsync(60_000)
    await c.drained()
    expect(c.state()).toBe('ready')
    expect(f.errors).toEqual([])
    expect(f.requests).toHaveLength(empty ? 0 : 2)
  },
)

test.each(['control', 'stored record', 'decode'] as const)(
  'host requests preserve a %s security block until a lifecycle check succeeds',
  async (kind) => {
    const f = await adoptionFixture()
    const list = f.storage.port.list
    if (kind === 'control') f.chain.control = async () => JSON.parse('{}')
    if (kind === 'stored record') {
      await f.storage.port.clear(f.record.publishID)
      await f.storage.port.put({ ...f.record, parentEpoch: -1 })
    }
    if (kind === 'decode')
      f.storage.port.list = async () => {
        throw new AdoptionProtocolError({ message: `Cannot decode ${f.record.publishID}` })
      }
    const c = f.create()
    if (kind === 'control') await c.reconcile({ trigger: 'startup' })
    else await expect(c.reconcile({ trigger: 'startup' })).rejects.toThrow(f.record.publishID)
    await c.drained()
    expect(c.state()).toBe('blocked')
    const asked = f.requests.length
    let cleared = 0
    const clear = f.storage.port.clear
    f.storage.port.clear = async (id) => {
      cleared++
      await clear(id)
    }
    if (kind === 'stored record') {
      await clear(f.record.publishID)
      await f.storage.port.put(f.record)
    }
    f.storage.port.list = list
    f.sign(async () => null)
    await c.reconcile({ trigger: 'hostRequest' })
    await c.drained()
    expect(c.state()).toBe('blocked')
    expect(f.requests).toHaveLength(asked)
    expect(cleared).toBe(0)
    await c.reconcile({ trigger: 'reconnect' })
    await c.drained()
    expect(c.state()).toBe('ready')
    expect(f.requests).toHaveLength(asked + 1)
    expect(cleared).toBe(0)
  },
)

test.each([false, true])(
  'a host check during the signing barrier queues one pass, already in lane=%s',
  async (inLane) => {
    const f = await adoptionFixture()
    f.sign(async () => null)
    const entered = deferred<void>()
    const release = deferred<void>()
    let calls = 0
    f.params.runInLane = async (work) => {
      const value = await f.runInLane(work)
      calls++
      if (calls === 2) {
        entered.resolve()
        await release.promise
      }
      return value
    }
    const c = f.create()
    await c.reconcile({ trigger: 'startup' })
    await entered.promise
    expect(f.requests).toEqual([])
    if (inLane) await f.runInLane(() => c.checkInLane({ trigger: 'hostRequest' }))
    else await c.reconcile({ trigger: 'hostRequest' })
    release.resolve()
    await c.drained()
    expect(f.requests).toHaveLength(2)
  },
)

test('host checks preserve an authorised lifecycle recovery timer without lifting its security block', async () => {
  vi.useFakeTimers()
  const f = await adoptionFixture()
  await f.storage.port.clear(f.record.publishID)
  const info = f.chain.info
  f.chain.info = async () => {
    throw new AdoptionProtocolError({ message: 'malformed hub info' })
  }
  const c = f.create()
  await expect(c.reconcile({ trigger: 'startup' })).rejects.toThrow('malformed hub info')
  f.chain.info = async () => {
    throw new RateLimitedError('recovery unavailable')
  }
  await expect(c.reconcile({ trigger: 'reconnect' })).rejects.toThrow('recovery unavailable')
  f.chain.info = info
  expect(await c.reconcile({ trigger: 'hostRequest' })).toEqual({ state: 'blocked', pending: 0 })
  expect(vi.getTimerCount()).toBe(1)
  await vi.advanceTimersByTimeAsync(60_000)
  await c.drained()
  expect(c.state()).toBe('ready')
  expect(vi.getTimerCount()).toBe(0)
})

test('a transient host check cannot authorise recovery of a security block', async () => {
  vi.useFakeTimers()
  const f = await adoptionFixture()
  const info = f.chain.info
  f.chain.info = async () => {
    throw new AdoptionProtocolError({ message: 'malformed hub info' })
  }
  const c = f.create()
  await expect(c.reconcile({ trigger: 'startup' })).rejects.toThrow('malformed hub info')
  f.chain.info = async () => {
    throw new RateLimitedError('host check unavailable')
  }
  await expect(c.reconcile({ trigger: 'hostRequest' })).rejects.toThrow('host check unavailable')
  expect(c.state()).toBe('blocked')
  f.chain.info = info
  await c.reconcile({ trigger: 'timer' })
  await c.drained()
  expect(c.state()).toBe('blocked')
  expect(f.requests).toEqual([])
})
