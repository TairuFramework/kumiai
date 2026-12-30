import { deriveChainID, hubKeyPairFromSeed } from '@kumiai/hub-chain'
import type { ChainNodeStatus } from '@kumiai/hub-protocol'
import { HubErrors, TopicNotBoundError } from '@kumiai/hub-protocol'
import type { HubChainCapability, LogHub, MailboxHubEvents } from '@kumiai/hub-tunnel'
import { createMemoryPeerStores, FakeHub } from '@kumiai/rpc-testing'
import { defer } from '@sozai/async'
import { toB64U } from '@sozai/codec'
import { EventEmitter } from '@sozai/event'
import { expect, type Mock, test, vi } from 'vitest'

import { RollbackSuspectedError } from '../src/adoption-errors.js'
import { validateInfo } from '../src/adoption-validation.js'
import type { AppCursorKey } from '../src/app-cursor.js'
import type { PendingAppFrame } from '../src/crypto.js'
import type { HubGroupIdentity } from '../src/hub-activation.js'
import { createTopicBindings, type TopicBindings } from '../src/topic-bindings.js'
import { createTopicResolver } from '../src/topic-resolver.js'
import { adoptionGenesis } from './fixtures/adoption-genesis.js'

type BindingsFixtureParams = {
  bindError?: Error
  onRefusal?: () => void
  holdBind?: Promise<void>
  bindEntered?: () => void
  events?: MailboxHubEvents
  revision?: number
}
type InstalledPosition = { audience: string; chainID: string; nodeID: string; epoch: number }
type BindingsFixture = {
  abort: AbortController
  bindings: TopicBindings
  hub: LogHub
  info: Mock<HubChainCapability['info']>
  epochProof: Mock<() => Promise<string>>
  checkSaved: Mock<() => Promise<void>>
  bind: Mock<() => Promise<{ topicIDs: Array<string> }>>
  load: Mock<(key: AppCursorKey) => Promise<string | null>>
  notice: Mock<(proved: InstalledPosition) => void>
  order: Array<string>
  subscribe: Mock<LogHub['subscribe']>
  topicID: string
  readonly position: InstalledPosition
  setTrusted(value: string | null): void
  setMissing(value: boolean): void
  setStatus(value: ChainNodeStatus['state']): void
  setNode(nodeID: string): void
  advance(): void
  setPosition(value: Partial<InstalledPosition>): void
  setRevision(value: number | undefined): void
  replaceChain(): void
  setAudience(value: string): void
  requests(): number
}
type ArmedFixture = BindingsFixture & {
  events: MailboxHubEvents
  prepare(historical?: boolean): Promise<'bound' | 'empty'>
}
type ArmedFixtureChange = [name: string, change: (f: ArmedFixture) => unknown]

function fixture(input?: BindingsFixtureParams): BindingsFixture {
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
    ...(input?.events == null ? {} : { events: input.events }),
    subscribe: base.subscribe.bind(base),
    publish: base.publish.bind(base),
    receive: base.receive.bind(base),
    fetchTopic: async () => ({ messages: [], head: null, oldest: null, gap: false }),
  }
  let missing = true
  let revision = input?.revision
  let trusted: string | null = null
  const order: Array<string> = []
  let position: InstalledPosition = {
    audience: 'hub',
    chainID: identity.chainID,
    nodeID: 'P',
    epoch: 1,
  }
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
  const chain: HubChainCapability = {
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
  hub.chain = chain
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
  const info = vi.spyOn(chain, 'info')
  const abort = new AbortController()
  const bindings = createTopicBindings({
    source: 'hub:A',
    identity,
    hub,
    localDID: 'alice',
    signal: abort.signal,
    loadTrustedCursor: load,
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
      checkedInfo: async () => {
        await checkSaved()
        const result = await chain.info({ chainID: identity.chainID })
        validateInfo(result, genesisKey)
        return result
      },
      revision: () => revision,
      proveInstalled: async () => position,
      epochProof,
      rendezvousProof: async () => 'proof',
      disarm() {},
      drained: async () => {},
    },
  })
  bindings.events.on('rollbackSuspected', notice)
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
    setPosition: (value: Partial<InstalledPosition>) => {
      position = { ...position, ...value }
    },
    setRevision: (value: number | undefined) => {
      revision = value
    },
    replaceChain: () => {
      hub.chain = { ...chain }
    },
    setAudience: (value: string) => {
      Object.assign(chain, { audience: value })
      position = { ...position, audience: value }
    },
    requests: () => info.mock.calls.length + subscribe.mock.calls.length + bind.mock.calls.length,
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
  const { promise, resolve: finish } = defer<string | null>()
  f.load.mockImplementationOnce(() => promise)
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

