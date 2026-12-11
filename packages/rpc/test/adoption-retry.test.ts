import { decodeHubStatement } from '@kumiai/hub-chain'
import { NodeUnknownError, RateLimitedError } from '@kumiai/hub-protocol'
import { ed25519 } from '@noble/curves/ed25519.js'
import { afterEach, expect, test, vi } from 'vitest'

import type { ControllerSignRequest } from '../src/index.js'
import { adoptionChain } from './fixtures/adoption-chain.js'
import { adoptionFixture, adoptionKey } from './fixtures/adoption-coordinator.js'
import { deferred } from './fixtures/single-connection-host.js'

type AdoptionFixture = { record: { audience: string; childNodeID: string }; chainID: string }
const good = async (request: ControllerSignRequest) => ({
  alg: 'Ed25519' as const,
  bytes: ed25519.sign(request.statement, adoptionKey(5).secretKey),
})

afterEach(() => {
  vi.useRealTimers()
})
const proofAtChild = (f: AdoptionFixture) => async () => ({
  audience: f.record.audience,
  chainID: f.chainID,
  nodeID: f.record.childNodeID,
  epoch: 1,
})
test('one rate-limited lookup in a timer check keeps a retry timer', async () => {
  vi.useFakeTimers()
  const f = await adoptionFixture()
  f.sign(async () => null)
  const c = f.create()
  await c.reconcile({ trigger: 'startup' })
  await c.drained()
  const info = f.chain.info
  let fail = true
  f.chain.info = async (p) => {
    if (fail) {
      fail = false
      throw new RateLimitedError('slow')
    }
    return info(p)
  }
  await vi.advanceTimersByTimeAsync(60_000)
  await c.drained()
  expect(vi.getTimerCount()).toBe(1)
})
test('rollback past the parent is reported when proof is at the child', async () => {
  const f = await adoptionFixture()
  f.unknownParent()
  f.missingChild()
  f.params.readProved = proofAtChild(f)
  const c = f.create()
  await c.reconcile({ trigger: 'startup' }).catch(() => {})
  await c.drained()
  expect(f.notices.map((n) => n.kind)).toContain('rollbackSuspected')
})
test('no signature is requested that another requested signature must invalidate', async () => {
  const { f, infos } = await adoptionChain(10)
  const c = f.create()
  await c.reconcile({ trigger: 'startup' })
  await c.drained()
  const seqs = f.requests.map((r) => sequence(r.statement))
  expect(seqs).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10])
  expect(f.controls).toHaveLength(10)
  expect(f.errors).toEqual([])
  expect(await f.storage.port.list()).toEqual([])
  expect(infos()).toBeLessThanOrEqual(100)
})
test('progress restarts backoff at one minute', async () => {
  vi.useFakeTimers()
  const { f } = await adoptionChain(4)
  let defer = true
  f.sign(async (request) => (defer ? null : good(request)))
  const c = f.create()
  await c.reconcile({ trigger: 'startup' })
  await c.drained()
  defer = false
  expect(await f.storage.port.list()).toHaveLength(4)
  await vi.advanceTimersByTimeAsync(60_000)
  await c.drained()
  expect((await f.storage.port.list()).length).toBe(0)
})
test('a bad signature has the same effect whatever other duty follows', async () => {
  const run = async (second: boolean) => {
    const { f } = await adoptionChain(2)
    const gate = deferred<void>()
    f.sign(async (r) => {
      if (r.publishID === 'p0') return { alg: 'Ed25519', bytes: new Uint8Array(64) }
      await gate.promise
      return second ? good(r) : null
    })
    const c = f.create()
    await c.reconcile({ trigger: 'startup' })
    await vi.waitFor(() => expect(f.errors).toHaveLength(1))
    gate.resolve()
    await c.drained()
    return c.state()
  }
  expect(await run(true)).toBe(await run(false))
})
test('an unknown chain seen by a timer reaches the host', async () => {
  vi.useFakeTimers()
  const f = await adoptionFixture()
  f.sign(async () => null)
  f.params.readProved = proofAtChild(f)
  const c = f.create()
  await c.reconcile({ trigger: 'startup' })
  await c.drained()
  const before = f.notices.length
  f.chain.info = async () => {
    throw new NodeUnknownError('gone')
  }
  await vi.advanceTimersByTimeAsync(60_000)
  await c.drained()
  expect(c.state()).toBe('blocked')
  expect(f.notices.length - before + f.errors.length).toBeGreaterThan(0)
})
test('a settled duty is not reported as failed', async () => {
  const f = await adoptionFixture()
  const control = f.chain.control
  f.chain.control = async (p) => {
    await control(p)
    throw new Error('lost ack')
  }
  const c = f.create()
  await c.reconcile({ trigger: 'startup' })
  await c.drained()
  expect(await f.storage.port.list()).toEqual([])
  expect(f.notices).toEqual([])
})
test('a mismatch that healed is reported when it returns', async () => {
  const f = await adoptionFixture()
  f.sign(async () => null)
  const c = f.create()
  const info = f.chain.info
  for (const bad of [true, false, true]) {
    f.chain.info = bad
      ? async (p) => ({ ...(await info(p)), controllerKey: adoptionKey(9).publicKey })
      : info
    await c.reconcile({ trigger: 'reconnect' }).catch(() => {})
    await c.drained()
  }
  expect(f.notices.filter((n) => n.kind === 'controllerMismatch')).toHaveLength(2)
})

function sequence(bytes: Uint8Array): number {
  const value = decodeHubStatement(bytes)
  if (value.kind !== 'controllerAdoption') throw new Error('Expected adoption statement')
  return value.seq
}
