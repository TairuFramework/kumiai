import { deriveChainID, hubKeyPairFromSeed } from '@kumiai/hub-chain'
import type { ChainNodeStatus } from '@kumiai/hub-protocol'
import { HUB_ERROR_CODES, hubErrorFromCode, TopicNotBoundError } from '@kumiai/hub-protocol'
import type { LogHub } from '@kumiai/hub-tunnel'
import { createMemoryPeerStores, FakeHub } from '@kumiai/rpc-testing'
import { toB64U } from '@sozai/codec'
import { expect, test, vi } from 'vitest'

import { RollbackSuspectedError } from '../src/adoption-errors.js'
import type { AppCursorKey } from '../src/app-cursor.js'
import type { PendingAppFrame } from '../src/crypto.js'
import type { HubGroupIdentity } from '../src/hub-activation.js'
import { createTopicBindings } from '../src/topic-bindings.js'
import { createTopicResolver } from '../src/topic-resolver.js'
import { adoptionGenesis } from './fixtures/adoption-genesis.js'

function fixture(input?: {
  bindError?: Error
  onRefusal?: () => void
  holdBind?: Promise<void>
  bindEntered?: () => void
}) {
  const genesisKey = hubKeyPairFromSeed(new Uint8Array(32).fill(1)).publicKey
  const chainID = deriveChainID(genesisKey)
  const identity: HubGroupIdentity = {
    anchor: { genesisKey, initialControllerKey: null },
    chainID: toB64U(chainID),
    commitTag: toB64U(new Uint8Array(32).fill(11)),
    commitTopicID: 'commit-topic',
    rendezvousTag: toB64U(new Uint8Array(32).fill(12)),
    rendezvousTopicID: 'R-topic',
  }
  const base = new FakeHub()
  const hub: LogHub = {
    subscribe: base.subscribe.bind(base),
    publish: base.publish.bind(base),
    receive: base.receive.bind(base),
    fetchTopic: async () => ({ messages: [], head: null, oldest: null, gap: false }),
  }
  let missing = true
  let trusted: string | null = null
  const order: Array<string> = []
  let position = { audience: 'hub', chainID: identity.chainID, nodeID: 'P', epoch: 1 }
  let status: ChainNodeStatus['state'] = 'live'
  const topicID = createTopicResolver({ chainID }).resolve(toB64U(new Uint8Array(32).fill(10)))
  const bind = vi.fn(async () => {
    order.push('bind')
    input?.bindEntered?.()
    await input?.holdBind
    if (input?.bindError != null) throw input.bindError
    missing = false
    return { topicIDs: [topicID] }
  })
  hub.chain = {
    audience: 'hub',
    bind,
    info: async () => ({
      genesis: adoptionGenesis(),
      controllerKey: null,
      controllerIndex: 0,
      controllerSeq: 0,
      handovers: [],
    }),
    register: async () => {
      throw new Error('unused')
    },
    prove: async () => {
      throw new Error('unused')
    },
    control: async () => {
      throw new Error('unused')
    },
  }
  const subscribe = vi.spyOn(hub, 'subscribe').mockImplementation(() => {
    order.push('guard')
    if (missing) throw new TopicNotBoundError()
  })
  const load = vi.fn(async (_key: AppCursorKey) => {
    order.push('load')
    return trusted
  })
  const notice = vi.fn()
  const checkSaved = vi.fn(async () => {})
  const epochProof = vi.fn(async () => 'proof')
  const info = vi.spyOn(hub.chain, 'info')
  const abort = new AbortController()
  const bindings = createTopicBindings({
    source: 'hub:A',
    identity,
    hub,
    localDID: 'alice',
    signal: abort.signal,
    loadTrustedCursor: load,
    onRollback: notice,
    onRefusal: input?.onRefusal,
    installedStatus: async () => ({
      nodeID: position.nodeID,
      state: status,
      head: null,
      adoptedChild: null,
    }),
    proofs: {
      position: async () => position,
      checkSaved,
      proveInstalled: async () => position,
      epochProof,
      rendezvousProof: async () => 'proof',
      disarm() {},
      drained: async () => {},
    },
  })
  return {
    abort,
    bindings,
    hub,
    info,
    epochProof,
    checkSaved,
    bind,
    load,
    notice,
    order,
    subscribe,
    topicID,
    get position() {
      return position
    },
    setTrusted: (value: string | null) => {
      trusted = value
    },
    setMissing: (value: boolean) => {
      missing = value
    },
    setStatus: (value: ChainNodeStatus['state']) => {
      status = value
    },
    setNode: (nodeID: string) => {
      position = { ...position, nodeID, epoch: position.epoch + 1 }
    },
    advance: () => {
      position = { ...position, nodeID: 'C', epoch: 2 }
    },
  }
}

