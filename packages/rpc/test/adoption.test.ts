import {
  assertHubPublicKey,
  deriveChainID,
  deriveNodeID,
  hubKeyPairFromSeed,
} from '@kumiai/hub-chain'
import type { ChainNodeStatus } from '@kumiai/hub-protocol'
import { NodeUnknownError } from '@kumiai/hub-protocol'
import type { HubChainCapability, HubChainInfo } from '@kumiai/hub-tunnel'
import { testAdoptionObligationsConformance } from '@kumiai/rpc-conformance'
import { fromB64U, toB64U } from '@sozai/codec'
import { afterEach, expect, test, vi } from 'vitest'

import type { HubController } from '../src/index.js'
import {
  AdoptionProtocolError,
  type AdoptionRecord,
  type ControllerKey,
  createAdoptionCoordinator,
  type ProvedPosition,
  type SecurityNotice,
} from '../src/index.js'
import { adoptionGenesis } from './fixtures/adoption-genesis.js'
import { createAdoptionStore as store } from './fixtures/adoption-store.js'
import { createMemoryCommitJournal } from './fixtures/journal.js'

afterEach(() => vi.useRealTimers())

const key = (n: number): ControllerKey => ({
  alg: 'Ed25519',
  bytes: hubKeyPairFromSeed(new Uint8Array(32).fill(n)).publicKey,
})
const genesis = key(1)
const chainID = toB64U(deriveChainID(genesis.bytes))
const node = (n: number) =>
  toB64U(deriveNodeID({ chainID: deriveChainID(genesis.bytes), publicKey: key(n).bytes }))
const parent = node(2)
const child = node(3)
const sibling = node(4)
const audience = 'did:key:z6MkiTBz1yKj9FZgJcJu3HNYEXv5p7Q7FYbVwnWDqDTP1QnP'
const record: AdoptionRecord = {
  publishID: 'publish',
  audience,
  parentNodeID: parent,
  childNodeID: child,
  parentEpoch: 2,
  signerKey: key(5),
  signerIndex: 0,
  handover: null,
}

testAdoptionObligationsConformance({
  label: 'restartable host store',
  createStore: () => {
    const s = store()
    return { store: s.port, restart: s.restart }
  },
})

testAdoptionObligationsConformance({
  label: 'validating restartable host store',
  createStore: () => {
    const storage = store()
    const port = {
      ...storage.port,
      async put(value: AdoptionRecord) {
        for (const id of [value.parentNodeID, value.childNodeID]) {
          if (fromB64U(id).length !== 32 || toB64U(fromB64U(id)) !== id)
            throw new Error('Invalid node ID')
        }
        if (value.signerKey != null) assertHubPublicKey(value.signerKey.bytes)
        if (value.handover != null) assertHubPublicKey(value.handover.successorKey.bytes)
        await storage.port.put(value)
      },
    }
    return { store: port, restart: storage.restart }
  },
})

