import { RequestError, RequestTimeoutError } from '@enkaku/client'
import { EnkakuErrors } from '@enkaku/protocol'
import { normalizeDID, TokenErrors } from '@kokuin/token'
import * as hubChain from '@kumiai/hub-chain'
import {
  decodeHubStatement,
  decodeSignedHubStatement,
  deriveChainID,
  deriveNodeID,
  deriveRendezvousKeyPair,
  encodeSignedHubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
  verifyHubStatement,
} from '@kumiai/hub-chain'
import { HubStoreChangedError } from '@kumiai/hub-client'
import {
  AuthorizationDeniedError,
  type ChainNodeStatus,
  NodeUnknownError,
  RateLimitedError,
} from '@kumiai/hub-protocol'
import type {
  HubChainCapability,
  HubChainInfoParams,
  HubChainProveParams,
  LogHub,
} from '@kumiai/hub-tunnel'
import { FakeHub } from '@kumiai/rpc-testing'
import { defer } from '@sozai/async'
import { fromB64, fromB64U, toB64U } from '@sozai/codec'
import { expect, test, vi } from 'vitest'

import { RollbackSuspectedError } from '../src/adoption-errors.js'
import type { AnchorSlot } from '../src/anchor.js'
import { createAnchorSlotQueue } from '../src/anchor-slot.js'
import { readHubIdentity } from '../src/hub-activation.js'
import { createHubMux, type SubscribeFailure } from '../src/hub-mux.js'
import { createHubProofManager, hubPublicationProof } from '../src/hub-proof.js'
import { InstalledProofUnavailableError } from '../src/proof-readiness.js'
import { createFakeCrypto, fakeEpochSecret } from './fixtures/fake-crypto.js'
import { createMemoryGroupMLS } from './fixtures/memory-group-mls.js'

async function fixture() {
  const genesis = hubKeyPairFromSeed(new Uint8Array(32).fill(9))
  const anchor = { genesisKey: genesis.publicKey, initialControllerKey: null }
  const recoverySecret = new Uint8Array(32).fill(11)
  const crypto = createFakeCrypto({ hubAnchor: anchor, epoch: 8 })
  const mls = createMemoryGroupMLS({ hubAnchor: anchor, epoch: 8, recoverySecret })
  const identity = await readHubIdentity({ mls })
  if (identity == null) throw new Error('Missing identity')
  const key = await crypto.hubEpochKey()
  const nodeID = toB64U(
    deriveNodeID({ chainID: deriveChainID(genesis.publicKey), publicKey: key.publicKey }),
  )
  const saved = { audience: 'did:key:hub', chainID: identity.chainID, nodeID, epoch: 8 }
  let durable: AnchorSlot = { anchor: { secret: new Uint8Array([1]), epoch: 3 }, proved: null }
  const store = {
    load: vi.fn(async () => structuredClone(durable)),
    save: vi.fn(async (slot: AnchorSlot) => {
      durable = structuredClone(slot)
    }),
  }
  const slots = createAnchorSlotQueue({ store })
  const possession = new Set<string>()
  let time = 100_000
  const replacementSecret = new Uint8Array(32).fill(12)
  const nodes = new Map<
    string,
    { key: Uint8Array; epoch: number; parent: string | null; status: ChainNodeStatus }
  >()
  for (const secret of [undefined, replacementSecret]) {
    let parent: string | null = null
    for (let epoch = 0; epoch <= 9; epoch++) {
      const registered = createFakeCrypto({
        hubAnchor: anchor,
        epoch,
        secret: epoch === 0 ? undefined : secret,
      })
      const registeredKey = await registered.hubEpochKey()
      const id = toB64U(
        deriveNodeID({ chainID: fromB64U(identity.chainID), publicKey: registeredKey.publicKey }),
      )
      if (parent !== null && nodes.get(parent)?.epoch !== epoch - 1)
        throw new Error('Invalid branch')
      nodes.set(id, {
        key: registeredKey.publicKey,
        epoch,
        parent,
        status: { nodeID: id, state: 'live', adoptedChild: null, head: null },
      })
      parent = id
    }
  }
  const root = createFakeCrypto({ hubAnchor: anchor, epoch: 0 })
  const rootKey = await root.hubEpochKey()
  const chain: HubChainCapability = {
    audience: saved.audience,
    register: vi.fn(async () => ({ chainID: identity.chainID })),
    bind: vi.fn(async () => {
      throw new Error('unexpected bind')
    }),
    control: vi.fn(async () => {
      throw new Error('unexpected control')
    }),
    prove: vi.fn(async ({ proof }: HubChainProveParams) => {
      const signed = decodeSignedHubStatement(proof)
      const statement = decodeHubStatement(signed.statement)
      if (statement.kind !== 'proof') throw new Error('Unexpected proof kind')
      if (
        normalizeDID(statement.audience) !== saved.audience ||
        normalizeDID(statement.requesterDID) !== 'did:peer:4zAlice' ||
        Math.abs(statement.issuedAt - Math.floor(time / 1000)) > 300
      )
        throw new Error('Invalid proof audience, requester or time')
      if (toB64U(statement.chainID) !== identity.chainID) throw new NodeUnknownError()
      const node = toB64U(statement.node)
      const registered = nodes.get(node)
      if (registered === undefined) throw new NodeUnknownError()
      verifyHubStatement({ signed, publicKey: registered.key, kind: 'proof' })
      possession.add(node)
      return {
        node,
        live: registered.status.state === 'live',
        adoptedChild:
          registered.parent === null
            ? null
            : (nodes.get(registered.parent)?.status.adoptedChild ?? null),
      }
    }),
    info: vi.fn(async ({ chainID, nodes: requested }: HubChainInfoParams) => {
      if (chainID !== identity.chainID) throw new NodeUnknownError()
      return {
        genesis: encodeSignedHubStatement(
          signHubStatement({
            secretKey: genesis.secretKey,
            statement: {
              kind: 'genesis',
              chainID: fromB64U(identity.chainID),
              rootEpoch: 0,
              rootKey: rootKey.publicKey,
              rendezvousKey: deriveRendezvousKeyPair(recoverySecret).publicKey,
              initialControllerKey: null,
              commitTag: identity.commitTag,
              rendezvousTag: identity.rendezvousTag,
            },
          }),
        ),
        controllerKey: null,
        controllerIndex: 0,
        controllerSeq: 0,
        handovers: [],
        nodes: (requested ?? []).map((id) =>
          structuredClone(
            nodes.get(id)?.status ?? { nodeID: id, state: null, adoptedChild: null, head: null },
          ),
        ),
      }
    }),
  }
  const ready = vi.fn(async () => {})
  const hub: LogHub = {
    chain,
    connectionGate: { expectedStoreID: 'store', ready, async drained() {} },
    subscribe() {},
    receive() {
      throw new Error('unexpected receive')
    },
    async publish() {
      throw new Error('unexpected publish')
    },
    async fetchTopic() {
      throw new Error('unexpected fetch')
    },
  }
  const secrets: Array<Uint8Array> = []
  const params = {
    identity,
    crypto,
    hub,
    slots,
    localDID: 'did:peer:4zAlice:longform',
    signal: new AbortController().signal,
    now: () => time,
    exportRecoverySecret: async () => {
      const secret = recoverySecret.slice()
      secrets.push(secret)
      return secret
    },
  }
  return {
    params,
    manager: createHubProofManager(params),
    chain,
    slots,
    store,
    saved,
    crypto,
    ready,
    secrets,
    recoverySecret,
    possession,
    nodes,
    installReplacement(epoch: number) {
      const replacement = createFakeCrypto({ hubAnchor: anchor, epoch, secret: replacementSecret })
      vi.spyOn(crypto, 'epoch').mockImplementation(() => replacement.epoch())
      vi.spyOn(crypto, 'hubEpochKey').mockImplementation(() => replacement.hubEpochKey())
      vi.spyOn(crypto, 'signHubProof').mockImplementation((params) =>
        replacement.signHubProof(params),
      )
    },
    advance(seconds = 1) {
      time += 1000 * seconds
    },
  }
}

