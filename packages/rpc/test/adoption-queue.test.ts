import { afterEach, expect, test } from 'vitest'

import { adoptionChain } from './fixtures/adoption-chain.js'
import { deferred } from './fixtures/single-connection-host.js'

const releases: Array<() => void> = []
afterEach(() => {
  for (const release of releases.splice(0)) release()
})

test.each(['gone', 'sequence', 'key'] as const)(
  'a check aborts an open request whose %s changed, refreshes it if owed and starts the next duty',
  async (change) => {
    const { f } = await adoptionChain(2)
    const entered = deferred<void>()
    const release = deferred<null>()
    releases.push(() => release.resolve(null))
    f.sign(async (request) => {
      if (request.publishID === 'p0' && f.requests.length === 1) {
        entered.resolve()
        return release.promise
      }
      return null
    })
    const c = f.create()
    await c.reconcile({ trigger: 'startup' })
    await entered.promise
    const first = f.requests[0]
    if (first == null) throw new Error('Missing request')
    if (change === 'gone') await f.storage.port.clear('p0')
    if (change === 'sequence') {
      const info = f.chain.info
      f.chain.info = async (params) => ({ ...(await info(params)), controllerSeq: 1 })
    }
    if (change === 'key') f.handover()
    await c.reconcile({ trigger: 'reconnect' })
    expect(first.signal?.aborted).toBe(true)
    let drainedSettled = false
    const drainage = c.drained().then(() => {
      drainedSettled = true
    })
    for (let turn = 0; turn < 20; turn++) await Promise.resolve()
    expect(drainedSettled).toBe(false)
    release.resolve(null)
    await drainage
    expect(drainedSettled).toBe(true)
    expect(f.requests.map((request) => request.publishID)).toEqual(
      change === 'gone' ? ['p0', 'p1'] : ['p0', 'p0', 'p1'],
    )
  },
)

test('null and thrown signer requests permit later duties in epoch and publish ID order', async () => {
  const { f, records } = await adoptionChain(3)
  const first = records[0]
  const second = records[1]
  if (first == null || second == null) throw new Error('Missing records')
  await f.storage.port.clear(first.publishID)
  await f.storage.port.put({ ...first, parentEpoch: 1 })
  f.sign(async (request) => {
    if (request.publishID === 'p0') throw new Error('cannot sign')
    return null
  })
  const c = f.create()
  await c.reconcile({ trigger: 'startup' })
  await c.drained()
  expect(f.requests.map((request) => request.publishID)).toEqual(['p0', 'p1', 'p2'])
  expect(f.errors).toHaveLength(1)
})

test('submission rechecks do not repeat an unresolved duty notice within a trigger', async () => {
  const { f } = await adoptionChain(4)
  const unknown = {
    ...f.record,
    publishID: 'unknown',
    parentNodeID: f.node(50),
    childNodeID: f.node(51),
  }
  await f.storage.port.put(unknown)
  const info = f.chain.info
  f.chain.info = async (params) => {
    const result = await info(params)
    return {
      ...result,
      ...(result.nodes == null
        ? {}
        : {
            nodes: result.nodes.map((status) =>
              status.nodeID === unknown.parentNodeID ? { ...status, state: null } : status,
            ),
          }),
    }
  }
  const c = f.create()
  await c.reconcile({ trigger: 'startup' })
  await c.drained()
  expect(
    f.notices.filter(
      (notice) => notice.kind === 'controllerAdoptionPending' && notice.publishID === 'unknown',
    ),
  ).toHaveLength(1)
})

test('a losing notice follows its durable clear even when a later record lookup fails', async () => {
  const { f, records } = await adoptionChain(2)
  const first = records[0]
  if (first == null) throw new Error('Missing record')
  const info = f.chain.info
  f.chain.info = async (params) => {
    if (params.nodes?.includes(f.node(22))) throw new Error('lookup failed')
    const result = await info(params)
    return {
      ...result,
      ...(result.nodes == null
        ? {}
        : {
            nodes: result.nodes.map((status) =>
              status.nodeID === first.parentNodeID ? { ...status, state: 'dead' as const } : status,
            ),
          }),
    }
  }
  f.params.onSecurityNotice = async (notice) => {
    if (notice.kind === 'superseded')
      expect(
        (await f.storage.port.list()).some((record) => record.publishID === first.publishID),
      ).toBe(false)
    f.notices.push(notice)
  }
  const c = f.create()
  await expect(c.reconcile({ trigger: 'startup' })).rejects.toThrow('lookup failed')
  await c.drained()
  expect(await f.storage.port.list()).toHaveLength(1)
  expect(f.notices.filter((notice) => notice.kind === 'superseded')).toHaveLength(1)
  await expect(c.reconcile({ trigger: 'reconnect' })).rejects.toThrow('lookup failed')
  await c.drained()
  expect(f.notices.filter((notice) => notice.kind === 'superseded')).toHaveLength(1)
})