function fixture() {
  const storage = store()
  const journal = createMemoryCommitJournal()
  const notices: Array<SecurityNotice> = []
  const trace: Array<string> = []
  let local: HubController | null = { key: key(5).bytes, index: 0, history: [key(5).bytes] }
  let info: HubChainInfo = {
    genesis: adoptionGenesis(),
    controllerKey: key(5).bytes,
    controllerIndex: 0,
    controllerSeq: 0,
    handovers: [],
  }
  let statuses: Array<ChainNodeStatus> = [
    { nodeID: parent, state: 'live', adoptedChild: null, head: null },
    { nodeID: child, state: 'live', adoptedChild: null, head: null },
  ]
  let proved: ProvedPosition | null = null
  let lookupError: Error | null = null
  let strand = false
  let rounds = 0
  let onReplay = async () => {}
  let onCatchUp = async () => {}
  let onInfo = () => {}
  let transform = (value: HubChainInfo): HubChainInfo => value
  let currentAudience = audience
  let laneActive = false
  let tail = Promise.resolve()
  const runInLane = <T>(work: () => Promise<T>): Promise<T> => {
    const task = tail.then(async () => {
      laneActive = true
      trace.push('enter')
      try {
        return await work()
      } finally {
        laneActive = false
        trace.push('exit')
      }
    })
    tail = task.then(
      () => {},
      () => {},
    )
    return task
  }
  const chain: HubChainCapability = {
    get audience() {
      return currentAudience
    },
    register: async () => {
      throw new Error('unsupported')
    },
    bind: async () => {
      throw new Error('unsupported')
    },
    prove: async () => {
      throw new Error('unsupported')
    },
    control: async () => {
      throw new Error('unsupported')
    },
    info: async (params) => {
      expect(laneActive).toBe(true)
      trace.push(params.nodes == null ? 'group' : params.nodes.join(','))
      onInfo()
      if (lookupError != null) throw lookupError
      return transform(
        structuredClone({
          ...info,
          ...(params.nodes == null
            ? {}
            : {
                nodes: params.nodes.map(
                  (id) =>
                    statuses.find((s) => s.nodeID === id) ?? {
                      nodeID: id,
                      state: null,
                      adoptedChild: null,
                      head: null,
                    },
                ),
              }),
        }),
      )
    },
  }
  let capability: HubChainCapability | undefined = chain
  const create = (genesisKey: ControllerKey = genesis) =>
    createAdoptionCoordinator({
      groupID: 'group',
      genesisKey,
      obligations: storage.port,
      journal,
      mls: { hubController: async () => local },
      chain: () => capability,
      runInLane,
      replayJournal: async () => {
        expect(laneActive).toBe(true)
        trace.push('replay')
        await onReplay()
      },
      catchUp: async () => {
        expect(laneActive).toBe(true)
        expect(trace.lastIndexOf('replay')).toBeGreaterThan(trace.lastIndexOf('enter'))
        await onCatchUp()
        trace.push('catchUp')
        rounds++
        return strand ? 'stranded' : 'complete'
      },
      readProved: async () => proved,
      onSecurityNotice: (notice) => {
        expect(laneActive).toBe(false)
        notices.push(notice)
        throw new Error('host callback')
      },
    })
  return {
    storage,
    journal,
    notices,
    trace,
    create,
    runInLane,
    transform: (v: (info: HubChainInfo) => HubChainInfo) => {
      transform = v
    },
    replaceCapability: () => {
      capability = { ...chain }
    },
    setLocal: (v: HubController | null) => {
      local = v
    },
    setInfo: (v: Partial<HubChainInfo>) => {
      info = { ...info, ...v }
    },
    setStatuses: (v: Array<ChainNodeStatus>) => {
      statuses = v
    },
    setProved: (v: ProvedPosition) => {
      proved = v
    },
    setError: (v: Error) => {
      lookupError = v
    },
    setStrand: () => {
      strand = true
    },
    rounds: () => rounds,
    onCatchUp: (v: () => Promise<void>) => {
      onCatchUp = v
    },
    onReplay: (v: () => Promise<void>) => {
      onReplay = v
    },
    onInfo: (v: () => void) => {
      onInfo = v
    },
    changeAudience: () => {
      currentAudience = 'did:key:replacement'
    },
  }
}

test('construction performs no I/O', () => {
  const f = fixture()
  expect(f.create().state()).toBe('reconciling')
  expect(f.trace).toEqual([])
})

test.each(['startup', 'reconnect', 'adoptedRotation'] as const)(
  'compares group authority with an empty store on %s',
  async (trigger) => {
    const f = fixture()
    f.setInfo({ controllerKey: key(6).bytes })
    const c = f.create()
    await expect(c.reconcile({ trigger })).rejects.toThrow('controller')
    expect(c.state()).toBe('blocked')
    expect(f.trace).toContain('group')
    expect(f.notices).toContainEqual(expect.objectContaining({ kind: 'controllerMismatch' }))
  },
)

test.each(['live', 'superseded', 'dead'] as const)(
  'retains an owed adoption when its child is %s',
  async (state) => {
    const f = fixture()
    await f.storage.port.put(record)
    f.setStatuses([
      { nodeID: parent, state: 'live', adoptedChild: null, head: null },
      { nodeID: child, state, adoptedChild: state === 'superseded' ? sibling : null, head: null },
    ])
    expect(await f.create().reconcile({ trigger: 'startup' })).toEqual({
      state: 'ready',
      pending: 1,
    })
    expect(await f.storage.port.list()).toEqual([record])
  },
)

test.each(['adopted', 'sibling', 'dead'] as const)('settles a %s parent', async (kind) => {
  const f = fixture()
  await f.storage.port.put(record)
  f.setStatuses([
    {
      nodeID: parent,
      state: kind === 'dead' ? 'dead' : 'superseded',
      adoptedChild: kind === 'adopted' ? child : kind === 'sibling' ? sibling : null,
      head: null,
    },
  ])
  expect(await f.create().reconcile({ trigger: 'startup' })).toEqual({ state: 'ready', pending: 0 })
  expect(await f.storage.port.list()).toEqual([])
})

test.each([child, sibling])(
  'retains a missing child when persisted proof names a forgotten node %s',
  async (provedNode) => {
    const f = fixture()
    await f.storage.port.put(record)
    f.setStatuses([{ nodeID: parent, state: 'live', adoptedChild: null, head: null }])
    f.setProved({ audience, chainID, nodeID: provedNode, epoch: 3 })
    const c = f.create()
    await expect(c.reconcile({ trigger: 'startup' })).rejects.toThrow('rollback')
    expect(c.state()).toBe('blocked')
    expect(await f.storage.port.list()).toEqual([record])
    expect(f.trace).toContain(provedNode)
    expect(f.notices).toContainEqual(
      expect.objectContaining({ kind: 'rollbackSuspected', nodeID: provedNode, epoch: 3 }),
    )
  },
)

