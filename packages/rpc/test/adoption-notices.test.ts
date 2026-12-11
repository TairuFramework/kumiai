import { expect, test } from 'vitest'

import { adoptionFixture } from './fixtures/adoption-coordinator.js'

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
