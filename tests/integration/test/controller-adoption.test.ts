import { decodeHubStatement, encodeSignedHubStatement } from '@kumiai/hub-chain'
import { testAdoptionObligationsConformance } from '@kumiai/rpc-conformance'
import { ed25519 } from '@noble/curves/ed25519.js'
import { toB64 } from '@sozai/codec'
import { expect, test } from 'vitest'

import { controllerHistoryStore, mlsControllerHistory } from './fixtures/mls-controller-history.js'

for (const registryPath of [false, true]) {
  for (const removal of [false, true]) {
    test(`adopts a published ${removal ? 'removal' : 'handover'} with the old controller through ${registryPath ? 'registry' : 'ordinary'} MLS`, async () => {
      const f = await mlsControllerHistory({ registryPath, removal })
      try {
        expect(await f.mls.hubController()).toMatchObject({
          index: 1,
          history: [f.old.publicKey, f.successor.publicKey],
        })
        expect(await f.coordinator.reconcile({ trigger: 'startup' })).toEqual({
          state: 'ready',
          pending: 1,
        })
        await f.coordinator.drained()
        expect(f.errors).toEqual([])
        expect(f.requests).toHaveLength(1)
        expect(f.requests[0]?.controllerKey.bytes).toEqual(f.old.publicKey)
        expect(decodeHubStatement(f.requests[0]?.statement ?? new Uint8Array())).toMatchObject({
          kind: 'controllerAdoption',
          seq: 1,
        })
        expect(await f.obligations.list()).toEqual([])
        expect(await f.raw.chainInfo({ chainID: f.chainID })).toMatchObject({
          controllerKey: toB64(f.successor.publicKey),
          controllerIndex: 1,
          controllerSeq: 1,
        })
      } finally {
        await f.close()
      }
    })
  }
}

testAdoptionObligationsConformance({
  label: 'real controller history host',
  createStore: controllerHistoryStore,
})

for (const registryPath of [false, true]) {
  test(`the current descendant controller adopts an older duty through ${registryPath ? 'registry' : 'ordinary'} MLS`, async () => {
    const f = await mlsControllerHistory({ registryPath, removal: true, descendant: true })
    try {
      f.sign(async (request) => ({
        alg: 'Ed25519',
        bytes: ed25519.sign(request.statement, f.successor.secretKey),
      }))
      await f.coordinator.reconcile({ trigger: 'startup' })
      await f.coordinator.drained()
      expect(f.errors).toEqual([])
      expect(f.requests).toHaveLength(1)
      expect(f.requests[0]?.controllerKey.bytes).toEqual(f.successor.publicKey)
      expect(await f.obligations.list()).toEqual([])
      expect(await f.raw.chainInfo({ chainID: f.chainID })).toMatchObject({
        controllerSeq: 2,
        controllerIndex: 1,
      })
    } finally {
      await f.close()
    }
  })

  test(`host approval settles a deferred removal through ${registryPath ? 'registry' : 'ordinary'} MLS`, async () => {
    const f = await mlsControllerHistory({ registryPath, removal: true })
    try {
      f.sign(async () => null)
      await f.coordinator.reconcile({ trigger: 'startup' })
      await f.coordinator.drained()
      expect(f.requests).toHaveLength(1)
      expect(await f.obligations.list()).toHaveLength(1)
      f.sign(async (request) => {
        return { alg: 'Ed25519', bytes: ed25519.sign(request.statement, f.old.secretKey) }
      })
      await f.coordinator.reconcile({ trigger: 'hostRequest' })
      await f.coordinator.drained()
      expect(f.errors).toEqual([])
      expect(f.requests).toHaveLength(2)
      expect(f.controlInvocations()).toBe(1)
      expect(await f.obligations.list()).toEqual([])
      expect(await f.raw.chainInfo({ chainID: f.chainID })).toMatchObject({
        controllerKey: toB64(f.successor.publicKey),
        controllerIndex: 1,
        controllerSeq: 1,
      })
    } finally {
      await f.close()
    }
  })

  test(`an external controller settles a deferred request through ${registryPath ? 'registry' : 'ordinary'} MLS`, async () => {
    const f = await mlsControllerHistory({ registryPath, removal: true })
    try {
      f.sign(async () => null)
      await f.coordinator.reconcile({ trigger: 'startup' })
      await f.coordinator.drained()
      const request = f.requests[0]
      if (request == null) throw new Error('Missing external request')
      await f.raw.controlChain({
        statement: toB64(
          encodeSignedHubStatement({
            statement: request.statement,
            signature: ed25519.sign(request.statement, f.old.secretKey),
          }),
        ),
      })
      await f.coordinator.reconcile({ trigger: 'reconnect' })
      await f.coordinator.drained()
      expect(f.requests).toHaveLength(1)
      expect(await f.obligations.list()).toEqual([])
    } finally {
      await f.close()
    }
  })
}