test('clears an orphan when a proved sibling is still known', async () => {
  const f = fixture()
  await f.storage.port.put(record)
  f.setStatuses([
    { nodeID: parent, state: 'live', adoptedChild: null, head: null },
    { nodeID: sibling, state: 'live', adoptedChild: null, head: null },
  ])
  f.setProved({ audience, chainID, nodeID: sibling, epoch: 3 })
  expect(await f.create().reconcile({ trigger: 'startup' })).toEqual({ state: 'ready', pending: 0 })
  expect(f.trace).toContain(sibling)
  expect(await f.storage.port.list()).toEqual([])
})

test.each(['absent', 'old', 'audience', 'chain'] as const)(
  'clears never-published records with %s proof',
  async (scope) => {
    const f = fixture()
    await f.storage.port.put(record)
    f.setStatuses([{ nodeID: parent, state: 'live', adoptedChild: null, head: null }])
    if (scope !== 'absent')
      f.setProved({
        audience: scope === 'audience' ? 'other' : audience,
        chainID: scope === 'chain' ? node(8) : chainID,
        nodeID: sibling,
        epoch: scope === 'old' ? 2 : 3,
      })
    expect((await f.create().reconcile({ trigger: 'startup' })).pending).toBe(0)
  },
)

test.each(['unknown parent', 'unknown chain'] as const)('preserves duties on %s', async (kind) => {
  const f = fixture()
  await f.storage.port.put(record)
  if (kind === 'unknown chain') f.setError(new NodeUnknownError('unknown chain'))
  else f.setStatuses([])
  expect((await f.create().reconcile({ trigger: 'startup' })).pending).toBe(1)
  expect(await f.storage.port.list()).toEqual([record])
})

test('replays the accepted journal before catch-up in one lane operation and reloads duties', async () => {
  const f = fixture()
  await f.storage.port.put(record)
  await f.journal.put({
    publishID: record.publishID,
    epoch: 3,
    expectedHead: 'head',
    acceptedAs: 'accepted',
    kind: 'ledger',
    commit: new Uint8Array([1]),
    journal: new Uint8Array([2]),
    tokens: [],
    bodies: [],
    transition: { rotation: new Uint8Array([3]), handover: new Uint8Array([4]), delegation: null },
  })
  const original = await f.journal.get()
  f.onReplay(async () => {
    expect(await f.journal.get()).toEqual(original)
    await f.journal.clear({ publishID: record.publishID, outcome: 'installed' })
    f.setStatuses([{ nodeID: parent, state: 'superseded', adoptedChild: child, head: null }])
  })
  expect((await f.create().reconcile({ trigger: 'startup' })).pending).toBe(0)
  expect(f.trace.filter((s) => s === 'enter')).toHaveLength(1)
  expect(f.trace.indexOf('replay')).toBeLessThan(f.trace.indexOf('catchUp'))
})

test('stops after three authenticated catch-up rounds when the hub remains ahead', async () => {
  const f = fixture()
  f.setInfo({ controllerIndex: 1, controllerKey: key(6).bytes })
  await expect(f.create().reconcile({ trigger: 'startup' })).rejects.toThrow('controller')
  expect(f.rounds()).toBe(3)
})

test('reports authenticated removal as stranded', async () => {
  const f = fixture()
  f.setStrand()
  expect((await f.create().reconcile({ trigger: 'startup' })).state).toBe('stranded')
  expect(f.notices).toEqual([])
})

test.each(['absent', 'different', 'equal index', 'handover'] as const)(
  'retains adopted duties with %s controller evidence',
  async (kind) => {
    const f = fixture()
    await f.storage.port.put(
      kind === 'handover' ? { ...record, handover: { index: 1, successorKey: key(6) } } : record,
    )
    f.setStatuses([{ nodeID: parent, state: 'superseded', adoptedChild: child, head: null }])
    if (kind === 'absent') f.setLocal({ key: key(5).bytes, index: 1, history: [] })
    if (kind === 'different')
      f.setLocal({ key: key(6).bytes, index: 1, history: [key(6).bytes, key(6).bytes] })
    if (kind === 'equal index') f.setInfo({ controllerKey: key(6).bytes })
    await expect(f.create().reconcile({ trigger: 'startup' })).rejects.toThrow()
    expect(await f.storage.port.list()).toHaveLength(1)
  },
)

test('accepts recurring keys by their authenticated indices after later handovers', async () => {
  const f = fixture()
  await f.storage.port.put({ ...record, handover: { index: 1, successorKey: key(6) } })
  f.setLocal({ key: key(5).bytes, index: 2, history: [key(5).bytes, key(6).bytes, key(5).bytes] })
  f.setInfo({ controllerIndex: 2 })
  f.setStatuses([{ nodeID: parent, state: 'superseded', adoptedChild: child, head: null }])
  expect((await f.create().reconcile({ trigger: 'startup' })).pending).toBe(0)
})