test('vanished bindings block repair even on empty topics', async () => {
  const f = fixture()
  const knownBoundBefore: Array<string> = []
  const pendingBefore: Array<PendingAppFrame> = []
  expect(knownBoundBefore).toEqual([])
  expect(pendingBefore).toEqual([])
  f.setTrusted('30')
  await expect(
    f.bindings.prepare({ tag: toB64U(new Uint8Array(32).fill(10)), historical: false }),
  ).rejects.toBeInstanceOf(RollbackSuspectedError)
  await expect(f.bindings.guard(f.topicID)).rejects.toBeInstanceOf(RollbackSuspectedError)
  expect(f.load.mock.calls[0]?.[0]).toEqual({
    source: 'hub:A',
    topicID: f.topicID,
    authority: { audience: 'hub', chainID: f.position.chainID, nodeID: 'P' },
  })
  expect(f.order.indexOf('load')).toBeLessThan(f.order.indexOf('guard'))
  expect(f.notice).toHaveBeenCalledWith(expect.objectContaining({ nodeID: 'P', epoch: 1 }))
  expect(f.bind).not.toHaveBeenCalled()
})

test('historical preparation repeats at every actual anchor', async () => {
  const f = fixture()
  f.setStatus('superseded')
  const preparedEpochs: Array<number> = []
  for (const epoch of [1, 2]) {
    expect(
      await f.bindings.prepare({ tag: toB64U(new Uint8Array(32).fill(10)), historical: true }),
    ).toBe('empty')
    preparedEpochs.push(epoch)
    if (epoch === 1) f.advance()
  }
  expect(preparedEpochs).toEqual([1, 2])
  expect(f.load).toHaveBeenCalledTimes(2)
  await expect(
    f.bindings.prepare({ tag: toB64U(new Uint8Array(32).fill(10)), historical: false }),
  ).rejects.toThrow('cannot bind')
  expect(f.bind).toHaveBeenCalledTimes(0)
  f.setStatus('live')
  expect(
    await f.bindings.prepare({ tag: toB64U(new Uint8Array(32).fill(10)), historical: false }),
  ).toBe('bound')
  f.setMissing(true)
  await expect(
    f.bindings.prepare({ tag: toB64U(new Uint8Array(32).fill(10)), historical: true }),
  ).rejects.toBeInstanceOf(RollbackSuspectedError)
})

test('retired pending topics are guarded before completion', async () => {
  const f = fixture()
  const retiredTopic = 'retired'
  await expect(
    f.bindings.guardRestored([{ frame: { topicID: retiredTopic } } as PendingAppFrame]),
  ).rejects.toBeInstanceOf(RollbackSuspectedError)
  expect(f.subscribe.mock.calls.map(([params]) => params.topicID)).toContain(retiredTopic)
})

test('failed trusted loads block guards and are retried', async () => {
  const f = fixture()
  f.load.mockRejectedValueOnce(new Error('storage'))
  await expect(
    f.bindings.prepare({ tag: toB64U(new Uint8Array(32).fill(10)), historical: false }),
  ).rejects.toThrow('storage')
  expect(f.subscribe).not.toHaveBeenCalled()
  expect(
    await f.bindings.prepare({ tag: toB64U(new Uint8Array(32).fill(10)), historical: false }),
  ).toBe('bound')
  expect(f.bind).toHaveBeenCalledTimes(1)
})

test('concurrent live preparations bind once and retain empty success as evidence', async () => {
  const f = fixture()
  const tag = toB64U(new Uint8Array(32).fill(10))
  expect(
    await Promise.all([
      f.bindings.prepare({ tag, historical: false }),
      f.bindings.prepare({ tag, historical: false }),
    ]),
  ).toEqual(['bound', 'bound'])
  expect(f.bind).toHaveBeenCalledTimes(1)
  expect(f.load).toHaveBeenCalledTimes(1)
  f.setMissing(true)
  f.setTrusted(null)
  await expect(f.bindings.prepare({ tag, historical: false })).rejects.toBeInstanceOf(
    RollbackSuspectedError,
  )
  expect(f.bind).toHaveBeenCalledTimes(1)
})

test('unguarded activity supplies no binding evidence', async () => {
  const f = fixture()
  expect(
    await f.bindings.prepare({ tag: toB64U(new Uint8Array(32).fill(10)), historical: true }),
  ).toBe('empty')
  expect(f.notice).not.toHaveBeenCalled()
  f.bindings.acknowledge({ topicID: f.topicID, audience: 'hub', chainID: f.position.chainID })
  await expect(f.bindings.guard(f.topicID)).rejects.toBeInstanceOf(RollbackSuspectedError)
  expect(f.bind).not.toHaveBeenCalled()
})