test('queued notices are ignored when disposal happens before the lane exits', async () => {
  const { f } = await adoptionChain(1)
  f.params.signer = undefined
  const c = f.create()
  await f.runInLane(async () => {
    f.params.readProved = async () => null
    const info = f.chain.info
    f.chain.info = async (params) => {
      const result = await info(params)
      return {
        ...result,
        ...(result.nodes == null
          ? {}
          : { nodes: result.nodes.map((node) => ({ ...node, state: null })) }),
      }
    }
    await c.checkInLane({ trigger: 'startup' })
    c.dispose()
  })
  await c.drained()
  expect(f.notices).toEqual([])
})

test('a record classified twice during catch-up emits pending once for its trigger', async () => {
  const { f } = await adoptionChain(2)
  f.sign(async () => null)
  let advanced = false
  const info = f.chain.info
  f.chain.info = async (params) => {
    if (params.nodes?.includes(f.node(22)) && !advanced) {
      advanced = true
      f.handover()
    }
    const result = await info(params)
    return {
      ...result,
      ...(result.nodes == null
        ? {}
        : {
            nodes: result.nodes.map((node) =>
              node.nodeID === f.node(20) ? { ...node, state: null } : node,
            ),
          }),
    }
  }
  const c = f.create()
  await c.reconcile({ trigger: 'startup' })
  await c.drained()
  expect(
    f.notices.filter(
      (notice) => notice.kind === 'controllerAdoptionPending' && notice.publishID === 'p0',
    ),
  ).toHaveLength(1)
})

test('a lifecycle trigger cannot open a second request while an unchanged duty is awaiting its signer', async () => {
  const { f } = await adoptionChain(2)
  const entered = deferred<void>()
  const release = deferred<null>()
  releases.push(() => release.resolve(null))
  f.sign(async (request) => {
    if (request.publishID === 'p0') {
      entered.resolve()
      return release.promise
    }
    return null
  })
  const c = f.create()
  await c.reconcile({ trigger: 'startup' })
  await entered.promise
  await c.reconcile({ trigger: 'reconnect' })
  await f.runInLane(async () => {})
  expect(f.requests.map((request) => request.publishID)).toEqual(['p0'])
  release.resolve(null)
  await c.drained()
  expect(f.requests.map((request) => request.publishID)).toEqual(['p0', 'p1'])
})

test('a durable loss aborts its open signer even when the rest of the check fails', async () => {
  const { f, records } = await adoptionChain(2)
  const first = records[0]
  if (first == null) throw new Error('Missing duty')
  const entered = deferred<void>()
  const release = deferred<null>()
  releases.push(() => release.resolve(null))
  f.sign(async () => {
    entered.resolve()
    return release.promise
  })
  const c = f.create()
  await c.reconcile({ trigger: 'startup' })
  await entered.promise
  const request = f.requests[0]
  if (request == null) throw new Error('Missing request')
  const info = f.chain.info
  f.chain.info = async (params) => {
    if (params.nodes?.includes(f.node(22))) throw new Error('later lookup unavailable')
    const result = await info(params)
    return {
      ...result,
      ...(result.nodes == null
        ? {}
        : {
            nodes: result.nodes.map((node) =>
              node.nodeID === first.parentNodeID ? { ...node, state: 'dead' as const } : node,
            ),
          }),
    }
  }
  await expect(c.reconcile({ trigger: 'reconnect' })).rejects.toThrow('later lookup unavailable')
  expect(await f.storage.port.list()).toHaveLength(1)
  expect(request.signal?.aborted).toBe(true)
  release.resolve(null)
  await c.drained()
})

test('catch-up discards earlier missing-child classifications before any deferred clear', async () => {
  const { f } = await adoptionChain(2)
  f.sign(async () => null)
  let visible = false
  const info = f.chain.info
  f.chain.info = async (params) => {
    if (params.nodes?.includes(f.node(22)) && !visible) {
      visible = true
      f.handover()
    }
    const result = await info(params)
    return {
      ...result,
      ...(result.nodes == null
        ? {}
        : {
            nodes: result.nodes.map((node) =>
              !visible && node.nodeID === f.node(21) ? { ...node, state: null } : node,
            ),
          }),
    }
  }
  const c = f.create()
  expect(await c.reconcile({ trigger: 'startup' })).toEqual({ state: 'ready', pending: 2 })
  await c.drained()
  expect(await f.storage.port.list()).toHaveLength(2)
})
