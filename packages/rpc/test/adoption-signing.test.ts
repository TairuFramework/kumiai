import { decodeHubStatement } from '@kumiai/hub-chain'
import { ed25519 } from '@noble/curves/ed25519.js'
import { expect, test } from 'vitest'

import { adoptionFixture, adoptionKey } from './fixtures/adoption-coordinator.js'
import { deferred } from './fixtures/single-connection-host.js'

test('signs exact adoption bytes outside the lane and clears only after observed adoption', async () => {
  const f = await adoptionFixture()
  f.sign(async (request) => {
    expect(f.inLane()).toBe(false)
    expect(request.groupID).toBe('group')
    expect(request.publishID).toBe(f.record.publishID)
    expect(decodeHubStatement(request.statement)).toMatchObject({
      kind: 'controllerAdoption',
      seq: 1,
    })
    await f.runInLane(async () => {})
    return { alg: 'Ed25519', bytes: ed25519.sign(request.statement, adoptionKey(5).secretKey) }
  })
  const c = f.create()
  expect(await c.reconcile({ trigger: 'startup' })).toEqual({ state: 'ready', pending: 1 })
  await c.drained()
  expect(f.errors).toEqual([])
  expect(f.controls).toHaveLength(1)
  expect(await f.storage.port.list()).toEqual([])
})

test('reserves one signer while later triggers report the requested key', async () => {
  const f = await adoptionFixture()
  const entered = deferred<void>()
  const result = deferred<null>()
  f.sign(async () => {
    entered.resolve()
    return result.promise
  })
  const c = f.create()
  await c.reconcile({ trigger: 'startup' })
  await entered.promise
  await c.reconcile({ trigger: 'reconnect' })
  result.resolve(null)
  await c.drained()
  expect(f.requests).toHaveLength(1)
  expect(f.notices).toContainEqual(
    expect.objectContaining({
      kind: 'controllerAdoptionPending',
      reason: 'deferred',
      controllerKey: f.record.signerKey,
    }),
  )
  expect(await f.storage.port.list()).toEqual([f.record])
})

test.each(['key', 'sequence', 'row', 'record', 'audience'] as const)(
  'discards a signature when its %s changes',
  async (change) => {
    const f = await adoptionFixture()
    const entered = deferred<void>()
    const result = deferred<{ alg: 'Ed25519'; bytes: Uint8Array }>()
    f.sign(async () => {
      entered.resolve()
      return result.promise
    })
    const c = f.create()
    await c.reconcile({ trigger: 'startup' })
    await entered.promise
    const request = f.requests[0]
    if (request == null) throw new Error('missing sign request')
    if (change === 'key') f.handover()
    if (change === 'sequence') f.advanceSequence()
    if (change === 'row') f.externalAdopt()
    if (change === 'record') {
      await f.storage.port.clear(f.record.publishID)
      await f.storage.port.put({ ...f.record, parentEpoch: 1 })
    }
    if (change === 'audience') f.chain.audience = 'did:key:other'
    result.resolve({
      alg: 'Ed25519',
      bytes: ed25519.sign(request.statement, adoptionKey(5).secretKey),
    })
    await c.drained()
    expect(f.controls).toEqual([])
    expect(f.controlAttempts).toEqual([])
    expect(f.requests).toHaveLength(1)
    expect(f.errors).toEqual([])
  },
)

