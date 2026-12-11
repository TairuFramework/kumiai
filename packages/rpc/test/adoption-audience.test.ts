import {
  decodeHubStatement,
  decodeSignedHubStatement,
  encodeSignedHubStatement,
  signHubStatement,
} from '@kumiai/hub-chain'
import { expect, test } from 'vitest'

import { adoptionFixture, adoptionKey } from './fixtures/adoption-coordinator.js'

test('skips other-hub duties before node lookup and proof while reporting each lifecycle trigger', async () => {
  const f = await adoptionFixture()
  await f.storage.port.clear(f.record.publishID)
  const foreign = { ...f.record, audience: 'did:key:other' }
  await f.storage.port.put(foreign)
  const info = f.chain.info
  f.chain.info = async (params) => {
    expect(params.nodes).toBeUndefined()
    return info(params)
  }
  f.params.readProved = async () => {
    throw new Error('foreign proof forbidden')
  }
  const c = f.create()
  for (const trigger of ['startup', 'reconnect', 'adoptedRotation'] as const) {
    expect(await c.reconcile({ trigger })).toEqual({ state: 'ready', pending: 0 })
  }
  await c.drained()
  expect(f.notices.filter((n) => n.kind === 'controllerAdoptionPending')).toHaveLength(3)
  expect(f.notices).toContainEqual(
    expect.objectContaining({ reason: 'otherHub', controllerKey: null }),
  )
  expect(await f.storage.port.list()).toEqual([foreign])
  expect(f.requests).toEqual([])
})

test('an unknown parent permits publication and does not starve later duties', async () => {
  const f = await adoptionFixture()
  f.unknownParent()
  const next = { ...f.record, publishID: 'second', parentNodeID: f.node(7), childNodeID: f.node(8) }
  await f.storage.port.put(next)
  f.params.signer = undefined
  const c = f.create()
  expect(await c.reconcile({ trigger: 'startup' })).toEqual({ state: 'ready', pending: 2 })
  await c.drained()
  expect(f.notices).toContainEqual(
    expect.objectContaining({ publishID: 'publication', reason: 'failed', controllerKey: null }),
  )
  expect(f.notices).toContainEqual(
    expect.objectContaining({
      publishID: 'second',
      reason: 'noSigner',
      controllerKey: f.record.signerKey,
    }),
  )
})

test('other-hub record contents cannot block the current hub', async () => {
  const f = await adoptionFixture()
  await f.storage.port.clear(f.record.publishID)
  await f.storage.port.put({ ...f.record, audience: 'did:key:other', parentEpoch: -1 })
  const c = f.create()
  expect(await c.reconcile({ trigger: 'startup' })).toEqual({ state: 'ready', pending: 0 })
})

test('rejects a hub genesis statement with a corrupted signature before settling a duty', async () => {
  const f = await adoptionFixture()
  const info = f.chain.info
  f.chain.info = async (params) => {
    const result = await info(params)
    const genesis = result.genesis.slice()
    genesis[genesis.length - 1] = (genesis[genesis.length - 1] ?? 0) ^ 1
    return { ...result, genesis }
  }
  const c = f.create()
  await expect(c.reconcile({ trigger: 'startup' })).rejects.toThrow('genesis')
  expect(f.controlAttempts).toEqual([])
  expect(await f.storage.port.list()).toEqual([f.record])
})

test('rejects a correctly signed genesis that names a different derived chain', async () => {
  const f = await adoptionFixture()
  const info = f.chain.info
  f.chain.info = async (params) => {
    const value = await info(params)
    const statement = decodeHubStatement(decodeSignedHubStatement(value.genesis).statement)
    if (statement.kind !== 'genesis') throw new Error('Missing genesis')
    const genesis = encodeSignedHubStatement(
      signHubStatement({
        secretKey: adoptionKey(1).secretKey,
        statement: { ...statement, chainID: new Uint8Array(32).fill(9) },
      }),
    )
    return { ...value, genesis }
  }
  const c = f.create()
  await expect(c.reconcile({ trigger: 'startup' })).rejects.toThrow('genesis')
  expect(await f.storage.port.list()).toEqual([f.record])
  expect(f.controlAttempts).toEqual([])
})