test('saved proof is checked before replacement even without duties', async () => {
  for (const older of [false, true]) {
    const f = await fixture()
    await f.slots.mutate({ kind: 'proved', proved: f.saved })
    if (older) f.crypto.setEpoch(3)
    vi.mocked(f.chain.info).mockRejectedValue(new NodeUnknownError())
    await expect(f.manager.checkSaved()).rejects.toBeInstanceOf(RollbackSuspectedError)
    await expect(f.manager.proveInstalled()).rejects.toBeInstanceOf(RollbackSuspectedError)
    expect(f.chain.prove).toHaveBeenCalledTimes(0)
    expect((await f.slots.load())?.proved).toEqual(f.saved)
  }
  const f = await fixture()
  await f.slots.mutate({ kind: 'proved', proved: f.saved })
  vi.mocked(f.chain.info).mockRejectedValue(new Error('lookup failed'))
  await expect(f.manager.proveInstalled()).rejects.toThrow('lookup failed')
  expect(f.chain.prove).toHaveBeenCalledTimes(0)
  expect((await f.slots.load())?.proved).toEqual(f.saved)
  for (const foreign of [
    { ...f.saved, audience: 'did:key:other' },
    { ...f.saved, chainID: toB64U(new Uint8Array(32)) },
  ]) {
    await f.slots.mutate({ kind: 'proved', proved: foreign })
    await f.manager.checkSaved()
    expect((await f.slots.load())?.proved).toEqual(foreign)
  }
})