test('retains duties when the audience changes during a lookup', async () => {
  const f = fixture()
  await f.storage.port.put(record)
  f.setStatuses([{ nodeID: parent, state: 'dead', adoptedChild: null, head: null }])
  f.onInfo(f.changeAudience)
  await expect(f.create().reconcile({ trigger: 'startup' })).rejects.toThrow()
  expect(await f.storage.port.list()).toEqual([record])
})

test('retains duties when a clear fails and blocks publication', async () => {
  const f = fixture()
  await f.storage.port.put(record)
  f.storage.refuseClear()
  f.setStatuses([{ nodeID: parent, state: 'dead', adoptedChild: null, head: null }])
  const c = f.create()
  await expect(c.reconcile({ trigger: 'startup' })).rejects.toThrow('clear failed')
  expect(c.state()).toBe('blocked')
  expect(await f.storage.port.list()).toEqual([record])
})

test.each([Number.NaN, -1, Number.MAX_SAFE_INTEGER, 1.5])(
  'rejects unsafe parent epochs %s without clearing',
  async (parentEpoch) => {
    const f = fixture()
    await f.storage.port.put({ ...record, parentEpoch })
    await expect(f.create().reconcile({ trigger: 'startup' })).rejects.toThrow()
    expect(await f.storage.port.list()).toHaveLength(1)
  },
)

test('rejects untagged or invalid genesis keys without I/O', () => {
  const f = fixture()
  const c = f.create()
  expect(c.state()).toBe('reconciling')
  expect(() =>
    createAdoptionCoordinator({
      groupID: 'group',
      genesisKey: { alg: 'Ed25519', bytes: new Uint8Array(32) },
      obligations: f.storage.port,
      journal: f.journal,
      mls: { hubController: async () => null },
      chain: () => undefined,
      runInLane: f.runInLane,
      replayJournal: async () => {},
      catchUp: async () => 'complete',
      readProved: async () => null,
    }),
  ).toThrow()
})

test.each(['duplicate', 'missing', 'sequence', 'index', 'genesis'] as const)(
  'retains duties on malformed %s observations',
  async (kind) => {
    const f = fixture()
    await f.storage.port.put(record)
    f.setStatuses([
      { nodeID: parent, state: 'superseded', adoptedChild: child, head: null },
      { nodeID: child, state: 'live', adoptedChild: null, head: null },
    ])
    f.transform((info) => {
      if (kind === 'duplicate' && info.nodes?.[0] != null) {
        return { ...info, nodes: [info.nodes[0], info.nodes[0]] }
      }
      if (kind === 'missing' && info.nodes != null) return { ...info, nodes: [] }
      if (kind === 'sequence') return { ...info, controllerSeq: Number.MAX_SAFE_INTEGER + 1 }
      if (kind === 'index') return { ...info, controllerIndex: -1 }
      if (kind === 'genesis') return { ...info, genesis: key(9).bytes }
      return info
    })
    const c = f.create()
    await expect(c.reconcile({ trigger: 'startup' })).rejects.toThrow(AdoptionProtocolError)
    expect(c.state()).toBe('blocked')
    expect(await f.storage.port.list()).toEqual([record])
  },
)

test('retains the orphan when the separate proved-node lookup fails', async () => {
  const f = fixture()
  await f.storage.port.put(record)
  f.setStatuses([{ nodeID: parent, state: 'live', adoptedChild: null, head: null }])
  f.setProved({ audience, chainID, nodeID: sibling, epoch: 3 })
  f.transform((info) => {
    if (info.nodes?.length === 1) throw new Error('proof transport failure')
    return info
  })
  await expect(f.create().reconcile({ trigger: 'startup' })).rejects.toThrow(
    'proof transport failure',
  )
  expect(await f.storage.port.list()).toEqual([record])
})

test('matches node statuses by ID when the hub reverses them', async () => {
  const f = fixture()
  await f.storage.port.put(record)
  f.setStatuses([{ nodeID: parent, state: 'superseded', adoptedChild: child, head: null }])
  f.transform((info) => ({
    ...info,
    ...(info.nodes == null ? {} : { nodes: [...info.nodes].reverse() }),
  }))
  expect((await f.create().reconcile({ trigger: 'startup' })).pending).toBe(0)
})