test.each(['null', 'failure', 'algorithm', 'length', 'wrongKey', 'mutatedBytes'] as const)(
  'retains duties for signer outcome %s without control',
  async (outcome) => {
    const f = await adoptionFixture()
    f.sign(async (request) => {
      if (outcome === 'null') return null
      if (outcome === 'failure') throw new Error('signing failed')
      if (outcome === 'algorithm')
        return Object.assign(
          {
            alg: 'Ed25519' as const,
            bytes: ed25519.sign(request.statement, adoptionKey(5).secretKey),
          },
          { alg: 'RSA' },
        )
      if (outcome === 'length') return { alg: 'Ed25519', bytes: new Uint8Array(63) }
      if (outcome === 'mutatedBytes') request.statement.fill(0)
      return {
        alg: 'Ed25519',
        bytes: ed25519.sign(
          request.statement,
          adoptionKey(outcome === 'wrongKey' ? 6 : 5).secretKey,
        ),
      }
    })
    const c = f.create()
    await c.reconcile({ trigger: 'startup' })
    await c.drained()
    expect(f.requests).toHaveLength(1)
    expect(f.controls).toEqual([])
    expect(f.controlAttempts).toEqual([])
    expect(await f.storage.port.list()).toEqual([f.record])
    expect(f.notices).toContainEqual(
      expect.objectContaining({
        kind: 'controllerAdoptionPending',
        reason: outcome === 'null' ? 'deferred' : 'failed',
      }),
    )
  },
)

test('disposal waits a signer that ignores abort without submitting it', async () => {
  const f = await adoptionFixture()
  const entered = deferred<void>()
  const result = deferred<{ alg: 'Ed25519'; bytes: Uint8Array }>()
  f.sign(async () => {
    entered.resolve()
    return result.promise
  })
  const c = f.create()
  await c.reconcile({ trigger: 'startup' })
  await entered.promise
  c.dispose()
  let drainedSettled = false
  const drainage = c.drained().then(() => {
    drainedSettled = true
  })
  for (let turn = 0; turn < 20; turn++) await Promise.resolve()
  expect(drainedSettled).toBe(false)
  expect(f.requests[0]?.signal?.aborted).toBe(true)
  const request = f.requests[0]
  if (request == null) throw new Error('missing request')
  result.resolve({
    alg: 'Ed25519',
    bytes: ed25519.sign(request.statement, adoptionKey(5).secretKey),
  })
  await drainage
  await f.runInLane(async () => {})
  const controlCallsAfterAbort = f.controlAttempts.length
  expect(controlCallsAfterAbort).toBe(0)
  expect(f.controls).toEqual([])
  expect(f.controlAttempts).toEqual([])
  expect(await f.storage.port.list()).toEqual([f.record])
})

test('discards a signed request after the controller index advances to the same recurring key', async () => {
  const f = await adoptionFixture()
  const entered = deferred<void>()
  const result = deferred<{ alg: 'Ed25519'; bytes: Uint8Array }>()
  f.sign(async () => {
    entered.resolve()
    return result.promise
  })
  const c = f.create()
  await c.reconcile({ trigger: 'startup' })
  await entered.promise
  const info = f.chain.info
  f.chain.info = async (params) => ({ ...(await info(params)), controllerIndex: 1 })
  f.params.mls.hubController = async () => ({
    key: adoptionKey(5).publicKey,
    index: 1,
    history: [adoptionKey(5).publicKey, adoptionKey(5).publicKey],
  })
  const request = f.requests[0]
  if (request == null) throw new Error('Missing sign request')
  result.resolve({
    alg: 'Ed25519',
    bytes: ed25519.sign(request.statement, adoptionKey(5).secretKey),
  })
  await c.drained()
  expect(f.controls).toEqual([])
  expect(f.controlAttempts).toEqual([])
  expect(await f.storage.port.list()).toHaveLength(1)
})

test('discards a signature when its child becomes dead before submission', async () => {
  const f = await adoptionFixture()
  f.sign(async (request) => {
    const info = f.chain.info
    f.chain.info = async (params) => {
      const result = await info(params)
      return {
        ...result,
        ...(result.nodes == null
          ? {}
          : {
              nodes: result.nodes.map((status) =>
                status.nodeID === f.record.childNodeID
                  ? { ...status, state: 'dead' as const }
                  : status,
              ),
            }),
      }
    }
    return { alg: 'Ed25519', bytes: ed25519.sign(request.statement, adoptionKey(5).secretKey) }
  })
  const c = f.create()
  await c.reconcile({ trigger: 'startup' })
  await c.drained()
  expect(f.controls).toEqual([])
  expect(f.controlAttempts).toEqual([])
  expect(await f.storage.port.list()).toHaveLength(1)
})