test('only a successful installed proof replaces saved evidence', async () => {
  const f = await fixture()
  await f.manager.proveInstalled()
  for (const reply of [
    { node: null, live: true, adoptedChild: null },
    { node: toB64U(new Uint8Array(32)), live: true, adoptedChild: null },
    { node: f.saved.nodeID, live: true, adoptedChild: 'invalid' },
    { node: f.saved.nodeID, live: false, adoptedChild: 'invalid' },
  ]) {
    vi.mocked(f.chain.prove).mockResolvedValueOnce(reply)
    await expect(f.manager.proveInstalled()).rejects.toThrow()
    await expect(f.manager.epochProof()).rejects.toThrow()
    expect((await f.slots.load())?.proved).toEqual(f.saved)
  }
  const sign = f.crypto.signHubProof.bind(f.crypto)
  vi.spyOn(f.crypto, 'signHubProof').mockImplementationOnce(async (params) => ({
    ...(await sign(params)),
    epoch: 99,
  }))
  await expect(f.manager.proveInstalled()).rejects.toThrow()
  vi.mocked(f.crypto.signHubProof).mockImplementationOnce(async (params) => ({
    ...(await sign(params)),
    node: new Uint8Array(32),
  }))
  await expect(f.manager.proveInstalled()).rejects.toThrow()
  const other = createFakeCrypto({ hubAnchor: f.params.identity.anchor, epoch: 9 })
  vi.mocked(f.crypto.signHubProof).mockImplementationOnce((params) => other.signHubProof(params))
  await expect(f.manager.proveInstalled()).rejects.toThrow()
  vi.mocked(f.chain.prove).mockImplementationOnce(async () => {
    f.crypto.setEpoch(9)
    return { node: f.saved.nodeID, live: true, adoptedChild: null }
  })
  await expect(f.manager.proveInstalled()).rejects.toThrow()
  expect((await f.slots.load())?.proved).toEqual(f.saved)
})

for (const epoch of [3, 8]) {
  test(`registered recovery at epoch ${epoch} replaces evidence and retains old possession`, async () => {
    const f = await fixture()
    await f.manager.proveInstalled()
    f.manager.disarm()
    f.installReplacement(epoch)
    const replacement = await f.manager.position()
    expect(replacement.nodeID).not.toBe(f.saved.nodeID)
    expect(replacement.epoch).toBe(epoch)
    expect(f.nodes.get(replacement.nodeID)?.epoch).toBe(epoch)
    expect(await f.manager.proveInstalled()).toEqual(replacement)
    expect((await f.slots.load())?.proved).toEqual(replacement)
    expect(f.possession).toContain(f.saved.nodeID)
    expect(f.possession).toContain(replacement.nodeID)
    expect(vi.mocked(f.chain.info).mock.calls[0]?.[0].nodes).toEqual([f.saved.nodeID])
  })
}

test('subscription proofs are fresh local and explicitly armed', async () => {
  const f = await fixture()
  await expect(f.manager.epochProof()).rejects.toThrow()
  await f.manager.rendezvousProof()
  await f.manager.proveInstalled()
  vi.mocked(f.chain.prove).mockClear()
  f.ready.mockClear()
  const first = decodeHubStatement(
    decodeSignedHubStatement(fromB64(await f.manager.epochProof())).statement,
  )
  f.advance()
  const second = decodeHubStatement(
    decodeSignedHubStatement(fromB64(await f.manager.epochProof())).statement,
  )
  expect(first.kind).toBe('proof')
  if (first.kind !== 'proof' || second.kind !== 'proof') throw new Error('wrong proof kind')
  expect(second.issuedAt).toBe(first.issuedAt + 1)
  expect(second.requesterDID).toBe('did:peer:4zAlice')
  expect(f.chain.prove).toHaveBeenCalledTimes(0)
  expect(f.ready).toHaveBeenCalledTimes(0)
  f.manager.disarm()
  await expect(f.manager.epochProof()).rejects.toThrow()
  await f.manager.rendezvousProof()
  expect(await f.manager.position()).toEqual(f.saved)
  await f.manager.drained()
})

test('rendezvous proof verifies against the registered R public key', async () => {
  const f = await fixture()
  const info = await f.chain.info({ chainID: f.saved.chainID })
  const genesis = decodeHubStatement(decodeSignedHubStatement(info.genesis).statement)
  if (genesis.kind !== 'genesis') throw new Error('wrong genesis')
  const proof = verifyHubStatement({
    signed: decodeSignedHubStatement(fromB64(await f.manager.rendezvousProof())),
    publicKey: genesis.rendezvousKey,
    kind: 'rendezvousProof',
  })
  expect(proof.audience).toBe(f.saved.audience)
  expect(toB64U(proof.chainID)).toBe(f.saved.chainID)
  expect(proof.requesterDID).toBe('did:peer:4zAlice')
})

test('rendezvous secret bytes are zeroed after use including signing failure', async () => {
  const f = await fixture()
  const privateKeys: Array<Uint8Array> = []
  const sign = hubChain.signHubStatement
  const spy = vi.spyOn(hubChain, 'signHubStatement').mockImplementation((params) => {
    privateKeys.push(params.secretKey)
    return sign(params)
  })
  await f.manager.rendezvousProof()
  expect(f.secrets[0]).toEqual(new Uint8Array(32))
  f.params.now = () => -1000
  const manager = createHubProofManager(f.params)
  await expect(manager.rendezvousProof()).rejects.toThrow()
  expect(f.secrets).toHaveLength(2)
  expect(f.secrets[1]).toEqual(new Uint8Array(32))
  expect(privateKeys).toHaveLength(2)
  for (const key of privateKeys) expect(key).toEqual(new Uint8Array(key.length))
  spy.mockRestore()
})