test.each(['STALE_EPOCH', 'SUPERSEDED'] as const)(
  'a refused binding triggers installed status without replacing the original error (%s)',
  async (reason) => {
    const error = HubErrors.create(reason, { message: 'Authenticated bind refusal' })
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
  const error = HubErrors.create('SUPERSEDED', { message: 'Late bind refusal' })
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

function armedFixture(input?: BindingsFixtureParams): ArmedFixture {
  const events: MailboxHubEvents = new EventEmitter()
  const f = fixture({ events, revision: 1, ...input })
  const prepare = (historical = false) => f.bindings.prepare({ tag: appTag, historical })
  return { ...f, events, prepare }
}

test('a confirmed topic is prepared again without a request', async () => {
  const f = armedFixture()
  expect(await f.prepare()).toBe('bound')
  const before = f.requests()
  expect(await f.prepare()).toBe('bound')
  expect(await f.prepare(true)).toBe('bound')
  expect(f.requests()).toBe(before)
  expect(f.checkSaved).toHaveBeenCalledTimes(1)
})

test.each([
  ['a new proof', (f) => f.setRevision(2)],
  ['a disarmed proof', (f) => f.setRevision(undefined)],
  ['another node', (f) => f.setPosition({ nodeID: 'C' })],
  ['another epoch', (f) => f.setPosition({ epoch: 2 })],
  ['another audience', (f) => f.setAudience('other-hub')],
  ['another chain capability', (f) => f.replaceChain()],
  ['a forgotten topic', (f) => f.bindings.forget(f.topicID)],
  [
    'a failed subscription',
    (f) =>
      f.events.emit('status', {
        type: 'subscriptionFailed',
        topicID: f.topicID,
        error: new Error('refused'),
      }),
  ],
] satisfies Array<ArmedFixtureChange>)(
  '%s makes the next preparation ask the hub',
  async (_, change) => {
    const f = armedFixture()
    f.setMissing(false)
    expect(await f.prepare()).toBe('bound')
    await change(f)
    const before = f.requests()
    expect(await f.prepare()).toBe('bound')
    expect(f.requests()).toBe(before + 2)
  },
)

test('losing one topic keeps the others confirmed', async () => {
  const f = armedFixture()
  f.setMissing(false)
  await f.prepare()
  await f.events.emit('status', {
    type: 'subscriptionFailed',
    topicID: 'other-topic',
    error: new Error('refused'),
  })
  f.bindings.forget('other-topic')
  const before = f.requests()
  expect(await f.prepare()).toBe('bound')
  expect(f.requests()).toBe(before)
})

test.each([
  ['the hub adapter has no events', { events: undefined, revision: 1 }],
  ['no proof is armed', { revision: undefined }],
])('every preparation asks when %s', async (_, input) => {
  const f = armedFixture(input)
  f.setMissing(false)
  for (let count = 1; count <= 3; count++) {
    expect(await f.prepare()).toBe('bound')
    expect(f.subscribe).toHaveBeenCalledTimes(count)
  }
})

test('empty history and errors are not remembered', async () => {
  const f = armedFixture()
  expect(await f.prepare(true)).toBe('empty')
  expect(await f.prepare(true)).toBe('empty')
  expect(f.subscribe).toHaveBeenCalledTimes(2)
  f.subscribe.mockImplementationOnce(() => {
    throw new Error('offline')
  })
  await expect(f.prepare(true)).rejects.toThrow('offline')
  expect(await f.prepare(true)).toBe('empty')
  expect(f.subscribe).toHaveBeenCalledTimes(4)
})

test.each([
  ['the proof changes', (f) => f.setRevision(2)],
  ['the topic is forgotten', (f) => f.bindings.forget(f.topicID)],
] satisfies Array<ArmedFixtureChange>)(
  'a confirmation is not remembered when %s during its requests',
  async (_, change) => {
    const f = armedFixture()
    f.setMissing(false)
    f.subscribe.mockImplementationOnce(() => {
      change(f)
    })
    expect(await f.prepare()).toBe('bound')
    const before = f.requests()
    expect(await f.prepare()).toBe('bound')
    expect(f.requests()).toBe(before + 2)
  },
)

test('a confirmation made under another proof is dropped even if the revision returns', async () => {
  const f = armedFixture()
  f.setMissing(false)
  f.subscribe.mockImplementationOnce(() => {
    f.setRevision(2)
  })
  expect(await f.prepare()).toBe('bound')
  f.setRevision(1)
  const before = f.requests()
  expect(await f.prepare()).toBe('bound')
  expect(f.requests()).toBe(before + 2)
})

test('preparations at the same time ask and bind once', async () => {
  const f = armedFixture()
  expect(await Promise.all([f.prepare(), f.prepare(), f.prepare()])).toEqual([
    'bound',
    'bound',
    'bound',
  ])
  expect(f.bind).toHaveBeenCalledTimes(1)
  expect(f.info).toHaveBeenCalledTimes(1)
  expect(f.subscribe).toHaveBeenCalledTimes(2)
})

test('a disposed peer gets no remembered answer and stops listening', async () => {
  const f = armedFixture()
  await f.prepare()
  f.abort.abort(new Error('disposed'))
  await expect(f.prepare()).rejects.toThrow('disposed')
  expect(f.events.listenerCount('status')).toBe(0)
})

test.each(['guard', 'guardRestored'] as const)(
  '%s reports a binding that vanished after a remembered preparation',
  async (method) => {
    const f = armedFixture()
    await f.prepare()
    f.setMissing(true)
    expect(await f.prepare()).toBe('bound')
    await expect(
      method === 'guard'
        ? f.bindings.guard(f.topicID)
        : f.bindings.guardRestored([{ frame: { topicID: f.topicID } } as PendingAppFrame]),
    ).rejects.toBeInstanceOf(RollbackSuspectedError)
    await expect(f.prepare()).rejects.toBeInstanceOf(RollbackSuspectedError)
    expect(f.bind).toHaveBeenCalledTimes(1)
  },
)

test('a forgotten topic keeps its evidence and is not bound again', async () => {
  const f = armedFixture()
  await f.prepare()
  f.setMissing(true)
  f.bindings.forget(f.topicID)
  await expect(f.prepare()).rejects.toBeInstanceOf(RollbackSuspectedError)
  expect(f.notice).toHaveBeenCalledTimes(1)
  expect(f.bind).toHaveBeenCalledTimes(1)
})