test('uses the missing child epoch when a matching journal remains after replay', async () => {
  const f = fixture()
  await f.storage.port.put(record)
  f.setStatuses([{ nodeID: parent, state: 'live', adoptedChild: null, head: null }])
  await f.journal.put({
    publishID: record.publishID,
    epoch: 3,
    expectedHead: null,
    kind: 'ledger',
    commit: new Uint8Array([1]),
    journal: new Uint8Array([2]),
    tokens: [],
    bodies: [],
  })
  f.setProved({ audience, chainID, nodeID: sibling, epoch: 3 })
  await expect(f.create().reconcile({ trigger: 'startup' })).rejects.toThrow('rollback')
  expect(f.notices).toContainEqual(
    expect.objectContaining({ kind: 'rollbackSuspected', nodeID: child, epoch: 3 }),
  )
  expect(await f.storage.port.list()).toEqual([record])
})

test('deduplicates blocking notices for the same condition across fresh checks', async () => {
  const f = fixture()
  f.setInfo({ controllerKey: key(6).bytes })
  const c = f.create()
  await expect(c.reconcile({ trigger: 'startup' })).rejects.toThrow()
  await expect(c.reconcile({ trigger: 'reconnect' })).rejects.toThrow()
  await c.drained()
  expect(f.notices.filter((n) => n.kind === 'controllerMismatch')).toHaveLength(1)
})

test('reports missing authenticated history as a controller mismatch', async () => {
  const f = fixture()
  f.setLocal({ key: key(5).bytes, index: 0, history: [] })
  const c = f.create()
  await expect(c.reconcile({ trigger: 'startup' })).rejects.toThrow()
  await c.drained()
  expect(f.notices).toContainEqual(expect.objectContaining({ kind: 'controllerMismatch' }))
})

test('rejects capability absence without an unbound fallback', async () => {
  const f = fixture()
  const c = createAdoptionCoordinator({
    groupID: 'group',
    genesisKey: genesis,
    obligations: f.storage.port,
    journal: f.journal,
    mls: { hubController: async () => null },
    chain: () => undefined,
    runInLane: f.runInLane,
    replayJournal: async () => {},
    catchUp: async () => 'complete',
    readProved: async () => null,
  })
  await expect(c.reconcile({ trigger: 'startup' })).rejects.toThrow('capability')
  expect(c.state()).toBe('blocked')
})

test('retains an owed controller-less duty without asking for a controller', async () => {
  const f = fixture()
  f.setLocal(null)
  f.setInfo({ controllerKey: null })
  await f.storage.port.put({ ...record, signerKey: null })
  expect(await f.create().reconcile({ trigger: 'startup' })).toEqual({ state: 'ready', pending: 1 })
})

test('reloads authority after authenticated catch-up advances MLS', async () => {
  const f = fixture()
  f.setInfo({ controllerKey: key(6).bytes, controllerIndex: 1 })
  let observations = 0
  f.onInfo(() => {
    if (++observations === 2)
      f.setLocal({ key: key(6).bytes, index: 1, history: [key(5).bytes, key(6).bytes] })
  })
  expect((await f.create().reconcile({ trigger: 'startup' })).state).toBe('ready')
  expect(f.rounds()).toBe(2)
})

test.each([
  { field: 'empty publish ID', change: { publishID: '' } },
  { field: 'parent ID', change: { parentNodeID: 'not-an-ID' } },
  { field: 'noncanonical child ID', change: { childNodeID: `${child.slice(0, -1)}B` } },
  { field: 'identical nodes', change: { childNodeID: parent } },
  { field: 'signer index', change: { signerIndex: -1 } },
  { field: 'key algorithm', change: { signerKey: Object.assign(key(5), { alg: 'RSA' }) } },
  {
    field: 'key length',
    change: { signerKey: { alg: 'Ed25519' as const, bytes: new Uint8Array(31) } },
  },
  {
    field: 'small-order key',
    change: { signerKey: { alg: 'Ed25519' as const, bytes: new Uint8Array(32) } },
  },
  { field: 'controller-less index', change: { signerKey: null, signerIndex: 1 } },
  {
    field: 'controller-less handover',
    change: { signerKey: null, handover: { index: 1, successorKey: key(6) } },
  },
  { field: 'handover index', change: { handover: { index: 2, successorKey: key(6) } } },
  {
    field: 'handover key',
    change: {
      handover: { index: 1, successorKey: { alg: 'Ed25519' as const, bytes: new Uint8Array(32) } },
    },
  },
])('rejects malformed record $field before any settlement', async ({ change }) => {
  const f = fixture()
  const value = { ...record, ...change }
  await f.storage.port.put(value)
  f.setStatuses([{ nodeID: parent, state: 'dead', adoptedChild: null, head: null }])
  await expect(f.create().reconcile({ trigger: 'startup' })).rejects.toThrow()
  expect(await f.storage.port.list()).toEqual([value])
  expect(f.trace).not.toContain('group')
})