test('disposal drains a control call queued in the real adapter pacer before its later wire send', async () => {
  let hold = false
  const entered = Promise.withResolvers<void>()
  const released = Promise.withResolvers<void>()
  const f = await mlsControllerHistory({
    registryPath: true,
    removal: true,
    pacer: {
      acquire: async () => {
        if (hold) {
          entered.resolve()
          await released.promise
        }
      },
    },
  })
  try {
    const chain = f.adapter.chain
    if (chain == null) throw new Error('Missing chain capability')
    const control = chain.control
    chain.control = (params) => {
      hold = true
      return control(params)
    }
    await f.coordinator.reconcile({ trigger: 'startup' })
    await entered.promise
    expect(f.controlInvocations()).toBe(0)
    f.coordinator.dispose()
    let drained = false
    const drainage = f.coordinator.drained().then(() => {
      drained = true
    })
    await Promise.resolve()
    expect(drained).toBe(false)
    released.resolve()
    await drainage
    expect(f.controlInvocations()).toBe(1)
    expect(await f.obligations.list()).toHaveLength(1)
    expect((await f.raw.chainInfo({ chainID: f.chainID })).controllerSeq).toBe(1)
  } finally {
    released.resolve()
    await f.close()
  }
})

test('rate limits retry identical wire bytes within one coordinator control call', async () => {
  const f = await mlsControllerHistory({ registryPath: false, removal: true })
  try {
    const chain = f.adapter.chain
    if (chain == null) throw new Error('Missing chain capability')
    const control = chain.control
    let calls = 0
    chain.control = (params) => {
      calls++
      f.rejectControls(3)
      return control(params)
    }
    await f.coordinator.reconcile({ trigger: 'startup' })
    await f.coordinator.drained()
    expect(f.errors).toEqual([])
    expect(calls).toBe(1)
    expect(f.requests).toHaveLength(1)
    expect(f.controlInvocations()).toBe(4)
    expect(f.wireStatements).toHaveLength(4)
    for (const statement of f.wireStatements) expect(statement).toEqual(f.wireStatements[0])
    expect(await f.obligations.list()).toEqual([])
  } finally {
    await f.close()
  }
})

for (const registryPath of [false, true]) {
  test(`adopts three consecutive duties through ${registryPath ? 'registry' : 'ordinary'} MLS without wasting signatures`, async () => {
    const f = await mlsControllerHistory({ registryPath, removal: true, duties: 3 })
    try {
      f.sign(async (request) => ({
        alg: 'Ed25519',
        bytes: ed25519.sign(
          request.statement,
          request.controllerKey.bytes.every((byte, index) => byte === f.old.publicKey[index])
            ? f.old.secretKey
            : f.successor.secretKey,
        ),
      }))
      expect(await f.obligations.list()).toHaveLength(3)
      await f.coordinator.reconcile({ trigger: 'startup' })
      await f.coordinator.drained()
      expect(f.errors).toEqual([])
      expect(f.requests).toHaveLength(3)
      expect(f.requests.map((request) => sequence(request.statement))).toEqual([1, 2, 3])
      expect(f.controlInvocations()).toBe(3)
      expect(await f.obligations.list()).toEqual([])
      expect(await f.raw.chainInfo({ chainID: f.chainID })).toMatchObject({
        controllerSeq: 3,
        controllerIndex: 3,
      })
    } finally {
      await f.close()
    }
  })
}

function sequence(bytes: Uint8Array): number {
  const value = decodeHubStatement(bytes)
  if (value.kind !== 'controllerAdoption') throw new Error('Expected adoption statement')
  return value.seq
}
