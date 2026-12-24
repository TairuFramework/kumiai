import {
  deriveBoundTopicID,
  deriveChainID,
  deriveNodeID,
  deriveRendezvousKeyPair,
  encodeSignedHubStatement,
  type HubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
} from '@kumiai/hub-chain'
import { HubClientErrors } from '@kumiai/hub-client'
import {
  ChainExistsError,
  NodeUnknownError,
  RateLimitedError,
  TopicInUseError,
} from '@kumiai/hub-protocol'
import type { HubChainCapability } from '@kumiai/hub-tunnel'
import { createMemoryPeerStores } from '@kumiai/rpc-testing'
import { defer } from '@sozai/async'
import { toB64U } from '@sozai/codec'
import { expect, test, vi } from 'vitest'

import { createRegistrationCoordinator, readHubIdentity } from '../src/hub-activation.js'
import type { RegistrationStore } from '../src/registration.js'
import { commitTopic, rendezvousTopic } from '../src/topic.js'
import { createFakeCrypto } from './fixtures/fake-crypto.js'
import { createMemoryGroupMLS } from './fixtures/memory-group-mls.js'

async function fixture(controllerless = false) {
  const genesis = hubKeyPairFromSeed(new Uint8Array(32).fill(9))
  const anchor = {
    genesisKey: genesis.publicKey,
    initialControllerKey: controllerless
      ? null
      : hubKeyPairFromSeed(new Uint8Array(32).fill(10)).publicKey,
  }
  const secret = new Uint8Array(32).fill(11)
  const mls = createMemoryGroupMLS({ hubAnchor: anchor, epoch: 1, recoverySecret: secret })
  mls.exportRecoverySecret = () => secret.slice()
  const crypto = createFakeCrypto({ hubAnchor: anchor, epoch: 1 })
  const root = await crypto.hubEpochKey()
  const statement: Extract<HubStatement, { kind: 'genesis' }> = {
    kind: 'genesis',
    chainID: deriveChainID(genesis.publicKey),
    rootEpoch: root.epoch,
    rootKey: root.publicKey,
    rendezvousKey: deriveRendezvousKeyPair(secret).publicKey,
    initialControllerKey: anchor.initialControllerKey,
    commitTag: commitTopic(secret),
    rendezvousTag: rendezvousTopic(secret),
  }
  const sign = (overrides: Partial<typeof statement> = {}) =>
    encodeSignedHubStatement(
      signHubStatement({
        secretKey: genesis.secretKey,
        statement: { ...statement, ...overrides },
      }),
    )
  const bytes = sign()
  const { registrationStore } = createMemoryPeerStores()
  await registrationStore.put(bytes)
  const store: RegistrationStore = {
    get: vi.fn(() => registrationStore.get()),
    put: vi.fn((value) => registrationStore.put(value)),
    clear: vi.fn(() => registrationStore.clear()),
  }
  const chain: HubChainCapability = {
    audience: 'did:key:hub',
    register: vi.fn(async () => ({ chainID: toB64U(statement.chainID) })),
    info: vi.fn(async () => ({
      genesis: bytes.slice(),
      controllerKey: anchor.initialControllerKey,
      controllerIndex: 0,
      controllerSeq: 0,
      handovers: [],
    })),
    bind: vi.fn(async () => {
      throw new Error('Unexpected binding')
    }),
    prove: vi.fn(async () => {
      throw new Error('Unexpected proof')
    }),
    control: vi.fn(async () => {
      throw new Error('Unexpected control')
    }),
  }
  const identity = await readHubIdentity({ mls })
  if (identity == null) throw new Error('Missing anchored identity')
  const abort = new AbortController()
  const params = { identity, mls, crypto, chain: () => chain, store, signal: abort.signal }
  return { params, chain, store, bytes, anchor, sign, root, statement, abort }
}

test('registration storage rejects conflicting writes and isolates retained bytes', async () => {
  const f = await fixture()
  const conflicting = f.bytes.slice()
  conflicting[0] = (conflicting[0] ?? 0) ^ 1
  await expect(f.store.put(conflicting)).rejects.toThrow('Conflicting registration')
  expect(await f.store.get()).toEqual(f.bytes)
  await f.store.put(f.bytes.slice())
  const read = await f.store.get()
  if (read == null) throw new Error('Missing stored genesis')
  read.fill(0)
  expect(await f.store.get()).toEqual(f.bytes)
  await f.store.clear()
  const expected = conflicting.slice()
  await f.store.put(conflicting)
  conflicting.fill(0)
  expect(await f.store.get()).toEqual(expected)
})