test('failed persistence and connection checks leave epoch proofs disarmed', async () => {
  const f = await fixture()
  f.ready.mockRejectedValueOnce(new Error('connection rejected'))
  const sign = vi.spyOn(f.crypto, 'signHubProof')
  await expect(f.manager.proveInstalled()).rejects.toThrow('connection rejected')
  expect(sign).toHaveBeenCalledTimes(0)
  expect(f.chain.prove).toHaveBeenCalledTimes(0)
  f.store.save.mockRejectedValueOnce(new Error('save uncertain'))
  await expect(f.manager.proveInstalled()).rejects.toThrow('save uncertain')
  await expect(f.manager.epochProof()).rejects.toThrow()
  expect((await f.slots.load())?.proved).toEqual(f.saved)
  await f.manager.proveInstalled()
  await f.manager.epochProof()
})

test('late signatures cannot rearm or retarget the installed position', async () => {
  const f = await fixture()
  await f.manager.proveInstalled()
  const { promise: entered, resolve: started } = defer<void>()
  const { promise: wait, resolve: release } = defer<void>()
  const sign = f.crypto.signHubProof.bind(f.crypto)
  vi.spyOn(f.crypto, 'signHubProof').mockImplementationOnce(async (params) => {
    const signed = await sign(params)
    started()
    await wait
    return signed
  })
  const delayed = f.manager.epochProof()
  const rejection = expect(delayed).rejects.toThrow()
  await entered
  f.manager.disarm()
  f.crypto.setEpoch(9)
  release()
  await rejection
  expect((await f.manager.position()).epoch).toBe(9)
  expect((await f.slots.load())?.proved).toEqual(f.saved)
  await expect(f.manager.epochProof()).rejects.toThrow()
  await f.manager.drained()
})