test('trusted loads use the exact installed key without authority fallback', async () => {
  const f = fixture()
  const loadedKeys: Array<AppCursorKey> = []
  f.load.mockImplementation(async (key) => {
    loadedKeys.push(key)
    return key.authority?.nodeID === 'future' ? '99' : null
  })
  expect(
    await f.bindings.prepare({ tag: toB64U(new Uint8Array(32).fill(10)), historical: true }),
  ).toBe('empty')
  expect(loadedKeys).toEqual([
    {
      source: 'hub:A',
      topicID: f.topicID,
      authority: { audience: 'hub', chainID: f.position.chainID, nodeID: 'P' },
    },
  ])
  expect(f.notice).not.toHaveBeenCalled()
})

test('replaced installed positions cannot finish a suspended cursor load', async () => {
  const f = fixture()
  let finish: (value: string | null) => void = () => {}
  f.load.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve
      }),
  )
  const operation = f.bindings.prepare({
    tag: toB64U(new Uint8Array(32).fill(10)),
    historical: false,
  })
  await vi.waitFor(() => expect(f.load).toHaveBeenCalled())
  f.advance()
  finish('30')
  await expect(operation).rejects.toThrow('position changed')
  expect(f.subscribe).not.toHaveBeenCalled()
  expect(f.bind).not.toHaveBeenCalled()
  await f.bindings.drained()
})

const appTag = toB64U(new Uint8Array(32).fill(10))

test.each(['source', 'audience', 'chainID', 'nodeID', 'topicID'] as const)(
  'foreign %s cursor cannot establish binding evidence',
  async (field) => {
    const f = fixture()
    const store = createMemoryPeerStores().appCursorStore
    const key: AppCursorKey = {
      source: 'hub:A',
      topicID: f.topicID,
      authority: { audience: 'hub', chainID: f.position.chainID, nodeID: 'P' },
    }
    const foreign = structuredClone(key)
    if (field === 'source' || field === 'topicID') foreign[field] = 'foreign'
    else if (foreign.authority) foreign.authority[field] = 'foreign'
    await store.save({ ...foreign, position: '30' })
    f.load.mockImplementation((key) => store.load(key))
    expect(await f.bindings.prepare({ tag: appTag, historical: true })).toBe('empty')
    expect(f.load).toHaveBeenCalledWith(key)
    expect(f.notice).not.toHaveBeenCalled()
    expect(await store.load(foreign)).toBe('30')
  },
)

test.each(['subscribe', 'fetch', 'publish', 'bind', 'cursor', 'pending'])(
  '%s evidence survives reconnect and cursor replacement without repair',
  async (kind) => {
    const f = fixture()
    if (kind === 'subscribe') {
      f.setMissing(false)
      await f.bindings.guard(f.topicID)
    } else if (kind === 'bind') {
      await f.bindings.prepare({ tag: appTag, historical: false })
    } else if (kind === 'cursor') {
      f.setTrusted('30')
      await expect(f.bindings.guard(f.topicID)).rejects.toBeInstanceOf(RollbackSuspectedError)
    } else if (kind === 'pending') {
      f.setMissing(false)
      await f.bindings.guardRestored([{ frame: { topicID: f.topicID } } as PendingAppFrame])
    } else {
      f.setMissing(false)
      await f.bindings.guard(f.topicID)
      if (kind === 'fetch')
        await f.hub.fetchTopic({
          topicID: f.topicID,
          subscriberDID: 'alice',
          requireBound: f.position.chainID,
          node: 'P',
          bound: true,
        })
      else
        await f.hub.publish({ topicID: f.topicID, senderDID: 'alice', payload: new Uint8Array() })
      f.bindings.acknowledge({ topicID: f.topicID, audience: 'hub', chainID: f.position.chainID })
    }
    const previousBinds = f.bind.mock.calls.length
    f.setMissing(true)
    f.setTrusted(null)
    f.advance()
    for (const historical of [false, true, false]) {
      await expect(f.bindings.prepare({ tag: appTag, historical })).rejects.toBeInstanceOf(
        RollbackSuspectedError,
      )
    }
    expect(f.bind).toHaveBeenCalledTimes(previousBinds)
    expect(f.notice).toHaveBeenCalledWith(expect.objectContaining({ nodeID: 'P', epoch: 1 }))
  },
)

