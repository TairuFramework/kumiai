import { encodePeer4 } from '@kokuin/token'
import { decodeHubStatement } from '@kumiai/hub-chain'
import { NodeUnknownError, RateLimitedError } from '@kumiai/hub-protocol'
import { ed25519 } from '@noble/curves/ed25519.js'
import { afterEach, expect, test, vi } from 'vitest'

import {
  AdoptionSignerError,
  ControllerMismatchError,
  RollbackSuspectedError,
} from '../src/adoption-errors.js'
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
    await vi.waitFor(() => expect(f.requests).toHaveLength(2))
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
  const late = deferred<null>()
  f.sign(async (request) => {
    if (f.requests.length === 1) {
      entered.resolve()
      return late.promise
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
  await vi.waitFor(() => expect(f.requests).toHaveLength(2))
  late.resolve(null)
  await c.drained()
  expect(f.requests).toHaveLength(2)
  expect(f.requests[0]?.signal?.aborted).toBe(true)
  expect(f.controlAttempts).toEqual([])
  expect(f.errors).toEqual([])
  expect(vi.getTimerCount()).toBe(1)
  expect(await f.storage.port.list()).toEqual([f.record])
})

const reconciliationRows = ([null, 'live', 'superseded', 'dead'] as const).flatMap((child) => [
  { parent: 'superseded' as const, child, winner: true, actions: ['clear'] },
  {
    parent: 'superseded' as const,
    child,
    winner: false,
    actions: ['clear', 'forkDetected', 'superseded'],
  },
  { parent: 'dead' as const, child, winner: false, actions: ['clear', 'superseded'] },
  { parent: 'live' as const, child, winner: false, actions: child === null ? ['clear'] : [] },
  { parent: null, child, winner: false, actions: [] },
])

test.each(
  reconciliationRows.flatMap((row) => [false, true].map((journal) => ({ ...row, journal }))),
)('every fresh clearance validates local controller history', async (row) => {
  for (const mismatch of [false, 'key', 'index'] as const) {
    const f = await adoptionFixture()
    f.sign(async () => null)
    if (row.journal)
      await f.journal.put({
        publishID: f.record.publishID,
        expectedHead: null,
        epoch: 1,
        kind: 'ledger',
        tokens: [],
        bodies: [],
        commit: new Uint8Array([1]),
        journal: new Uint8Array([2]),
      })
    const actualActions: Array<string> = []
    const clear = f.storage.port.clear
    f.storage.port.clear = async (id) => {
      actualActions.push('clear')
      await clear(id)
    }
    f.params.onSecurityNotice = (notice) => {
      if (notice.kind === 'forkDetected' || notice.kind === 'superseded')
        actualActions.push(notice.kind)
    }
    const info = f.chain.info
    f.chain.info = async (params) => {
      const result = await info(params)
      return {
        ...result,
        controllerIndex: params.nodes != null && mismatch === 'index' ? 1 : result.controllerIndex,
        controllerKey:
          params.nodes != null && mismatch === 'key'
            ? adoptionKey(9).publicKey
            : result.controllerKey,
        ...(result.nodes == null
          ? {}
          : {
              nodes: result.nodes.map((node) => ({
                ...node,
                state: node.nodeID === f.record.parentNodeID ? row.parent : row.child,
                adoptedChild:
                  node.nodeID === f.record.parentNodeID && row.parent === 'superseded'
                    ? row.winner
                      ? f.record.childNodeID
                      : f.node(8)
                    : row.child === 'superseded' && node.nodeID === f.record.childNodeID
                      ? f.node(9)
                      : null,
              })),
            }),
      }
    }
    const c = f.create()
    if (mismatch) {
      await expect(c.reconcile({ trigger: 'startup' })).rejects.toBeInstanceOf(
        ControllerMismatchError,
      )
      const clearCallsOnFreshControllerMismatch = actualActions.filter(
        (action) => action === 'clear',
      ).length
      expect(clearCallsOnFreshControllerMismatch).toBe(0)
    } else {
      await c.reconcile({ trigger: 'startup' })
      await c.drained()
      const expectedActions =
        row.parent === 'live' && row.child === null && row.journal ? [] : row.actions
      expect(actualActions).toEqual(expectedActions)
    }
    c.dispose()
    await c.drained()
  }
})

test.each(['throw', 'reject', 'malformed'] as const)(
  'thrown signer faults are suppressed until a valid trigger',
  async (kind) => {
    vi.useFakeTimers()
    const f = await adoptionFixture()
    f.sign(() => {
      if (kind === 'throw') throw new Error('signer failed')
      if (kind === 'reject') return Promise.reject(new Error('signer rejected'))
      return Promise.resolve({ alg: 'Ed25519', bytes: new Uint8Array(63) })
    })
    const c = f.create()
    await c.reconcile({ trigger: 'startup' })
    await c.drained()
    for (const delay of [60_000, 120_000]) {
      await vi.advanceTimersByTimeAsync(delay)
      await c.drained()
      const signCalls = f.requests.length
      expect(signCalls).toBe(1)
    }
    expect(f.errors[0]).toBeInstanceOf(AdoptionSignerError)
    f.advanceSequence()
    await c.reconcile({ trigger: 'timer' })
    await c.drained()
    expect(f.requests).toHaveLength(2)
    await c.reconcile({ trigger: 'hostRequest' })
    await c.drained()
    expect(f.requests).toHaveLength(3)
  },
)

test.each(['live', 'dead', 'superseded'] as const)(
  'owed dead or superseded child still requires live parent adoption',
  async (child) => {
    const f = await adoptionFixture()
    const other = { ...f.record, publishID: 'other', audience: 'did:key:other' }
    await f.storage.port.put(other)
    const info = f.chain.info
    f.chain.info = async (params) => {
      const result = await info(params)
      return {
        ...result,
        ...(result.nodes == null
          ? {}
          : {
              nodes: result.nodes.map((node) =>
                node.nodeID === f.record.childNodeID
                  ? {
                      ...node,
                      state: child,
                      adoptedChild: child === 'superseded' ? f.node(8) : null,
                    }
                  : node,
              ),
            }),
      }
    }
    const c = f.create()
    expect(await c.reconcile({ trigger: 'startup' })).toEqual({ state: 'ready', pending: 1 })
    await c.drained()
    expect(f.controls).toHaveLength(1)
    expect(await f.storage.port.list()).toEqual([other])
  },
)

test.each(['absent', 'older', 'different', 'unknown', 'visible', 'newChild', 'journal'] as const)(
  'non-publication classification uses saved proof and replay evidence: %s',
  async (kind) => {
    const f = await adoptionFixture()
    f.missingChild()
    f.sign(async () => null)
    if (kind !== 'absent' && kind !== 'journal')
      f.params.readProved = async () => ({
        audience: f.record.audience,
        chainID: f.chainID,
        nodeID:
          kind === 'older'
            ? f.record.parentNodeID
            : kind === 'visible'
              ? f.record.childNodeID
              : f.node(8),
        epoch: kind === 'older' ? 0 : 1,
      })
    const actions: Array<string> = []
    let newlyVisible = false
    const clear = f.storage.port.clear
    f.storage.port.clear = async (id) => {
      actions.push('clear')
      await clear(id)
    }
    const info = f.chain.info
    f.chain.info = async (params) => {
      const result = await info(params)
      if (params.nodes?.length === 1) {
        actions.push('proofLookup')
        newlyVisible = kind === 'newChild'
        return {
          ...result,
          nodes: params.nodes.map((nodeID) => ({
            nodeID,
            state: kind === 'unknown' ? null : ('live' as const),
            adoptedChild: null,
            head: null,
          })),
        }
      }
      return newlyVisible && result.nodes != null
        ? {
            ...result,
            nodes: result.nodes.map((node) =>
              node.nodeID === f.record.childNodeID ? { ...node, state: 'live' as const } : node,
            ),
          }
        : result
    }
    if (kind === 'journal') {
      await f.journal.put({
        publishID: f.record.publishID,
        expectedHead: null,
        epoch: 1,
        kind: 'ledger',
        tokens: [],
        bodies: [],
        commit: new Uint8Array([1]),
        journal: new Uint8Array([2]),
      })
      f.params.replayJournal = async () => {
        actions.push('replay')
      }
    }
    const c = f.create()
    if (kind === 'unknown')
      await expect(c.reconcile({ trigger: 'startup' })).rejects.toBeInstanceOf(
        RollbackSuspectedError,
      )
    else await c.reconcile({ trigger: 'startup' })
    await c.drained()
    const expectedActions =
      kind === 'absent' || kind === 'older'
        ? ['clear']
        : kind === 'different'
          ? ['proofLookup', 'clear']
          : kind === 'journal'
            ? ['replay']
            : ['proofLookup']
    const actualActions = actions
    expect(actualActions).toEqual(expectedActions)
  },
)

test.each([false, true])(
  'unknown chain preserves duties with proof-relative rollback: %s',
  async (proved) => {
    const f = await adoptionFixture()
    f.chain.info = async () => {
      throw new NodeUnknownError('unknown chain')
    }
    if (proved)
      f.params.readProved = async () => ({
        audience: f.record.audience,
        chainID: f.chainID,
        nodeID: f.record.childNodeID,
        epoch: 1,
      })
    const c = f.create()
    if (proved)
      await expect(c.reconcile({ trigger: 'startup' })).rejects.toBeInstanceOf(
        RollbackSuspectedError,
      )
    else expect(await c.reconcile({ trigger: 'startup' })).toEqual({ state: 'blocked', pending: 1 })
    await c.drained()
    expect(await f.storage.port.list()).toEqual([f.record])
  },
)

test.each(['lag', 'ahead', 'losingHandover'] as const)(
  'fresh controller history handles %s without unsafe clearance',
  async (kind) => {
    const f = await adoptionFixture()
    f.missingChild()
    let authenticatedCatchUpRounds = 0
    f.params.catchUp = async () => {
      authenticatedCatchUpRounds++
      return 'complete'
    }
    if (kind === 'lag') f.handover()
    if (kind === 'ahead') {
      const info = f.chain.info
      f.chain.info = async (params) => ({ ...(await info(params)), controllerIndex: 1 })
    }
    if (kind === 'losingHandover') {
      await f.storage.port.clear(f.record.publishID)
      await f.storage.port.put({
        ...f.record,
        handover: { index: 1, successorKey: { alg: 'Ed25519', bytes: adoptionKey(6).publicKey } },
      })
      const info = f.chain.info
      f.chain.info = async (params) => {
        const result = await info(params)
        return {
          ...result,
          ...(result.nodes == null
            ? {}
            : {
                nodes: result.nodes.map((node) =>
                  node.nodeID === f.record.parentNodeID
                    ? { ...node, state: 'superseded' as const, adoptedChild: f.node(8) }
                    : node,
                ),
              }),
        }
      }
    }
    if (kind === 'lag') {
      const info = f.chain.info
      f.chain.info = async (params) => ({
        ...(await info(params)),
        controllerIndex: 0,
        controllerKey: adoptionKey(5).publicKey,
      })
    }
    let clearBeforeLossNotice = false
    f.params.onSecurityNotice = async (notice) => {
      if (notice.kind === 'superseded')
        clearBeforeLossNotice = (await f.storage.port.list()).length === 0
    }
    const c = f.create()
    if (kind === 'ahead')
      await expect(c.reconcile({ trigger: 'startup' })).rejects.toBeInstanceOf(
        ControllerMismatchError,
      )
    else await c.reconcile({ trigger: 'startup' })
    await c.drained()
    expect(authenticatedCatchUpRounds).toBeLessThanOrEqual(3)
    expect(await f.storage.port.list()).toHaveLength(kind === 'ahead' ? 1 : 0)
    if (kind === 'losingHandover') expect(clearBeforeLossNotice).toBe(true)
  },
)

test('matching journal replay precedes fresh child classification', async () => {
  const f = await adoptionFixture()
  let replayed = false
  const actions: Array<string> = []
  await f.journal.put({
    publishID: f.record.publishID,
    expectedHead: null,
    epoch: 1,
    kind: 'ledger',
    tokens: [],
    bodies: [],
    commit: new Uint8Array([1]),
    journal: new Uint8Array([2]),
  })
  f.params.replayJournal = async () => {
    actions.push('replay')
    replayed = true
    await f.journal.clear({ publishID: f.record.publishID, outcome: 'lost' })
  }
  const info = f.chain.info
  f.chain.info = async (params) => {
    if (params.nodes != null) {
      expect(replayed).toBe(true)
      actions.push('classify')
    }
    return info(params)
  }
  f.sign(async () => null)
  const c = f.create()
  expect(await c.reconcile({ trigger: 'startup' })).toEqual({ state: 'ready', pending: 1 })
  await c.drained()
  expect(actions[0]).toBe('replay')
  expect(actions[1]).toBe('classify')
  expect(f.requests).toHaveLength(1)
  expect(await f.storage.port.list()).toEqual([f.record])
})