test('a missing exact saved node blocks without scheduling retries', async () => {
  vi.useFakeTimers()
  try {
    const f = await fixture()
    await f.slots.mutate({ kind: 'proved', proved: f.saved })
    const info = await f.chain.info({ chainID: f.saved.chainID })
    vi.mocked(f.chain.info).mockResolvedValue({
      ...info,
      nodes: [{ nodeID: f.saved.nodeID, state: null, adoptedChild: null, head: null }],
    })
    await expect(f.manager.proveInstalled()).rejects.toBeInstanceOf(RollbackSuspectedError)
    expect(f.chain.prove).toHaveBeenCalledTimes(0)
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})

for (const state of ['live', 'superseded', 'dead'] as const) {
  test(`successful ${state} installed proofs preserve the parent adoption edge and arm epoch proofs`, async () => {
    const f = await fixture()
    const registered = f.nodes.get(f.saved.nodeID)
    const parent = registered?.parent == null ? undefined : f.nodes.get(registered.parent)
    const child = [...f.nodes.values()].find((node) => node.parent === f.saved.nodeID)
    const sibling = [...f.nodes.values()].find(
      (node) => node.epoch === f.saved.epoch && node.status.nodeID !== f.saved.nodeID,
    )
    if (
      registered === undefined ||
      parent === undefined ||
      child === undefined ||
      sibling === undefined
    )
      throw new Error('Missing registered node')
    sibling.parent = registered.parent
    parent.status.state = 'superseded'
    parent.status.adoptedChild = state === 'dead' ? sibling.status.nodeID : f.saved.nodeID
    registered.status.state = state
    registered.status.adoptedChild = state === 'superseded' ? child.status.nodeID : null
    expect(await f.manager.proveInstalled()).toEqual(f.saved)
    expect(vi.mocked(f.chain.prove).mock.settledResults[0]?.value).toEqual({
      node: f.saved.nodeID,
      live: state === 'live',
      adoptedChild: parent.status.adoptedChild,
    })
    expect((await f.slots.load())?.proved).toEqual(f.saved)
    expect(f.possession).toContain(f.saved.nodeID)
    const info = await f.chain.info({ chainID: f.saved.chainID, nodes: [f.saved.nodeID] })
    expect(info.nodes).toEqual([registered.status])
    const proof = verifyHubStatement({
      signed: decodeSignedHubStatement(fromB64(await f.manager.epochProof())),
      publicKey: registered.key,
      kind: 'proof',
    })
    expect(toB64U(proof.node)).toBe(f.saved.nodeID)
  })
}

test('a root proof returns null despite its own adopted child and arms epoch proofs', async () => {
  const f = await fixture()
  f.crypto.setEpoch(0)
  const position = await f.manager.position()
  const root = f.nodes.get(position.nodeID)
  const child = [...f.nodes.values()].find((node) => node.parent === position.nodeID)
  if (root === undefined || child === undefined) throw new Error('Missing registered node')
  root.status.state = 'superseded'
  root.status.adoptedChild = child.status.nodeID
  expect(await f.manager.proveInstalled()).toEqual(position)
  expect(vi.mocked(f.chain.prove).mock.settledResults[0]?.value).toEqual({
    node: position.nodeID,
    live: false,
    adoptedChild: null,
  })
  expect((await f.slots.load())?.proved).toEqual(position)
  const info = await f.chain.info({ chainID: position.chainID, nodes: [position.nodeID] })
  expect(info.nodes).toEqual([root.status])
  const proof = verifyHubStatement({
    signed: decodeSignedHubStatement(fromB64(await f.manager.epochProof())),
    publicKey: root.key,
    kind: 'proof',
  })
  expect(toB64U(proof.node)).toBe(position.nodeID)
})

test.each([
  ['dropped connection', () => new Error('hub-like connection replaced during request')],
  ['rate limit', () => new RateLimitedError()],
  ['timeout', () => new RequestTimeoutError('hub/v1/chain/info', 1000)],
  [
    'handler failure',
    () => new RequestError(EnkakuErrors.params('HANDLER_FAILED', { message: 'Store unavailable' })),
  ],
])(
  'a saved lookup left unanswered by a %s rejects and keeps the proof armed',
  async (_, reject) => {
    const f = await fixture()
    await f.manager.proveInstalled()
    const failure = reject()
    vi.mocked(f.chain.info).mockRejectedValueOnce(failure)
    await expect(f.manager.checkSaved()).rejects.toBe(failure)
    await f.manager.epochProof()
    vi.mocked(f.chain.info).mockRejectedValueOnce(new NodeUnknownError())
    await expect(f.manager.checkSaved()).rejects.toBeInstanceOf(RollbackSuspectedError)
    await expect(f.manager.epochProof()).rejects.toBeInstanceOf(InstalledProofUnavailableError)
  },
)

test.each([
  ['an unknown node', () => new NodeUnknownError()],
  ['a hub refusal', () => new AuthorizationDeniedError()],
  [
    'denied access',
    () => new RequestError(EnkakuErrors.params('ACCESS_DENIED', { message: 'Access denied' })),
  ],
  ['an invalid token', () => TokenErrors.create('INVALID_TOKEN')],
  [
    'a changed store',
    () => new HubStoreChangedError({ expectedStoreID: 'store', observedStoreID: 'other' }),
  ],
])('a saved lookup rejected for %s disarms the proof', async (_, reject) => {
  const f = await fixture()
  await f.manager.proveInstalled()
  vi.mocked(f.chain.info).mockRejectedValueOnce(reject())
  await expect(f.manager.checkSaved()).rejects.toThrow()
  await expect(f.manager.epochProof()).rejects.toBeInstanceOf(InstalledProofUnavailableError)
})

test.each([
  'null state',
  'invalid info',
  'a failure after the reply',
  'changed audience',
  'changed audience during a rejected lookup',
  'gate failure',
  'slot failure',
] as const)('a saved check ending in %s disarms the proof', async (ending) => {
  const f = await fixture()
  await f.manager.proveInstalled()
  const info = await f.chain.info({ chainID: f.saved.chainID, nodes: [f.saved.nodeID] })
  const { audience } = f.chain
  if (ending === 'null state')
    vi.mocked(f.chain.info).mockResolvedValueOnce({
      ...info,
      nodes: [{ nodeID: f.saved.nodeID, state: null, adoptedChild: null, head: null }],
    })
  if (ending === 'invalid info')
    vi.mocked(f.chain.info).mockResolvedValueOnce({ ...info, genesis: new Uint8Array([1]) })
  if (ending === 'a failure after the reply')
    vi.mocked(f.chain.info).mockResolvedValueOnce({
      ...info,
      get nodes(): typeof info.nodes {
        throw new Error('Unreadable nodes')
      },
    })
  if (ending === 'changed audience' || ending === 'changed audience during a rejected lookup')
    vi.mocked(f.chain.info).mockImplementationOnce(async () => {
      Object.assign(f.chain, { audience: 'did:key:other' })
      if (ending === 'changed audience') return info
      throw new Error('Lookup unavailable')
    })
  if (ending === 'gate failure') f.ready.mockRejectedValueOnce(new Error('Gate unavailable'))
  if (ending === 'slot failure')
    vi.spyOn(f.slots, 'load').mockRejectedValueOnce(new Error('Slot unavailable'))
  await expect(f.manager.checkSaved()).rejects.toThrow()
  Object.assign(f.chain, { audience })
  await expect(f.manager.epochProof()).rejects.toBeInstanceOf(InstalledProofUnavailableError)
})

test('disarm invalidates proof requests waiting behind a saved lookup', async () => {
  const f = await fixture()
  await f.slots.mutate({ kind: 'proved', proved: f.saved })
  const { promise: entered, resolve: started } = defer<void>()
  const { promise: wait, resolve: release } = defer<void>()
  const info = f.chain.info.bind(f.chain)
  vi.mocked(f.chain.info).mockImplementationOnce(async (params) => {
    started()
    await wait
    return info(params)
  })
  const checking = f.manager.checkSaved()
  const checked = expect(checking).rejects.toThrow('Proof context changed')
  await entered
  const proving = f.manager.proveInstalled()
  const rejected = expect(proving).rejects.toThrow('Proof context changed')
  f.manager.disarm()
  release()
  await checked
  await rejected
  expect(f.chain.prove).toHaveBeenCalledTimes(0)
  expect(f.store.save).toHaveBeenCalledTimes(1)
  await expect(f.manager.epochProof()).rejects.toThrow()
  expect(await f.manager.proveInstalled()).toEqual(f.saved)
  await f.manager.epochProof()
})

test('proof registry rejects unknown nodes and chains and invalid authentication without possession', async () => {
  const f = await fixture()
  f.advance(900)
  const valid = await f.crypto.signHubProof({
    audience: f.saved.audience,
    requesterDID: 'did:peer:4zAlice',
    chainID: fromB64U(f.saved.chainID),
    issuedAt: 1000,
  })
  const statement = decodeHubStatement(valid.signed.statement)
  if (statement.kind !== 'proof') throw new Error('wrong proof kind')
  const wrongKey = hubKeyPairFromSeed(new Uint8Array(32).fill(25))
  const signingKey = hubKeyPairFromSeed(
    fakeEpochSecret({ epoch: 8, label: 'kumiai/hub-epoch-key/v1' }),
  )
  for (const change of [
    { audience: 'did:key:other' },
    { requesterDID: 'did:key:other' },
    { issuedAt: 1301 },
    { issuedAt: 699 },
    { chainID: new Uint8Array(32) },
    { node: new Uint8Array(32) },
  ]) {
    const signed = signHubStatement({
      statement: { ...statement, ...change },
      secretKey: signingKey.secretKey,
    })
    await expect(f.chain.prove({ proof: encodeSignedHubStatement(signed) })).rejects.toThrow()
    expect(f.possession.size).toBe(0)
  }
  const forged = signHubStatement({ statement, secretKey: wrongKey.secretKey })
  await expect(f.chain.prove({ proof: encodeSignedHubStatement(forged) })).rejects.toThrow()
  expect(f.possession.size).toBe(0)
  await expect(f.chain.prove({ proof: encodeSignedHubStatement(valid.signed) })).resolves.toEqual({
    node: f.saved.nodeID,
    live: true,
    adoptedChild: null,
  })
  expect(f.possession).toEqual(new Set([f.saved.nodeID]))
})

test('queued explicit proof requests share a valid lifecycle', async () => {
  const f = await fixture()
  expect(await Promise.all([f.manager.proveInstalled(), f.manager.proveInstalled()])).toEqual([
    f.saved,
    f.saved,
  ])
  expect(f.chain.prove).toHaveBeenCalledTimes(2)
  await f.manager.epochProof()
})

for (const ending of ['armed', 'replaced', 'disposed'] as const) {
  test(`targeted rearm waits for installed proof readiness until ${ending}`, async () => {
    const f = await fixture()
    await f.manager.proveInstalled()
    const hub = new FakeHub()
    let refused = true
    const baseSubscribe = hub.subscribe.bind(hub)
    const subscribe = vi.fn(async (params: Parameters<LogHub['subscribe']>[0]) => {
      await params.proof?.()
      if (refused) throw new AuthorizationDeniedError()
      const { proof: _, ...plain } = params
      await baseSubscribe(plain)
    })
    hub.subscribe = subscribe
    const failures: Array<SubscribeFailure> = []
    const mux = createHubMux({ hub, localDID: 'alice', onSubscribeFailed: (f) => failures.push(f) })
    mux.start()
    try {
      mux.retainTopic('commit', { proof: f.manager.epochProof })
      await expect.poll(() => failures.length).toBe(1)
      refused = false
      f.manager.disarm()
      mux.rearmTopic('commit')
      await expect.poll(() => subscribe.mock.calls.length).toBe(2)
      if (ending === 'disposed') await mux.dispose()
      else {
        if (ending === 'replaced') {
          f.manager.disarm()
          f.installReplacement(9)
        }
        await f.manager.proveInstalled()
        await expect.poll(() => subscribe.mock.calls.length).toBeGreaterThanOrEqual(3)
        await expect(mux.fetchTopic({ topicID: 'commit' })).resolves.toBeDefined()
      }
      expect(failures).toHaveLength(1)
    } finally {
      await mux.dispose()
    }
  })
}

test('a first subscription waits for the installed proof and lets a fetch go', async () => {
  const f = await fixture()
  await f.manager.proveInstalled()
  f.manager.disarm()
  const hub = new FakeHub()
  const baseSubscribe = hub.subscribe.bind(hub)
  const subscribe = vi.spyOn(hub, 'subscribe').mockImplementation(async (params) => {
    await params.proof?.()
    const { proof: _, ...plain } = params
    await baseSubscribe(plain)
  })
  const failures: Array<SubscribeFailure> = []
  const mux = createHubMux({
    hub,
    localDID: 'alice',
    subscribeRetryDelaysMs: [],
    onSubscribeFailed: (failure) => failures.push(failure),
  })
  mux.start()
  try {
    mux.retainTopic('commit', { proof: f.manager.epochProof })
    await expect(mux.fetchTopic({ topicID: 'commit' })).rejects.toBeInstanceOf(
      InstalledProofUnavailableError,
    )
    expect(subscribe).toHaveBeenCalledTimes(1)
    await f.manager.proveInstalled()
    await mux.waitForSubscription('commit')
    await expect(mux.fetchTopic({ topicID: 'commit' })).resolves.toBeDefined()
    expect(subscribe).toHaveBeenCalledTimes(2)
    expect(failures).toEqual([])
  } finally {
    await mux.dispose()
  }
})

test('a fetch rejects while its subscription waits for the installed proof', async () => {
  const f = await fixture()
  await f.manager.proveInstalled()
  const hub = new FakeHub()
  let refused = true
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const baseSubscribe = hub.subscribe.bind(hub)
  vi.spyOn(hub, 'subscribe').mockImplementation(async (params) => {
    if (!refused) {
      entered.resolve()
      await release.promise
    }
    await params.proof?.()
    if (refused) throw new AuthorizationDeniedError()
    const { proof: _, ...plain } = params
    await baseSubscribe(plain)
  })
  const fetchTopic = vi.spyOn(hub, 'fetchTopic')
  const failures: Array<SubscribeFailure> = []
  const mux = createHubMux({ hub, localDID: 'alice', onSubscribeFailed: (f) => failures.push(f) })
  mux.start()
  try {
    mux.retainTopic('commit', { proof: f.manager.epochProof })
    await expect.poll(() => failures.length).toBe(1)
    refused = false
    f.manager.disarm()
    mux.rearmTopic('commit')
    await entered.promise
    const early = expect(mux.fetchTopic({ topicID: 'commit' })).rejects.toBeInstanceOf(
      InstalledProofUnavailableError,
    )
    release.resolve()
    await early
    await expect(mux.fetchTopic({ topicID: 'commit' })).rejects.toBeInstanceOf(
      InstalledProofUnavailableError,
    )
    const waiting = mux.fetchTopic({ topicID: 'commit', waitsForProof: true })
    expect(fetchTopic).not.toHaveBeenCalled()
    await f.manager.proveInstalled()
    await expect(mux.fetchTopic({ topicID: 'commit' })).resolves.toBeDefined()
    await expect(waiting).resolves.toBeDefined()
    expect(failures).toHaveLength(1)
  } finally {
    release.resolve()
    await mux.dispose()
  }
})

for (const ending of ['armed', 'replaced', 'disposed'] as const) {
  test(`targeted rearm retries a proof invalidated in flight until ${ending}`, async () => {
    const f = await fixture()
    await f.manager.proveInstalled()
    const hub = new FakeHub()
    let refused = true
    const accepted: Array<string> = []
    const baseSubscribe = hub.subscribe.bind(hub)
    const subscribe = vi.spyOn(hub, 'subscribe').mockImplementation(async (params) => {
      const proof = await params.proof?.()
      if (refused) throw new AuthorizationDeniedError()
      if (proof != null) accepted.push(proof)
      const { proof: _, ...plain } = params
      await baseSubscribe(plain)
    })
    const failures: Array<SubscribeFailure> = []
    const mux = createHubMux({ hub, localDID: 'alice', onSubscribeFailed: (f) => failures.push(f) })
    mux.start()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    try {
      mux.retainTopic('commit', { proof: f.manager.epochProof })
      await expect.poll(() => failures.length).toBe(1)
      refused = false
      const readKey = f.crypto.hubEpochKey.bind(f.crypto)
      vi.spyOn(f.crypto, 'hubEpochKey').mockImplementationOnce(async () => {
        const key = await readKey()
        entered.resolve()
        await release.promise
        return key
      })
      mux.rearmTopic('commit')
      await entered.promise
      f.manager.disarm()
      if (ending === 'disposed') await mux.dispose()
      if (ending === 'replaced') f.installReplacement(9)
      release.resolve()
      if (ending !== 'disposed') {
        const position = await f.manager.proveInstalled()
        await expect(mux.fetchTopic({ topicID: 'commit' })).resolves.toBeDefined()
        expect(accepted).toHaveLength(1)
        const encoded = accepted[0]
        if (encoded == null) throw new Error('Missing accepted proof')
        const statement = decodeHubStatement(decodeSignedHubStatement(fromB64(encoded)).statement)
        expect(statement.kind).toBe('proof')
        if (statement.kind !== 'proof') throw new Error('Expected epoch proof')
        expect(toB64U(statement.node)).toBe(position.nodeID)
      }
      expect(failures).toHaveLength(1)
      if (ending === 'disposed') expect(accepted).toEqual([])
      expect(subscribe).toHaveBeenCalledTimes(ending === 'disposed' ? 2 : 3)
    } finally {
      release.resolve()
      await mux.dispose()
    }
  })
}

test('only explicit delegated transitions on the final commit topic select rendezvous authority', async () => {
  const f = await fixture()
  const transition = {
    rotation: new Uint8Array([1]),
    delegation: new Uint8Array([2]),
    handover: null,
  }
  const select = (topicID: string, delegated = false) =>
    hubPublicationProof({
      identity: f.params.identity,
      proofs: f.manager,
      request: {
        senderDID: 'alice',
        topicID,
        payload: new Uint8Array([3]),
        ...(delegated ? { transition } : {}),
      },
    })
  expect(select(f.params.identity.commitTopicID, true)).toBe(f.manager.rendezvousProof)
  expect(select(f.params.identity.commitTopicID, true)).toBe(f.manager.rendezvousProof)
  expect(select(f.params.identity.commitTopicID)).toBe(f.manager.epochProof)
  expect(select(f.params.identity.commitTag, true)).toBe(f.manager.epochProof)
  expect(select('member-topic', true)).toBe(f.manager.epochProof)
  expect(select(f.params.identity.rendezvousTopicID)).toBe(f.manager.rendezvousProof)
})

test('installed reproof does not invalidate independently signed rendezvous authority', async () => {
  const f = await fixture()
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  vi.spyOn(f.params, 'exportRecoverySecret').mockImplementation(async () => {
    entered.resolve()
    await release.promise
    return f.recoverySecret.slice()
  })
  const pending = f.manager.rendezvousProof()
  await entered.promise
  await f.manager.proveInstalled()
  release.resolve()
  await expect(pending).resolves.toEqual(expect.any(String))
})

test.each([true, false])(
  'the checked info comes from one request (saved proof: %s)',
  async (saved) => {
    const f = await fixture()
    if (saved) await f.slots.mutate({ kind: 'proved', proved: f.saved })
    else await f.slots.mutate({ kind: 'proved', proved: { ...f.saved, audience: 'did:key:other' } })
    const info = await f.manager.checkedInfo()
    expect(f.chain.info).toHaveBeenCalledTimes(1)
    expect(f.chain.info).toHaveBeenCalledWith({
      chainID: f.saved.chainID,
      ...(saved ? { nodes: [f.saved.nodeID] } : {}),
    })
    expect(info.controllerIndex).toBe(0)
    expect(info.nodes?.map(({ nodeID }) => nodeID)).toEqual(saved ? [f.saved.nodeID] : [])
  },
)

test('the checked info asks about the saved node while another node is installed', async () => {
  const f = await fixture()
  await f.manager.proveInstalled()
  f.crypto.setEpoch(9)
  vi.mocked(f.chain.info).mockClear()
  await f.manager.checkedInfo()
  expect((await f.manager.position()).nodeID).not.toBe(f.saved.nodeID)
  expect(f.chain.info).toHaveBeenCalledWith({
    chainID: f.saved.chainID,
    nodes: [f.saved.nodeID],
  })
})

test('the checked info reports a missing saved node as a rollback and refuses the proof', async () => {
  for (const kind of ['unknown', 'null state'] as const) {
    const f = await fixture()
    const onRefused = vi.fn()
    const manager = createHubProofManager({ ...f.params, onRefused })
    await manager.proveInstalled()
    if (kind === 'unknown') vi.mocked(f.chain.info).mockRejectedValueOnce(new NodeUnknownError())
    else f.nodes.delete(f.saved.nodeID)
    await expect(manager.checkedInfo()).rejects.toBeInstanceOf(RollbackSuspectedError)
    expect(onRefused).toHaveBeenCalledTimes(1)
    expect(manager.revision()).toBeUndefined()
  }
})

test('the checked info keeps the proof only when the hub gave no answer', async () => {
  const f = await fixture()
  const onRefused = vi.fn()
  const manager = createHubProofManager({ ...f.params, onRefused })
  await manager.proveInstalled()
  const revision = manager.revision()
  const dropped = new Error('hub-like connection replaced during request')
  vi.mocked(f.chain.info).mockRejectedValueOnce(dropped)
  await expect(manager.checkedInfo()).rejects.toBe(dropped)
  expect(manager.revision()).toBe(revision)
  expect(onRefused).not.toHaveBeenCalled()
  const denied = new AuthorizationDeniedError()
  vi.mocked(f.chain.info).mockRejectedValueOnce(denied)
  await expect(manager.checkedInfo()).rejects.toBe(denied)
  expect(onRefused).toHaveBeenCalledExactlyOnceWith(denied)
  expect(manager.revision()).toBeUndefined()
})

test('without a saved proof the checked info is still validated', async () => {
  const f = await fixture()
  const info = await f.chain.info({ chainID: f.saved.chainID })
  vi.mocked(f.chain.info).mockResolvedValueOnce({ ...info, genesis: new Uint8Array([1]) })
  await expect(f.manager.checkedInfo()).rejects.toThrow('genesis')
  const missing = new NodeUnknownError()
  vi.mocked(f.chain.info).mockRejectedValueOnce(missing)
  await expect(f.manager.checkedInfo()).rejects.toBe(missing)
})

test('the proof revision exists only while a proof is armed and changes with each proof', async () => {
  const f = await fixture()
  expect(f.manager.revision()).toBeUndefined()
  await f.manager.proveInstalled()
  const first = f.manager.revision()
  expect(first).toBeDefined()
  const lookup = vi.mocked(f.chain.info).getMockImplementation()
  if (lookup == null) throw new Error('Missing lookup')
  const duringProof: Array<number | undefined> = []
  vi.mocked(f.chain.info).mockImplementationOnce((params) => {
    duringProof.push(f.manager.revision())
    return lookup(params)
  })
  await f.manager.proveInstalled()
  expect(duringProof).toEqual([undefined])
  const second = f.manager.revision()
  expect(second).toBeDefined()
  expect(second).not.toBe(first)
  f.manager.disarm()
  expect(f.manager.revision()).toBeUndefined()
})