test.each(['audience', 'chainID'] as const)(
  'foreign %s publication acknowledgement is rejected',
  async (field) => {
    const f = fixture()
    expect(() =>
      f.bindings.acknowledge({
        topicID: f.topicID,
        audience: 'hub',
        chainID: f.position.chainID,
        [field]: 'foreign',
      }),
    ).toThrow('authority differs')
    expect(await f.bindings.prepare({ tag: appTag, historical: true })).toBe('empty')
  },
)

test.each(['commit', 'R'])(
  'missing static %s binding blocks historical activation',
  async (name) => {
    const f = fixture()
    const tag = toB64U(new Uint8Array(32).fill(name === 'commit' ? 11 : 12))
    await expect(f.bindings.prepare({ tag, historical: true })).rejects.toBeInstanceOf(
      TopicNotBoundError,
    )
    expect(f.bind).not.toHaveBeenCalled()
  },
)

test.each(['startup', 'replay', 'catch-up'])(
  '%s prepares unchanged anchors again without erased epoch proofs',
  async () => {
    const f = fixture()
    f.setStatus('superseded')
    for (let step = 0; step < 3; step++) {
      expect(await f.bindings.prepare({ tag: appTag, historical: true })).toBe('empty')
    }
    expect(f.info).toHaveBeenCalledTimes(3)
    expect(f.subscribe).toHaveBeenCalledTimes(3)
    expect(f.epochProof).not.toHaveBeenCalled()
    expect(f.bind).not.toHaveBeenCalled()
    f.setStatus('live')
    expect(await f.bindings.prepare({ tag: appTag, historical: false })).toBe('bound')
    expect(f.epochProof).toHaveBeenCalledTimes(1)
  },
)

test.each(['genesis', 'authority', 'saved-proof'])(
  'invalid %s blocks before cursor loading or guards',
  async (kind) => {
    const f = fixture()
    if (kind === 'genesis')
      f.info.mockResolvedValueOnce({
        ...(await f.info({ chainID: f.position.chainID })),
        genesis: new Uint8Array(),
      })
    if (kind === 'authority') f.position.audience = 'foreign'
    if (kind === 'saved-proof')
      f.checkSaved.mockRejectedValueOnce(new Error('saved proof unavailable'))
    await expect(f.bindings.prepare({ tag: appTag, historical: true })).rejects.toThrow()
    expect(f.load).not.toHaveBeenCalled()
    expect(f.subscribe).not.toHaveBeenCalled()
  },
)

test('failed bind remains retryable and cannot fabricate evidence', async () => {
  const f = fixture()
  f.bind.mockRejectedValueOnce(new Error('offline'))
  await expect(f.bindings.prepare({ tag: appTag, historical: false })).rejects.toThrow('offline')
  expect(await f.bindings.prepare({ tag: appTag, historical: true })).toBe('empty')
  expect(await f.bindings.prepare({ tag: appTag, historical: false })).toBe('bound')
})

test.each([
  'imported cursor',
  'public unwrap',
  'inbox ingress',
  'restart without receipt',
  'legacy subscribe',
])('%s cannot claim trusted binding detection', async (kind) => {
  const f = fixture()
  const trustedHost = createMemoryPeerStores().appCursorStore
  const externalHost = createMemoryPeerStores().appCursorStore
  const key = {
    source: 'hub:A',
    topicID: f.topicID,
    authority: { audience: 'hub', chainID: f.position.chainID, nodeID: 'P' },
  }
  if (kind === 'imported cursor') await externalHost.save({ ...key, position: '30' })
  if (kind === 'public unwrap') {
    const { createFakeCrypto } = await import('./fixtures/fake-crypto.js')
    const crypto = createFakeCrypto()
    await crypto.unwrap({ bytes: await crypto.wrap({ bytes: new Uint8Array() }) })
  }
  if (kind === 'legacy subscribe')
    new FakeHub().subscribe({ topicID: f.topicID, subscriberDID: 'alice' })
  if (kind === 'inbox ingress') f.hub.receive({ subscriberDID: 'alice' })
  f.load.mockImplementation((key) => trustedHost.load(key))
  expect(await f.bindings.prepare({ tag: appTag, historical: true })).toBe('empty')
  expect(f.notice).not.toHaveBeenCalled()
  expect(f.load).toHaveBeenCalledWith(key)
  expect(await trustedHost.load(key)).toBeNull()
})