test.each([
  {
    field: 'unknown state',
    status: Object.assign(
      { nodeID: parent, state: 'dead', adoptedChild: null, head: null },
      { state: 'forgotten' },
    ),
  },
  {
    field: 'adopted child on live parent',
    status: { nodeID: parent, state: 'live', adoptedChild: child, head: null },
  },
  {
    field: 'missing adopted child',
    status: { nodeID: parent, state: 'superseded', adoptedChild: null, head: null },
  },
  {
    field: 'invalid adopted node ID',
    status: { nodeID: parent, state: 'superseded', adoptedChild: 'bad', head: null },
  },
  {
    field: 'unrequested node',
    status: { nodeID: sibling, state: 'live', adoptedChild: null, head: null },
  },
])('retains duties on a malformed $field response', async ({ status }) => {
  const f = fixture()
  await f.storage.port.put(record)
  f.transform((info) =>
    Object.assign(
      {},
      info,
      info.nodes == null
        ? {}
        : { nodes: [status, { nodeID: child, state: 'live', adoptedChild: null, head: null }] },
    ),
  )
  await expect(f.create().reconcile({ trigger: 'startup' })).rejects.toThrow()
  expect(await f.storage.port.list()).toEqual([record])
})

test.each(['only local', 'only hub'] as const)(
  'blocks when a controller exists %s',
  async (which) => {
    const f = fixture()
    if (which === 'only local') f.setInfo({ controllerKey: null })
    else f.setLocal(null)
    await expect(f.create().reconcile({ trigger: 'startup' })).rejects.toThrow('controller')
  },
)

test('clears a lost branch without trusting that record’s controller path', async () => {
  const f = fixture()
  await f.storage.port.put({ ...record, signerKey: key(9) })
  f.setStatuses([{ nodeID: parent, state: 'superseded', adoptedChild: sibling, head: null }])
  const c = f.create()
  expect((await c.reconcile({ trigger: 'startup' })).pending).toBe(0)
  await c.drained()
  expect(f.notices).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ kind: 'forkDetected' }),
      expect.objectContaining({ kind: 'superseded' }),
    ]),
  )
  expect(f.trace).toContain('group')
})

test('preserves duties on unsafe next controller sequence', async () => {
  const f = fixture()
  await f.storage.port.put(record)
  f.setInfo({ controllerSeq: Number.MAX_SAFE_INTEGER })
  await expect(f.create().reconcile({ trigger: 'startup' })).rejects.toThrow(AdoptionProtocolError)
  expect(await f.storage.port.list()).toEqual([record])
})

test('uses the parent epoch for unknown-parent rollback detection after restart', async () => {
  const f = fixture()
  await f.storage.port.put(record)
  f.setStatuses([])
  f.setProved({ audience, chainID, nodeID: sibling, epoch: 2 })
  const c = f.create()
  await expect(c.reconcile({ trigger: 'reconnect' })).rejects.toThrow('rollback')
  await c.drained()
  expect(await f.storage.restart().list()).toEqual([record])
  expect(f.notices).toContainEqual(
    expect.objectContaining({ kind: 'rollbackSuspected', nodeID: parent, epoch: 2 }),
  )
})

test('does not use another publication’s journal to classify a missing child', async () => {
  const f = fixture()
  await f.storage.port.put(record)
  f.setStatuses([{ nodeID: parent, state: 'live', adoptedChild: null, head: null }])
  await f.journal.put({
    publishID: 'another-publication',
    epoch: 3,
    expectedHead: null,
    kind: 'ledger',
    commit: new Uint8Array([1]),
    journal: new Uint8Array([2]),
    tokens: [],
    bodies: [],
  })
  expect((await f.create().reconcile({ trigger: 'startup' })).pending).toBe(0)
})

test('requires the current local key to match its own history even when the hub lags', async () => {
  const f = fixture()
  f.setLocal({ key: key(6).bytes, index: 1, history: [key(5).bytes, key(7).bytes] })
  await expect(f.create().reconcile({ trigger: 'startup' })).rejects.toThrow('controller')
})

test('requires the recorded signer to match authenticated history before adopted clearance', async () => {
  const f = fixture()
  await f.storage.port.put({ ...record, signerKey: key(9) })
  f.setStatuses([{ nodeID: parent, state: 'superseded', adoptedChild: child, head: null }])
  await expect(f.create().reconcile({ trigger: 'startup' })).rejects.toThrow('controller')
  expect(await f.storage.port.list()).toHaveLength(1)
})

test('rejects a nonzero controller index on a controller-less chain', async () => {
  const f = fixture()
  f.setLocal(null)
  f.setInfo({ controllerKey: null, controllerIndex: 1 })
  await expect(f.create().reconcile({ trigger: 'startup' })).rejects.toThrow(AdoptionProtocolError)
})

test('rejects omitted node statuses as a protocol error without clearing', async () => {
  const f = fixture()
  await f.storage.port.put(record)
  f.transform((info) => {
    const { nodes, ...group } = info
    return nodes == null ? info : group
  })
  await expect(f.create().reconcile({ trigger: 'startup' })).rejects.toThrow(AdoptionProtocolError)
  expect(await f.storage.port.list()).toEqual([record])
})

