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
import { NodeUnknownError } from '@kumiai/hub-protocol'
import type { HubChainCapability, HubChainProveParams, LogHub } from '@kumiai/hub-tunnel'
import { fromB64U, toB64U } from '@sozai/codec'
import { expect, test, vi } from 'vitest'

import { RollbackSuspectedError } from '../src/adoption-errors.js'
import type { AnchorSlot } from '../src/anchor.js'
import { createAnchorSlotQueue } from '../src/anchor-slot.js'
import { readHubIdentity } from '../src/hub-activation.js'
import { createHubProofManager } from '../src/hub-proof.js'
import { createFakeCrypto } from './fixtures/fake-crypto.js'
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
      const statement = decodeHubStatement(decodeSignedHubStatement(proof).statement)
      if (statement.kind !== 'proof') throw new Error('Unexpected proof kind')
      const node = toB64U(statement.node)
      possession.add(node)
      return { node, live: true, adoptedChild: null }
    }),
    info: vi.fn(async () => ({
      genesis: encodeSignedHubStatement(
        signHubStatement({
          secretKey: genesis.secretKey,
          statement: {
            kind: 'genesis',
            chainID: fromB64U(identity.chainID),
            rootEpoch: 8,
            rootKey: key.publicKey,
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
      nodes: [{ nodeID, state: 'live' as const, adoptedChild: null, head: null }],
    })),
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
  let time = 100_000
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
    advance() {
      time += 1000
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
    { node: f.saved.nodeID, live: false, adoptedChild: null },
    { node: f.saved.nodeID, live: true, adoptedChild: f.saved.nodeID },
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
  f.crypto.setEpoch(3)
  const lower = await f.manager.position()
  expect(await f.manager.proveInstalled()).toEqual(lower)
  expect((await f.slots.load())?.proved).toEqual(lower)
  expect(f.possession).toContain(f.saved.nodeID)
  expect(f.possession).toContain(lower.nodeID)
  expect(vi.mocked(f.chain.info).mock.calls[0]?.[0].nodes).toEqual([f.saved.nodeID])
})

test('subscription proofs are fresh local and explicitly armed', async () => {
  const f = await fixture()
  await expect(f.manager.epochProof()).rejects.toThrow()
  await f.manager.rendezvousProof()
  await f.manager.proveInstalled()
  vi.mocked(f.chain.prove).mockClear()
  f.ready.mockClear()
  const first = decodeHubStatement(
    decodeSignedHubStatement(fromB64U(await f.manager.epochProof())).statement,
  )
  f.advance()
  const second = decodeHubStatement(
    decodeSignedHubStatement(fromB64U(await f.manager.epochProof())).statement,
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
    signed: decodeSignedHubStatement(fromB64U(await f.manager.rendezvousProof())),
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
  let release = () => {}
  let started = () => {}
  const entered = new Promise<void>((resolve) => {
    started = resolve
  })
  const wait = new Promise<void>((resolve) => {
    release = resolve
  })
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