test('retains controller-less duties and reports that there is no key to ask', async () => {
  const f = await adoptionFixture()
  await f.storage.port.clear(f.record.publishID)
  await f.storage.port.put({ ...f.record, signerKey: null })
  f.params.mls.hubController = async () => null
  const info = f.chain.info
  f.chain.info = async (params) => ({ ...(await info(params)), controllerKey: null })
  const c = f.create()
  await c.reconcile({ trigger: 'startup' })
  await c.drained()
  expect(f.requests).toEqual([])
  expect(await f.storage.port.list()).toHaveLength(1)
  expect(f.notices).toContainEqual(
    expect.objectContaining({ reason: 'noController', controllerKey: null }),
  )
})

test('host mutations after signing cannot change the captured keys or submitted statement', async () => {
  const f = await adoptionFixture()
  f.sign(async (request) => {
    const bytes = request.statement.slice()
    const signature = ed25519.sign(bytes, adoptionKey(5).secretKey)
    request.statement.fill(0)
    request.controllerKey.bytes.fill(0)
    request.genesisKey.bytes.fill(0)
    return { alg: 'Ed25519', bytes: signature }
  })
  const c = f.create()
  await c.reconcile({ trigger: 'startup' })
  await c.drained()
  expect(f.errors).toEqual([])
  expect(f.controls).toHaveLength(1)
  expect(await f.storage.port.list()).toEqual([])
})

test('a hub change before the foreground lane exits prevents an old-audience signer request', async () => {
  const f = await adoptionFixture()
  const c = f.create()
  await f.runInLane(async () => {
    await c.checkInLane({ trigger: 'startup' })
    f.chain.audience = 'did:key:other'
  })
  await c.drained()
  expect(f.requests).toEqual([])
  expect(f.controlAttempts).toEqual([])
  expect(await f.storage.port.list()).toEqual([f.record])
})

test('a newer controller observed during a record lookup gets authenticated catch-up before comparison', async () => {
  const f = await adoptionFixture()
  let advanced = false
  let local = { key: adoptionKey(5).publicKey, index: 0, history: [adoptionKey(5).publicKey] }
  let catches = 0
  f.params.mls.hubController = async () => local
  f.params.catchUp = async () => {
    catches++
    if (advanced)
      local = {
        key: adoptionKey(6).publicKey,
        index: 1,
        history: [adoptionKey(5).publicKey, adoptionKey(6).publicKey],
      }
    return 'complete'
  }
  const info = f.chain.info
  f.chain.info = async (params) => {
    if (params.nodes != null && !advanced) {
      advanced = true
      f.handover()
    }
    return info(params)
  }
  const c = f.create()
  expect(await c.reconcile({ trigger: 'startup' })).toEqual({ state: 'ready', pending: 1 })
  await c.drained()
  expect(catches).toBeGreaterThanOrEqual(2)
  expect(f.errors).toEqual([])
  expect(f.requests[0]?.controllerKey.bytes).toEqual(adoptionKey(6).publicKey)
  expect(await f.storage.port.list()).toEqual([])
})

test('discards the old current key even when the fresh controller keeps the same index', async () => {
  const f = await adoptionFixture()
  f.handover()
  f.sign(async (request) => {
    f.handover(7)
    return { alg: 'Ed25519', bytes: ed25519.sign(request.statement, adoptionKey(6).secretKey) }
  })
  const c = f.create()
  await c.reconcile({ trigger: 'startup' })
  await c.drained()
  expect(f.errors).toEqual([])
  expect(f.controlAttempts).toEqual([])
  expect(await f.storage.port.list()).toHaveLength(1)
})

test('a replaced capability with the same audience prevents a signer request after the foreground lane', async () => {
  const f = await adoptionFixture()
  const c = f.create()
  await f.runInLane(async () => {
    await c.checkInLane({ trigger: 'startup' })
    const replacement = { ...f.chain }
    f.params.chain = () => replacement
  })
  await c.drained()
  expect(f.requests).toEqual([])
  expect(f.controlAttempts).toEqual([])
  expect(await f.storage.port.list()).toHaveLength(1)
})