test('rejects duplicate node statuses before treating an omitted node as unknown', async () => {
  const f = fixture()
  await f.storage.port.put(record)
  f.transform((info) =>
    info.nodes == null
      ? info
      : {
          ...info,
          nodes: [
            { nodeID: parent, state: 'live', adoptedChild: null, head: null },
            { nodeID: parent, state: 'live', adoptedChild: null, head: null },
          ],
        },
  )
  await expect(f.create().reconcile({ trigger: 'startup' })).rejects.toThrow(
    'Duplicate or unrequested',
  )
  expect(await f.storage.port.list()).toEqual([record])
})

test.each(['replay', 'catchUp'] as const)(
  'retains duties when %s fails before reconciliation',
  async (phase) => {
    const f = fixture()
    await f.storage.port.put(record)
    f.setStatuses([{ nodeID: parent, state: 'dead', adoptedChild: null, head: null }])
    if (phase === 'replay')
      f.onReplay(async () => {
        throw new Error('replay failed')
      })
    else
      f.onCatchUp(async () => {
        throw new Error('catch-up failed')
      })
    await expect(f.create().reconcile({ trigger: 'startup' })).rejects.toThrow('failed')
    expect(await f.storage.port.list()).toEqual([record])
  },
)

test('rejects malformed local history as a protocol failure', async () => {
  const f = fixture()
  f.setLocal(
    Object.assign(
      { key: key(5).bytes, index: 0, history: [key(5).bytes] },
      { history: 'not-history' },
    ),
  )
  await expect(f.create().reconcile({ trigger: 'startup' })).rejects.toThrow(AdoptionProtocolError)
})

test('rejects an unsafe local controller index before consulting its history', async () => {
  const f = fixture()
  f.setLocal({ key: key(5).bytes, index: -1, history: [key(5).bytes] })
  await expect(f.create().reconcile({ trigger: 'startup' })).rejects.toThrow(AdoptionProtocolError)
})

test.each(['epoch', 'node'] as const)(
  'retains duties on malformed persisted proof %s',
  async (field) => {
    const f = fixture()
    await f.storage.port.put(record)
    f.setStatuses([{ nodeID: parent, state: 'live', adoptedChild: null, head: null }])
    f.setProved({
      audience,
      chainID,
      nodeID: field === 'node' ? 'bad-node' : sibling,
      epoch: field === 'epoch' ? -1 : 3,
    })
    await expect(f.create().reconcile({ trigger: 'startup' })).rejects.toThrow(
      AdoptionProtocolError,
    )
    expect(await f.storage.port.list()).toEqual([record])
  },
)

test.each(['chain', 'audience', 'handover'] as const)(
  'retains duties when persisted %s structure is malformed',
  async (field) => {
    const f = fixture()
    await f.storage.port.put(
      field === 'handover' ? Object.assign({}, record, { handover: undefined }) : record,
    )
    f.setStatuses([{ nodeID: parent, state: 'live', adoptedChild: null, head: null }])
    f.setProved(
      Object.assign(
        { audience, chainID, nodeID: sibling, epoch: 3 },
        field === 'chain'
          ? { chainID: undefined }
          : field === 'audience'
            ? { audience: undefined }
            : {},
      ),
    )
    await expect(f.create().reconcile({ trigger: 'startup' })).rejects.toThrow(
      AdoptionProtocolError,
    )
    expect(await f.storage.port.list()).toHaveLength(1)
  },
)

test('retains a child that becomes visible during its separate proof lookup', async () => {
  const f = fixture()
  await f.storage.port.put(record)
  f.setStatuses([{ nodeID: parent, state: 'live', adoptedChild: null, head: null }])
  f.setProved({ audience, chainID, nodeID: child, epoch: 3 })
  f.transform((info) =>
    info.nodes?.length === 1
      ? { ...info, nodes: [{ nodeID: child, state: 'live', adoptedChild: null, head: null }] }
      : info,
  )
  expect(await f.create().reconcile({ trigger: 'startup' })).toEqual({
    state: 'ready',
    pending: 1,
  })
  expect(await f.storage.port.list()).toEqual([record])
})

test('does not accept successor evidence above the authenticated local index', async () => {
  const f = fixture()
  await f.storage.port.put({ ...record, handover: { index: 1, successorKey: key(6) } })
  f.setLocal({ key: key(5).bytes, index: 0, history: [key(5).bytes, key(6).bytes] })
  f.setStatuses([{ nodeID: parent, state: 'superseded', adoptedChild: child, head: null }])
  await expect(f.create().reconcile({ trigger: 'startup' })).rejects.toThrow('controller')
  expect(await f.storage.port.list()).toHaveLength(1)
})