test('production preparation precedes each guarded qualified history fetch', async () => {
  const { createAppLane } = await import('../src/app-lane.js')
  const { createHubMux } = await import('../src/hub-mux.js')
  const { defineGroupProtocol } = await import('../src/protocol.js')
  const { createFakeCrypto } = await import('./fixtures/fake-crypto.js')
  const f = fixture()
  const nodes = ['P', 'C']
  f.setMissing(false)
  f.setStatus('superseded')
  const mux = createHubMux({ hub: f.hub, localDID: 'alice' })
  mux.start()
  const fetch = vi.spyOn(mux, 'fetchTopic').mockImplementation(async (params) => {
    f.order.push('fetch')
    expect(f.order.at(-2)).toBe('guard')
    expect(params).toMatchObject({
      topicID: f.topicID,
      node: f.position.nodeID,
      requireBound: f.position.chainID,
      bound: true,
    })
    return { messages: [], head: null, oldest: null, gap: false }
  })
  const lane = createAppLane({
    logSource: 'hub:A',
    mux,
    crypto: createFakeCrypto(),
    localDID: 'alice',
    protocols: { chat: defineGroupProtocol({ posted: { type: 'event', retain: 'log' } }) },
    eventHandlers: new Map(),
    retentionSeconds: 60,
    anchor: () => ({ secret: new Uint8Array(32), epoch: f.position.epoch }),
    groupID: () => 'group',
    prepare: () => f.bindings.prepare({ tag: appTag, historical: true }),
    cursorKey: async () => ({
      source: 'hub:A',
      topicID: f.topicID,
      authority: { audience: 'hub', chainID: f.position.chainID, nodeID: f.position.nodeID },
    }),
  })
  for (const node of nodes) {
    f.setNode(node)
    await lane.deliver()
    lane.reset()
  }
  expect(fetch.mock.calls.map(([p]) => p.node)).toEqual(nodes)
  expect(f.info).toHaveBeenCalledTimes(nodes.length)
  expect(f.subscribe).toHaveBeenCalledTimes(nodes.length + 1)
  for (const [params] of f.subscribe.mock.calls)
    expect(params.requireBound).toBe(f.position.chainID)
  expect(f.bind).not.toHaveBeenCalled()
  expect(f.epochProof).not.toHaveBeenCalled()
  expect(f.notice).not.toHaveBeenCalled()
  lane.dispose()
  await mux.dispose()
})

test('successful bind remains evidence after its follow-up subscription fails', async () => {
  const f = fixture()
  f.subscribe
    .mockImplementationOnce(() => {
      throw new TopicNotBoundError()
    })
    .mockImplementationOnce(() => {
      throw new Error('disconnected')
    })
  await expect(f.bindings.prepare({ tag: appTag, historical: false })).rejects.toThrow(
    'disconnected',
  )
  f.setMissing(true)
  await expect(f.bindings.prepare({ tag: appTag, historical: false })).rejects.toBeInstanceOf(
    RollbackSuspectedError,
  )
  expect(f.bind).toHaveBeenCalledTimes(1)
})

test('mismatched bind replies cannot establish binding evidence', async () => {
  const f = fixture()
  f.bind.mockResolvedValueOnce({ topicIDs: ['foreign-topic'] })
  await expect(f.bindings.prepare({ tag: appTag, historical: false })).rejects.toThrow(
    'different topic',
  )
  expect(await f.bindings.prepare({ tag: appTag, historical: true })).toBe('empty')
  expect(f.notice).not.toHaveBeenCalled()
})

test.each([HUB_ERROR_CODES.staleEpoch, HUB_ERROR_CODES.superseded])(
  'a refused binding triggers installed status without replacing the original error (%s)',
  async (code) => {
    const error = hubErrorFromCode({ code, message: 'Authenticated bind refusal' })
    if (error == null) throw new Error('Missing refusal error')
    let triggered = 0
    const f = fixture({
      bindError: error,
      onRefusal: () => {
        triggered++
      },
    })
    await expect(
      f.bindings.prepare({ tag: toB64U(new Uint8Array(32).fill(10)), historical: false }),
    ).rejects.toBe(error)
    expect(triggered).toBe(1)
  },
)

test('an aborted binding ignores a late authenticated refusal', async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const error = hubErrorFromCode({ code: HUB_ERROR_CODES.superseded, message: 'Late bind refusal' })
  if (error == null) throw new Error('Missing refusal error')
  let triggered = 0
  const f = fixture({
    bindError: error,
    holdBind: release.promise,
    bindEntered: () => entered.resolve(),
    onRefusal: () => {
      triggered++
    },
  })
  const work = f.bindings.prepare({ tag: toB64U(new Uint8Array(32).fill(10)), historical: false })
  await entered.promise
  f.abort.abort()
  release.resolve()
  await expect(work).rejects.toBeInstanceOf(Error)
  await f.bindings.drained()
  expect(triggered).toBe(0)
})