test('a registration whose request was cut off has an unknown outcome', async () => {
  const f = await fixture()
  const lost = HubClientErrors.create('HUB_REQUEST_INTERRUPTED')
  vi.mocked(f.chain.register).mockRejectedValueOnce(lost)
  await expect(createRegistrationCoordinator(f.params).verify()).rejects.toMatchObject({
    reason: 'HUB_ACTIVATION_OUTCOME_UNKNOWN',
    category: 'outcomeUnknown',
    cause: lost,
  })
  expect(await f.store.get()).toEqual(f.bytes)
})

test('registration replays the original genesis before any group use', async () => {
  const f = await fixture()
  const lost = new Error('Accepted but reply lost')
  vi.mocked(f.chain.register).mockRejectedValueOnce(lost)
  let welcomeBeforeGate = false
  const exposeWelcome = async () => {
    await createRegistrationCoordinator(f.params).verify()
    welcomeBeforeGate = true
  }
  await expect(exposeWelcome()).rejects.toMatchObject({ phase: 'registration', cause: lost })
  expect(welcomeBeforeGate).toBe(false)
  expect(f.store.clear).not.toHaveBeenCalled()
  vi.mocked(f.store.clear).mockImplementationOnce(async () => {
    throw new Error('Clear rejected')
  })
  await expect(createRegistrationCoordinator(f.params).verify()).rejects.toMatchObject({
    phase: 'registration',
  })
  await createRegistrationCoordinator(f.params).verify()
  expect(f.chain.register).toHaveBeenCalledTimes(3)
  for (const [request] of vi.mocked(f.chain.register).mock.calls) {
    expect(request).toEqual({ genesisKey: f.anchor.genesisKey, genesis: f.bytes })
  }
  await f.store.put(f.bytes)
  const clear = vi.mocked(f.store.clear).getMockImplementation()
  if (clear == null) throw new Error('Missing durable clear')
  vi.mocked(f.store.clear).mockImplementationOnce(async () => {
    await clear()
    throw new Error('Clear landed but rejected')
  })
  await expect(createRegistrationCoordinator(f.params).verify()).rejects.toMatchObject({
    phase: 'registration',
  })
  const calls = vi.mocked(f.chain.register).mock.calls.length
  await createRegistrationCoordinator(f.params).verify()
  expect(f.chain.register).toHaveBeenCalledTimes(calls)
  expect(f.chain.info).toHaveBeenCalled()
})

test('cleared creators and joiners verify static genesis without registration', async () => {
  const f = await fixture()
  await f.store.clear()
  const expected = {
    rootNodeID: toB64U(deriveNodeID({ chainID: f.statement.chainID, publicKey: f.root.publicKey })),
  }
  expect(await createRegistrationCoordinator(f.params).verify()).toEqual(expected)
  const laterMLS = createMemoryGroupMLS({
    hubAnchor: f.anchor,
    epoch: 8,
    recoverySecret: new Uint8Array(32).fill(11),
  })
  laterMLS.exportRecoverySecret = () => new Uint8Array(32).fill(11)
  const laterCrypto = createFakeCrypto({ hubAnchor: f.anchor, epoch: 8 })
  expect(
    await createRegistrationCoordinator({
      ...f.params,
      store: undefined,
      mls: laterMLS,
      crypto: laterCrypto,
    }).verify(),
  ).toEqual(expected)
  const registerCalls = vi.mocked(f.chain.register).mock.calls.length
  expect(registerCalls).toBe(0)
  expect(f.chain.prove).not.toHaveBeenCalled()
  expect(f.chain.bind).not.toHaveBeenCalled()
})

