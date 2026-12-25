import { expect, test } from 'vitest'

import type { CreateAdoptionCoordinatorParams } from '../src/index.js'
import { adoptionFixture } from './fixtures/adoption-coordinator.js'
import { deferred } from './fixtures/single-connection-host.js'

function failLaneCall(f: {
  params: CreateAdoptionCoordinatorParams
  runInLane: CreateAdoptionCoordinatorParams['runInLane']
}) {
  let countdown = 0
  const error = new Error('lane failed')
  f.params.runInLane = (fn) => {
    countdown--
    return countdown === 0 ? f.runInLane(() => Promise.reject(error)) : f.runInLane(fn)
  }
  return {
    error,
    after: (calls: number) => {
      countdown = calls + 1
    },
  }
}

test('a new duty can report the same losing condition after the previous duty was cleared', async () => {
  const f = await adoptionFixture()
  const info = f.chain.info
  f.chain.info = async (params) => {
    const result = await info(params)
    return {
      ...result,
      ...(result.nodes == null
        ? {}
        : {
            nodes: result.nodes.map((status) =>
              status.nodeID === f.record.parentNodeID
                ? { ...status, state: 'dead' as const }
                : status,
            ),
          }),
    }
  }
  const c = f.create()
  await c.reconcile({ trigger: 'startup' })
  await c.drained()
  expect(await f.storage.port.list()).toEqual([])
  await f.storage.port.put(f.record)
  await c.reconcile({ trigger: 'reconnect' })
  await c.drained()
  expect(f.notices.filter((notice) => notice.kind === 'superseded')).toHaveLength(2)
})

test('clearing a duty removes its deduplicated rollback condition before a later duty reuses the ID', async () => {
  const f = await adoptionFixture()
  f.unknownParent()
  f.params.readProved = async () => ({
    audience: f.record.audience,
    chainID: f.chainID,
    nodeID: f.record.parentNodeID,
    epoch: 0,
  })
  const c = f.create()
  await expect(c.reconcile({ trigger: 'startup' })).rejects.toThrow('rollback')
  await c.drained()
  await f.storage.port.clear(f.record.publishID)
  await c.reconcile({ trigger: 'reconnect' })
  await c.drained()
  await f.storage.port.put(f.record)
  await expect(c.reconcile({ trigger: 'reconnect' })).rejects.toThrow('rollback')
  await c.drained()
  expect(f.notices.filter((notice) => notice.kind === 'rollbackSuspected')).toHaveLength(2)
})

test('reports a lane failure before a notice is delivered', async () => {
  const f = await adoptionFixture()
  f.unknownParent()
  f.params.readProved = async () => ({
    audience: f.record.audience,
    chainID: f.chainID,
    nodeID: f.record.parentNodeID,
    epoch: 0,
  })
  const lane = failLaneCall(f)
  const c = f.create()
  lane.after(1)
  await expect(c.reconcile({ trigger: 'startup' })).rejects.toThrow('rollback')
  await c.drained()
  expect(f.notices).toEqual([])
  expect(f.errors).toEqual([lane.error])
})

test('reports a lane failure before a deferred adoption notice is delivered', async () => {
  const f = await adoptionFixture()
  const entered = deferred<void>()
  const release = deferred<null>()
  f.sign(async () => {
    entered.resolve()
    return release.promise
  })
  const lane = failLaneCall(f)
  const c = f.create()
  await c.reconcile({ trigger: 'startup' })
  await entered.promise
  lane.after(1)
  await c.reconcile({ trigger: 'hostRequest' })
  expect(f.notices).toEqual([])
  release.resolve(null)
  await c.drained()
  expect(f.errors).toEqual([lane.error])
})