test('keeps publication ready while retaining unresolved node observations', async () => {
  const f = fixture()
  await f.storage.port.put(record)
  expect(await f.create().reconcile({ trigger: 'startup' })).toEqual({ state: 'ready', pending: 1 })
  f.setStatuses([])
  expect(await f.create().reconcile({ trigger: 'reconnect' })).toEqual({
    state: 'ready',
    pending: 1,
  })
})

test('requires recorded signer evidence before reporting live work as owed', async () => {
  const f = fixture()
  await f.storage.port.put({ ...record, signerKey: key(9) })
  const c = f.create()
  await expect(c.reconcile({ trigger: 'startup' })).rejects.toThrow('controller')
  expect(c.state()).toBe('blocked')
  expect(await f.storage.port.list()).toHaveLength(1)
})

test('rejects an iterable object masquerading as authenticated history', async () => {
  const f = fixture()
  f.setLocal(
    Object.assign(
      { key: key(5).bytes, index: 0, history: [key(5).bytes] },
      {
        history: {
          0: key(5).bytes,
          length: 1,
          *[Symbol.iterator]() {
            yield key(5).bytes
          },
        },
      },
    ),
  )
  await expect(f.create().reconcile({ trigger: 'startup' })).rejects.toThrow(AdoptionProtocolError)
})

test('retains duties when the persisted proof reader omits its result', async () => {
  const f = fixture()
  await f.storage.port.put(record)
  f.setStatuses([{ nodeID: parent, state: 'live', adoptedChild: null, head: null }])
  f.setProved(JSON.parse('{}').position)
  await expect(f.create().reconcile({ trigger: 'startup' })).rejects.toThrow(AdoptionProtocolError)
  expect(await f.storage.port.list()).toEqual([record])
})

test('retains duties on malformed handover-list observations', async () => {
  const f = fixture()
  await f.storage.port.put(record)
  f.setStatuses([{ nodeID: parent, state: 'superseded', adoptedChild: child, head: null }])
  f.setInfo({ handovers: JSON.parse('{}').handovers })
  await expect(f.create().reconcile({ trigger: 'startup' })).rejects.toThrow(AdoptionProtocolError)
  expect(await f.storage.port.list()).toEqual([record])
})

test('rejects unknown genesis key algorithms before using their bytes', () => {
  const f = fixture()
  expect(() => f.create(Object.assign(key(1), { alg: 'RSA' }))).toThrow(AdoptionProtocolError)
  expect(f.trace).toEqual([])
})

test('snapshots the genesis key before the host can mutate its bytes', async () => {
  const f = fixture()
  const genesisKey = key(1)
  const c = f.create(genesisKey)
  genesisKey.bytes.fill(0)
  expect((await c.reconcile({ trigger: 'startup' })).state).toBe('ready')
})

test('retains duties when the capability is replaced with the same audience during info', async () => {
  const f = fixture()
  await f.storage.port.put(record)
  f.setStatuses([{ nodeID: parent, state: 'dead', adoptedChild: null, head: null }])
  f.onInfo(f.replaceCapability)
  await expect(f.create().reconcile({ trigger: 'startup' })).rejects.toThrow('capability changed')
  expect(await f.storage.port.list()).toEqual([record])
})

test('validates duplicate publish IDs again after authenticated catch-up', async () => {
  const f = fixture()
  await f.storage.port.put(record)
  f.setInfo({ controllerKey: key(6).bytes, controllerIndex: 1 })
  const list = f.storage.port.list
  f.onCatchUp(async () => {
    if (f.rounds() === 1)
      f.storage.port.list = async () => {
        const rows = await list()
        return [...rows, ...rows]
      }
  })
  await expect(f.create().reconcile({ trigger: 'startup' })).rejects.toThrow(
    'Duplicate adoption publish ID',
  )
  expect(await list()).toEqual([record])
})

test.each([1, 4])(
  'unknown unrelated obligations retry with a known proof at epoch %s',
  async (epoch) => {
    vi.useFakeTimers()
    const f = fixture()
    await f.storage.port.put(record)
    f.setStatuses([{ nodeID: sibling, state: 'live', adoptedChild: null, head: null }])
    f.setProved({ audience, chainID, nodeID: sibling, epoch })
    const coordinator = f.create()
    expect(await coordinator.reconcile({ trigger: 'startup' })).toEqual({
      state: 'ready',
      pending: 1,
    })
    await coordinator.drained()
    expect(await f.storage.port.list()).toEqual([record])
    expect(f.notices.some((notice) => notice.kind === 'rollbackSuspected')).toBe(false)
    const before = f.trace.length
    await vi.advanceTimersByTimeAsync(60000)
    await coordinator.drained()
    expect(f.trace.length).toBeGreaterThan(before)
    expect(await f.storage.port.list()).toEqual([record])
    expect(f.notices.some((notice) => notice.kind === 'rollbackSuspected')).toBe(false)
    coordinator.dispose()
    await coordinator.drained()
  },
)