test('missing unregistered genesis cannot be reconstructed', async () => {
  const f = await fixture()
  const missing = new NodeUnknownError('Unknown chain')
  vi.mocked(f.chain.info).mockRejectedValue(missing)
  const coordinator = createRegistrationCoordinator({ ...f.params, store: undefined })
  const error = await coordinator.verify().catch((error: unknown) => error)
  expect(error).toBe(missing)
  expect(missing.reason).toBe('NODE_UNKNOWN')
  expect(f.chain.register).not.toHaveBeenCalled()
  for (const cause of [
    new RateLimitedError('Rate limited'),
    new Error('Transport lost'),
    new ChainExistsError('Conflict'),
    new TopicInUseError('Conflict'),
  ]) {
    vi.mocked(f.chain.register).mockRejectedValueOnce(cause)
    await expect(createRegistrationCoordinator(f.params).verify()).rejects.toMatchObject({
      phase: 'registration',
      cause,
    })
  }
  await createRegistrationCoordinator(f.params).verify()
  for (const [request] of vi.mocked(f.chain.register).mock.calls)
    expect(request.genesis).toEqual(f.bytes)
})

test.each([
  'chainID',
  'initialControllerKey',
  'rendezvousKey',
  'commitTag',
  'rendezvousTag',
  'rootEpoch',
  'rootKey',
  'signature',
] as const)('genesis rejects mismatched %s before registration', async (field) => {
  const f = await fixture()
  const otherKey = hubKeyPairFromSeed(new Uint8Array(32).fill(25)).publicKey
  const overrides = {
    chainID: deriveChainID(otherKey),
    initialControllerKey: otherKey,
    rendezvousKey: otherKey,
    commitTag: toB64U(otherKey),
    rendezvousTag: toB64U(otherKey),
    rootEpoch: 2,
    rootKey: otherKey,
  }
  const bytes = field === 'signature' ? f.bytes.slice() : f.sign({ [field]: overrides[field] })
  if (field === 'signature') bytes[bytes.length - 1] = (bytes.at(-1) ?? 0) ^ 1
  await f.store.clear()
  vi.mocked(f.store.clear).mockClear()
  await f.store.put(bytes)
  await expect(createRegistrationCoordinator(f.params).verify()).rejects.toMatchObject({
    phase: 'genesis',
  })
  expect(f.chain.register).not.toHaveBeenCalled()
  expect(f.store.clear).not.toHaveBeenCalled()
  vi.mocked(f.store.get).mockResolvedValue(null)
  vi.mocked(f.chain.info).mockResolvedValue({
    genesis: bytes,
    controllerKey: null,
    controllerIndex: 0,
    controllerSeq: 0,
    handovers: [],
  })
  await expect(createRegistrationCoordinator(f.params).verify()).rejects.toMatchObject({
    phase: 'genesis',
  })
})

test('registration rejects the wrong reply chain and reloads uncertain storage', async () => {
  const f = await fixture()
  vi.mocked(f.chain.register).mockResolvedValueOnce({ chainID: toB64U(new Uint8Array(32)) })
  await expect(createRegistrationCoordinator(f.params).verify()).rejects.toMatchObject({
    phase: 'registration',
  })
  expect(f.store.clear).not.toHaveBeenCalled()
  vi.mocked(f.store.get).mockRejectedValueOnce(new Error('Storage unavailable'))
  await expect(createRegistrationCoordinator(f.params).verify()).rejects.toMatchObject({
    phase: 'registration',
  })
  expect(f.chain.register).toHaveBeenCalledTimes(1)
})

test('verification coalesces and abort keeps started work drainable', async () => {
  const f = await fixture()
  const gate = defer<{ chainID: string }>()
  const release = () => gate.resolve({ chainID: f.params.identity.chainID })
  vi.mocked(f.chain.register).mockImplementationOnce(() => gate.promise)
  const coordinator = createRegistrationCoordinator(f.params)
  const first = coordinator.verify()
  const second = coordinator.verify()
  await vi.waitFor(() => expect(f.chain.register).toHaveBeenCalledTimes(1))
  f.abort.abort(new Error('Disposed'))
  let drained = false
  const drain = coordinator.drained().then(() => {
    drained = true
  })
  await Promise.resolve()
  expect(drained).toBe(false)
  release()
  await expect(first).rejects.toThrow('Disposed')
  await expect(second).rejects.toThrow('Disposed')
  await drain
  expect(f.store.clear).not.toHaveBeenCalled()
})

