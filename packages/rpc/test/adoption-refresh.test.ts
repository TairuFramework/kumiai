import { encodePeer4 } from '@kokuin/token'
import { decodeHubStatement } from '@kumiai/hub-chain'
import { RateLimitedError } from '@kumiai/hub-protocol'
import { ed25519 } from '@noble/curves/ed25519.js'
import { afterEach, expect, test, vi } from 'vitest'

import { AdoptionSignerError } from '../src/adoption-errors.js'
import * as rpc from '../src/index.js'
import { adoptionFixture, adoptionKey } from './fixtures/adoption-coordinator.js'
import { deferred } from './fixtures/single-connection-host.js'

afterEach(() => vi.useRealTimers())

test('a lifecycle pass completing while the worker returns still offers its new duty', async () => {
  vi.useFakeTimers()
  const f = await adoptionFixture()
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
  await f.storage.port.put({ ...f.record, publishID: 'new', parentEpoch: 2 })
  const check = c.reconcile({ trigger: 'adoptedRotation' })
  for (let microtask = 0; microtask < 10; microtask++) await Promise.resolve()
  release.resolve(null)
  await check
  await c.drained()
  expect(f.requests.map((request) => request.publishID)).toEqual([
    'publication',
    'publication',
    'new',
  ])
  expect(vi.getTimerCount()).toBe(1)
})

test('a long-form capability audience signs duties stored under its normalised audience', async () => {
  const f = await adoptionFixture()
  const { longForm, shortForm } = encodePeer4({
    verificationMethod: [
      {
        id: '#key',
        type: 'Multikey',
        publicKeyMultibase: 'z6MkiTBz1yKj9FZgJcJu3HNYEXv5p7Q7FYbVwnWDqDTP1QnP',
      },
    ],
    authentication: ['#key'],
  })
  await f.storage.port.clear(f.record.publishID)
  await f.storage.port.put({ ...f.record, audience: shortForm })
  f.chain.audience = longForm
  const c = f.create()
  expect(await c.reconcile({ trigger: 'startup' })).toEqual({ state: 'ready', pending: 1 })
  await c.drained()
  expect(f.requests).toHaveLength(1)
  expect(f.controls).toHaveLength(1)
  expect(await f.storage.port.list()).toEqual([])
  expect(f.errors).toEqual([])
})

test.each(['sequence', 'key'] as const)(
  'a check replaces an aborted request once after its %s changes',
  async (change) => {
    vi.useFakeTimers()
    const f = await adoptionFixture()
    const entered = deferred<void>()
    const late = deferred<null>()
    f.sign(async () => {
      if (f.requests.length === 1) {
        entered.resolve()
        return late.promise
      }
      expect(f.requests.filter((request) => !request.signal?.aborted)).toHaveLength(1)
      return null
    })
    const c = f.create()
    await c.reconcile({ trigger: 'startup' })
    await entered.promise
    if (change === 'sequence') f.advanceSequence()
    else f.handover()
    await c.reconcile({ trigger: 'adoptedRotation' })
    await c.drained()
    expect(f.requests[0]?.signal?.aborted).toBe(true)
    expect(f.requests).toHaveLength(2)
    const fresh = f.requests[1]
    if (fresh == null) throw new Error('Missing replacement request')
    if (change === 'sequence') expect(fresh.statement).not.toEqual(f.requests[0]?.statement)
    else expect(fresh.controllerKey).not.toEqual(f.requests[0]?.controllerKey)
    expect(decodeHubStatement(fresh.statement)).toMatchObject({
      kind: 'controllerAdoption',
      seq: change === 'sequence' ? 2 : 1,
    })
    late.resolve(null)
    await c.drained()
    expect(f.requests).toHaveLength(2)
    expect(f.errors).toEqual([])
    expect(f.controlAttempts).toEqual([])
  },
)

test.each([false, true])(
  'a transient first host request blocks publication and retries with no duties=%s',
  async (empty) => {
    vi.useFakeTimers()
    const f = await adoptionFixture()
    if (empty) await f.storage.port.clear(f.record.publishID)
    f.sign(async () => null)
    const info = f.chain.info
    f.chain.info = async () => {
      throw new RateLimitedError('host check unavailable')
    }
    const c = f.create()
    await expect(c.reconcile({ trigger: 'hostRequest' })).rejects.toThrow('host check unavailable')
    await c.drained()
    expect(c.state()).toBe('blocked')
    expect(vi.getTimerCount()).toBe(1)
    expect(f.requests).toEqual([])
    f.chain.info = info
    await vi.advanceTimersByTimeAsync(60_000)
    await c.drained()
    expect(c.state()).toBe('ready')
    expect(f.requests).toHaveLength(empty ? 0 : 1)
    expect(vi.getTimerCount()).toBe(empty ? 0 : 1)
  },
)

test('a malformed control reply blocks and reports its protocol error despite a failed recheck', async () => {
  vi.useFakeTimers()
  const f = await adoptionFixture()
  const info = f.chain.info
  const failure = new RateLimitedError('control recheck unavailable')
  let failed = false
  f.chain.info = async (params) => {
    if (failed) throw failure
    return info(params)
  }
  f.chain.control = async () => {
    failed = true
    return JSON.parse('{}')
  }
  const c = f.create()
  await c.reconcile({ trigger: 'startup' })
  await c.drained()
  expect(c.state()).toBe('blocked')
  expect(f.errors).toHaveLength(1)
  expect(f.errors[0]).toBeInstanceOf(rpc.AdoptionProtocolError)
  expect(f.errors[0]).toMatchObject({ message: 'Malformed adoption control reply', cause: failure })
  expect(vi.getTimerCount()).toBe(0)
  expect(await f.storage.port.list()).toEqual([f.record])
})

test('the public entry point exports the signer error delivered to hosts', async () => {
  const f = await adoptionFixture()
  f.sign(async () => ({ alg: 'Ed25519', bytes: new Uint8Array(64) }))
  const c = f.create()
  await c.reconcile({ trigger: 'startup' })
  await c.drained()
  expect(f.errors[0]).toBeInstanceOf(AdoptionSignerError)
  expect(rpc).toHaveProperty('AdoptionSignerError', AdoptionSignerError)
})

test('a changing hub cannot turn a replacement request into a signing loop', async () => {
  vi.useFakeTimers()
  const f = await adoptionFixture()
  const entered = deferred<void>()
  f.sign(async (request) => {
    if (f.requests.length === 1) {
      entered.resolve()
      return new Promise(() => {})
    }
    expect(f.requests.filter((value) => !value.signal?.aborted)).toHaveLength(1)
    f.advanceSequence()
    return { alg: 'Ed25519', bytes: ed25519.sign(request.statement, adoptionKey(5).secretKey) }
  })
  const c = f.create()
  await c.reconcile({ trigger: 'startup' })
  await entered.promise
  f.advanceSequence()
  await c.reconcile({ trigger: 'adoptedRotation' })
  await c.drained()
  expect(f.requests).toHaveLength(2)
  expect(f.requests[0]?.signal?.aborted).toBe(true)
  expect(f.controlAttempts).toEqual([])
  expect(f.errors).toEqual([])
  expect(vi.getTimerCount()).toBe(1)
  expect(await f.storage.port.list()).toEqual([f.record])
})