test('verification reads current capability and rejects replacement during admission', async () => {
  const f = await fixture()
  let current = f.chain
  const coordinator = createRegistrationCoordinator({ ...f.params, chain: () => current })
  vi.mocked(f.chain.register).mockImplementationOnce(async () => {
    current = { ...f.chain, audience: 'did:key:replacement' }
    return { chainID: f.params.identity.chainID }
  })
  await expect(coordinator.verify()).rejects.toMatchObject({ phase: 'configuration' })
  expect(f.store.clear).not.toHaveBeenCalled()
  const register = vi.fn(async () => ({ chainID: f.params.identity.chainID }))
  current = { ...current, register }
  await coordinator.verify()
  expect(register).toHaveBeenCalledTimes(1)
})

test('identity skips unanchored recovery secrets and erases anchored secret material', async () => {
  const mls = createMemoryGroupMLS()
  const unused = vi.spyOn(mls, 'exportRecoverySecret')
  expect(await readHubIdentity({ mls })).toBeNull()
  expect(unused).not.toHaveBeenCalled()
  const f = await fixture()
  const secret = new Uint8Array(32).fill(11)
  vi.spyOn(f.params.mls, 'exportRecoverySecret').mockResolvedValue(secret)
  const identity = await readHubIdentity({ mls: f.params.mls })
  expect(identity).toEqual(f.params.identity)
  expect(secret).toEqual(new Uint8Array(32))
})

test('anchored identity preserves tags separately from final control topics', async () => {
  const f = await fixture()
  const identity = f.params.identity
  expect(identity.commitTag).toBe(f.statement.commitTag)
  expect(identity.rendezvousTag).toBe(f.statement.rendezvousTag)
  expect(identity.commitTopicID).toBe(
    deriveBoundTopicID({ chainID: f.statement.chainID, tag: identity.commitTag }),
  )
  expect(identity.rendezvousTopicID).toBe(
    deriveBoundTopicID({ chainID: f.statement.chainID, tag: identity.rendezvousTag }),
  )
})

test('missing chain capability fails before storage reads', async () => {
  const f = await fixture()
  await expect(
    createRegistrationCoordinator({ ...f.params, chain: () => undefined }).verify(),
  ).rejects.toMatchObject({ phase: 'configuration' })
  expect(f.store.get).not.toHaveBeenCalled()
})

test('abort during a store read prevents registration and remains drainable', async () => {
  const f = await fixture()
  const gate = defer<Uint8Array | null>()
  const release = () => gate.resolve(f.bytes)
  vi.mocked(f.store.get).mockImplementationOnce(() => gate.promise)
  const coordinator = createRegistrationCoordinator(f.params)
  const verifying = coordinator.verify()
  const rejected = expect(verifying).rejects.toThrow('Disposed')
  f.abort.abort(new Error('Disposed'))
  release()
  await rejected
  await coordinator.drained()
  expect(f.chain.register).not.toHaveBeenCalled()
  expect(f.chain.info).not.toHaveBeenCalled()
})

test('changed audience on the same capability invalidates acknowledgement', async () => {
  const f = await fixture()
  vi.mocked(f.chain.register).mockImplementationOnce(async () => {
    f.chain.audience = 'did:key:other'
    return { chainID: f.params.identity.chainID }
  })
  await expect(createRegistrationCoordinator(f.params).verify()).rejects.toMatchObject({
    phase: 'configuration',
  })
  expect(f.store.clear).not.toHaveBeenCalled()
})

test('controllerless anchors still require signed genesis admission', async () => {
  const f = await fixture(true)
  const coordinator = createRegistrationCoordinator(f.params)
  await coordinator.verify()
  expect(f.chain.register).toHaveBeenCalledTimes(1)
  await coordinator.verify()
  expect(f.chain.info).toHaveBeenCalledTimes(1)
})

test('genesis signed under another anchor is rejected', async () => {
  const f = await fixture()
  const other = hubKeyPairFromSeed(new Uint8Array(32).fill(12))
  await f.store.clear()
  vi.mocked(f.store.clear).mockClear()
  await f.store.put(
    encodeSignedHubStatement(
      signHubStatement({ secretKey: other.secretKey, statement: f.statement }),
    ),
  )
  await expect(createRegistrationCoordinator(f.params).verify()).rejects.toMatchObject({
    phase: 'genesis',
  })
  expect(f.chain.register).not.toHaveBeenCalled()
})
