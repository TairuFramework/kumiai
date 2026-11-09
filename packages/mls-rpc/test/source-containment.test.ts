import * as mls from '@kumiai/mls'
import { GroupHandle, nobleCryptoProvider } from '@kumiai/mls'
import { expect, onTestFinished, test, vi } from 'vitest'

import type { HandleAccess } from '../src/access.js'
import { createCheckpointService } from '../src/checkpoint.js'
import { createControlValidationPort } from '../src/control-validation.js'
import { createGroupCrypto, createGroupCryptoBase } from '../src/crypto.js'
import { coordinatorBinding, entryCapability } from '../src/entry-capability.js'
import { groupBatchFor } from '../src/group-batch-binding.js'
import * as api from '../src/index.js'
import { createLedgerEntrySlot } from '../src/mls.js'
import * as restoration from '../src/registry/restore.js'
import { captureSourceBinding, registrySourceExecutor } from '../src/registry/source-executor.js'
import type { RegistryHandleAccess } from '../src/registry/types.js'
import { createRegistryGroupMLS } from '../src/registry-group-mls.js'
import * as testing from '../src/testing.js'
import { applyManagedCommit } from './fixtures/managed-commit.js'
import { manageRecoveryCandidate } from './fixtures/managed-recovery.js'
import { createRegistryFixture } from './fixtures/registry.js'
import { createRegistryCryptoGroup } from './fixtures/registry-crypto.js'
import { flushReady } from './fixtures/source-executor.js'

function assertContained(value: unknown, path = 'result', seen = new Set<object>()): void {
  if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return
  expect(value, path).not.toBeInstanceOf(GroupHandle)
  if (seen.has(value)) return
  seen.add(value)
  if (value instanceof Uint8Array) return
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') continue
    expect(
      [
        'state',
        'context',
        'credential',
        'credentials',
        'cipherSuite',
        'suite',
        'suites',
        'privateKey',
        'signingKey',
        'signingKeys',
        'keySchedule',
        'clone',
        'handle',
      ].includes(key),
      `${path}.${key} contains private authority`,
    ).toBe(false)
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (descriptor?.get !== undefined || typeof value !== 'function')
      assertContained(Reflect.get(value, key), `${path}.${key}`, seen)
  }
}

async function setup() {
  const groupID = crypto.randomUUID()
  const fixture = await createRegistryFixture({
    mode: 'real-mls',
    setup: 'seeded',
    groupID,
    backgroundMaintenance: 'gated',
  })
  onTestFinished(() => fixture.close())
  const key = { groupID, incarnation: 1 }
  const service = createCheckpointService({
    registry: fixture.registry,
    key,
    identity: fixture.identity,
  })
  const fact = (await service.readRecords()).find((row) => row.kind === 'fact')
  if (fact === undefined) throw new Error('Missing installed fact')
  return { fixture, key, service, fact }
}

async function refuse(f: Awaited<ReturnType<typeof setup>>, reason: 'terminal' | 'restore') {
  const entry = entryCapability(f.fixture.device.groups)
  if (entry === null) throw new Error('Missing coordinator')
  if (reason === 'terminal') {
    const state = await f.fixture.device.groups.loadState(f.key)
    if (state === null || state.deleted) throw new Error('Missing state')
    await f.fixture.installRows({
      key: f.key,
      state: { ...state, version: state.version + 1, terminal: true },
    })
  } else {
    const mutationID = crypto.randomUUID()
    await entry.run(
      { groupID: f.key.groupID, mutationID },
      async (reads) => {
        const lifetime = await reads.lifetime()
        if (lifetime === null) throw new Error('Missing lifetime')
        return { expected: lifetime, value: lifetime }
      },
      async (stores, lifetime) => {
        await stores.lifetime.save({
          ...lifetime,
          restorePending: true,
          revision: lifetime.revision + 1,
          mutationID,
        })
      },
    )
  }
  await f.fixture.corruptState(f.key)
}

for (const reason of ['terminal', 'restore'] as const) {
  for (const saved of [false, true]) {
    test(`checkpoint retained debt cannot sign after terminal or restore hold (${reason}, saved=${saved})`, async () => {
      const f = await setup()
      if (saved) expect(await f.service.signInstalled(f.fact.id)).toBeInstanceOf(Uint8Array)
      await refuse(f, reason)
      const suite = vi.spyOn(nobleCryptoProvider, 'getCiphersuiteImpl')
      suite.mockClear()
      await expect(f.service.signInstalled(f.fact.id)).rejects.toThrow()
      expect(suite).not.toHaveBeenCalled()
      const reopened = await f.fixture.reopen()
      onTestFinished(() => reopened.close())
      suite.mockClear()
      const restored = createCheckpointService({
        registry: reopened.registry,
        key: f.key,
        identity: reopened.identity,
      })
      await expect(restored.signInstalled(f.fact.id)).rejects.toThrow()
      expect(suite).not.toHaveBeenCalled()
      suite.mockRestore()
    })
  }
}

test.each(['terminal', 'restore'] as const)(
  'checkpoint public inspection and intake survive source refusal (%s)',
  async (reason) => {
    const f = await setup()
    const frame = await f.service.signInstalled(f.fact.id)
    if (frame === null) throw new Error('Missing signed checkpoint')
    await refuse(f, reason)
    const suite = vi.spyOn(nobleCryptoProvider, 'getCiphersuiteImpl')
    const sign = vi.fn()
    const original = nobleCryptoProvider.getCiphersuiteImpl.bind(nobleCryptoProvider)
    // Observe every suite acquired by public verification.
    suite.mockRestore()
    const provider = vi
      .spyOn(nobleCryptoProvider, 'getCiphersuiteImpl')
      .mockImplementation(async (id) => {
        const value = await original(id)
        return {
          ...value,
          signature: {
            ...value.signature,
            sign(...args) {
              sign()
              return value.signature.sign(...args)
            },
          },
        }
      })
    await expect(f.service.compare(f.key, frame)).resolves.toMatchObject({ kind: 'agreement' })
    await f.service.importCheckpoint(f.key, frame)
    expect(await f.service.checkpointFact(f.key, 0)).toBeInstanceOf(Uint8Array)
    expect(await f.service.exportCheckpoints(f.key)).toEqual([frame])
    const records = await f.service.readRecords()
    const debt = records.find((row) => row.kind === 'publication')
    if (debt?.kind !== 'publication') throw new Error('Missing public debt')
    await f.service.updateRecords({ put: [{ ...debt, accepted: true }] })
    await f.service.readRecords()
    expect(await f.service.events(f.key.groupID)).toEqual([])
    expect(await f.service.forkNotices(f.key.groupID)).toEqual([])
    await f.service.ackForkNotice(f.key.groupID, 'absent-public-notice', 1)
    expect(await f.service.checkpointCoverage(f.key.groupID)).toBeDefined()
    expect(sign).not.toHaveBeenCalled()
    provider.mockRestore()
  },
)

test('managed read has no handle result or callback capture surface', async () => {
  const f = await setup()
  const access = await f.fixture.registry.access(f.key.groupID)
  const capture = vi.fn((handle: GroupHandle) => handle)
  const result = await Reflect.apply(access.read, access, [capture])
  expect(capture).not.toHaveBeenCalled()
  expect(result).toMatchObject({
    epoch: 0,
    ledger: [],
    ledgerComplete: true,
    source: { key: f.key },
  })
  assertContained(result)
  expect(result).not.toBeInstanceOf(GroupHandle)
  result.roster.length = 0
  result.source.identity.authenticator.fill(0)
  expect((await Reflect.apply(access.read, access, [])).roster.length).toBeGreaterThan(0)
  const control = await Reflect.apply(access.readControl, access, [capture])
  expect(capture).not.toHaveBeenCalled()
  expect(control).toHaveProperty('snapshot')
  expect(control).not.toHaveProperty('handle')
  assertContained(control)
})

test('managed clone and private-byte exports cannot escape', async () => {
  const f = await setup()
  const access = await f.fixture.registry.access(f.key.groupID)
  testing.gateRegistryMaintenance(f.fixture.registry).release()
  await testing.drainRegistryMaintenance(access)
  const diagnostic = testing.registryLeaseSnapshot(access)
  expect(diagnostic).not.toBeNull()
  assertContained(diagnostic)
  assertContained(await access.read())
  assertContained(await access.readControl())
  assertContained(access.runtime.snapshot())
  assertContained(access.admission())
  expect(diagnostic).not.toHaveProperty('copy')
  expect(diagnostic).not.toHaveProperty('state')
  expect(diagnostic).toHaveProperty('copyID')
  expect(testing).not.toHaveProperty('restoreCommittedSender')
  expect(
    await Reflect.apply(access.read, access, [(handle: GroupHandle) => handle.clone()]),
  ).not.toBeInstanceOf(GroupHandle)
})

test('raw managed replacement facade is absent', async () => {
  const f = await setup()
  const access = await f.fixture.registry.access(f.key.groupID)
  expect(api).not.toHaveProperty('createRegistryHandleAccess')
  for (const method of ['mutate', 'replace', 'open']) expect(access).not.toHaveProperty(method)
  const accepted = await f.fixture.acceptedOrdinary(access)
  const publicControl = (await access.readControl()).control
  expect(publicControl.commitOnce).not.toBeNull()
  expect(publicControl.commitOnce).not.toHaveProperty('journal')
  assertContained(await access.readControl())
  expect(await access.adopt(accepted.candidate, accepted.expected, accepted.write)).toBe(
    'installed',
  )
  const before = f.fixture.restores()
  await expect(
    access.adopt({ id: 'unregistered-candidate' }, accepted.expected, accepted.write),
  ).resolves.toBe('moved')
  await expect(
    access.adopt(
      accepted.candidate,
      { ...accepted.expected, key: { ...f.key, incarnation: 99 } },
      accepted.write,
    ),
  ).resolves.toBe('moved')
  expect(f.fixture.restores()).toBe(before)
  const next = await f.fixture.acceptedOrdinary(access)
  expect(await access.adopt(next.candidate, next.expected, next.write)).toBe('installed')
  testing.gateRegistryMaintenance(f.fixture.registry).release()
  await testing.drainRegistryMaintenance(access)
  await flushReady()
  const afterMove = f.fixture.restores()
  expect(await access.adopt(accepted.candidate, accepted.expected, accepted.write)).toBe('moved')
  expect(f.fixture.restores(), 'stale references refuse before restoring a source').toBe(afterMove)
})

test('registered recovery candidate refuses ordinary adoption before restore or capture', async () => {
  const f = await setup()
  const access = await f.fixture.registry.access(f.key.groupID)
  const accepted = await f.fixture.acceptedOrdinary(access)
  const recovery = await f.fixture.confirmedRecovery(f.key, { confirm: true })
  const candidate = await manageRecoveryCandidate(f.fixture.registry, recovery.candidate, {
    source: recovery.source,
    rejoinID: recovery.record.id,
    proof: recovery.proof,
    write: {
      mutationID:
        'format' in recovery.record
          ? (recovery.record.switchMutationID ?? crypto.randomUUID())
          : crypto.randomUUID(),
      source: { rejoinID: recovery.record.id },
      destination: {
        control: {
          cursor: { position: recovery.proof.position, epoch: Number(recovery.candidate.epoch) },
        },
      },
    },
  })
  const capture = vi.spyOn(mls, 'relinquishSend')
  const before = f.fixture.restores()
  capture.mockClear()
  expect(await access.adopt(candidate, accepted.expected, accepted.write)).toBe('moved')
  expect(f.fixture.restores()).toBe(before)
  expect(capture).not.toHaveBeenCalled()
  capture.mockRestore()
})

test('returned epoch exporter bytes remain host owned', async () => {
  const group = await createRegistryCryptoGroup('real-mls', crypto.randomUUID(), 2, {
    backgroundMaintenance: 'gated',
  })
  onTestFinished(() => group.close())
  const f = group.fixture()
  const cryptoPort = createGroupCrypto({ access: group.access() })
  const exported = await cryptoPort.exportSecret({ label: 'host-owned-epoch' })
  const before = new Uint8Array(exported.secret)
  const commit = await group.prepareCommit(0)
  await applyManagedCommit(f, group.access(), commit)
  expect(exported.secret).toEqual(before)
  await expect(async () => cryptoPort.exportSecret({ label: 'host-owned-epoch' })).rejects.toThrow()
})

test('trust-only constructors restore nothing', async () => {
  const f = await setup()
  await f.fixture.corruptState(f.key)
  const before = f.fixture.restores()
  await createRegistryGroupMLS({
    registry: f.fixture.registry,
    key: f.key,
    recovery: f.fixture.environment,
    identity: f.fixture.identity,
    entrySlot: createLedgerEntrySlot(),
    target: { targetID: 'hub', topicID: 'commits' },
  })
  createCheckpointService({
    registry: f.fixture.registry,
    key: f.key,
    identity: f.fixture.identity,
  })
  expect(f.fixture.restores()).toBe(before)
})

test.each(['suite', 'sign'] as const)(
  'cancelled checkpoint preparation discards late %s results',
  async (pauseAt) => {
    const f = await setup()
    const source = registrySourceExecutor(f.fixture.registry)
    const binding = captureSourceBinding(source.executor, f.key)
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const original = nobleCryptoProvider.getCiphersuiteImpl.bind(nobleCryptoProvider)
    let signs = 0
    const provider = vi
      .spyOn(nobleCryptoProvider, 'getCiphersuiteImpl')
      .mockImplementation(async (id) => {
        const suite = await original(id)
        if (pauseAt === 'suite') {
          entered.resolve()
          await release.promise
        }
        return {
          ...suite,
          signature: {
            ...suite.signature,
            async sign(...args) {
              signs++
              const signature = await suite.signature.sign(...args)
              if (pauseAt === 'sign') {
                entered.resolve()
                await release.promise
              }
              return signature
            },
          },
        }
      })
    const cancellation = new AbortController()
    const error = new Error('Checkpoint cancelled')
    const signing = source.executor
      .execute({
        binding,
        command: 'checkpoint.signInstalled',
        input: [f.fact.id],
        signal: cancellation.signal,
      })
      .catch((error: unknown) => error)
    let inspected = false
    try {
      await entered.promise
      const queued = f.service.readRecords().then(() => {
        inspected = true
      })
      cancellation.abort(error)
      await flushReady()
      expect(inspected).toBe(false)
      expect(signs).toBe(pauseAt === 'sign' ? 1 : 0)
      release.resolve()
      expect(await signing).toBe(error)
      await queued
      expect(signs).toBe(pauseAt === 'sign' ? 1 : 0)
      const debt = (await f.service.readRecords()).find((row) => row.kind === 'publication')
      expect(debt).toMatchObject({ frame: null, publishID: null })
    } finally {
      release.resolve()
      provider.mockRestore()
    }
  },
)

test('executor discards a checkpoint result cancelled during committed observation', async () => {
  const f = await setup()
  const entry = entryCapability(f.fixture.device.groups)
  if (entry === null) throw new Error('Missing coordinator')
  const source = registrySourceExecutor(f.fixture.registry)
  const binding = captureSourceBinding(source.executor, f.key)
  const cancellation = new AbortController()
  const error = new Error('Cancelled at settlement')
  const unsubscribe = entry.observe(f.key.groupID, () => cancellation.abort(error))
  try {
    await expect(
      source.executor.execute({
        binding,
        command: 'checkpoint.signInstalled',
        input: [f.fact.id],
        signal: cancellation.signal,
      }),
    ).rejects.toBe(error)
    const debt = (await f.service.readRecords()).find((row) => row.kind === 'publication')
    expect(debt?.kind === 'publication' && debt.frame).toBeInstanceOf(Uint8Array)
  } finally {
    unsubscribe()
  }
})

async function managedTypes(access: HandleAccess, registry: RegistryHandleAccess) {
  const snapshot = await access.read()
  // @ts-expect-error Managed results contain no private MLS state.
  snapshot.state
  // @ts-expect-error Managed results cannot clone a source engine.
  snapshot.clone()
  // @ts-expect-error Managed reads cannot pass a handle to arbitrary code.
  access.read((handle: GroupHandle) => handle)
  // @ts-expect-error Managed control reads cannot capture a private scope.
  registry.readControl((scope: unknown) => scope)
  // @ts-expect-error Managed access never accepts a raw replacement.
  registry.replace
  // @ts-expect-error Raw crypto requires explicitly unmanaged access.
  createGroupCryptoBase({ access: registry })
}
void managedTypes

test('copied managed validation never falls back to host restoration', async () => {
  const f = await setup()
  const access = await f.fixture.registry.access(f.key.groupID)
  const restore = vi.fn(async () => {
    throw new Error('Managed host restore callback')
  })
  expect(() =>
    createControlValidationPort({
      access: { ...access },
      identity: f.fixture.identity,
      options: f.fixture.environment.options,
      restoreCandidate: restore,
    }),
  ).toThrow(TypeError)
  expect(restore).not.toHaveBeenCalled()
})

test('checkpoint signing enters the shared source scheduler', async () => {
  const f = await setup()
  const coordinator = coordinatorBinding(f.fixture.device.groups)
  if (coordinator === null) throw new Error('Missing coordinator')
  const scheduler = groupBatchFor(coordinator, f.key.groupID)
  const release = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  const active = scheduler.schedule({
    source: 'paused-open',
    kind: 'open',
    run: () => {
      entered.resolve()
      return release.promise
    },
  })
  await entered.promise
  const suite = vi.spyOn(nobleCryptoProvider, 'getCiphersuiteImpl')
  const signing = f.service.signInstalled(f.fact.id)
  try {
    await flushReady()
    expect(suite).not.toHaveBeenCalled()
  } finally {
    release.resolve()
    await active
    await signing
    suite.mockRestore()
  }
})

test('managed production factory restores library candidate envelopes without host restoration', async () => {
  const f = await setup()
  await f.fixture.registry.dispose()
  // This identity object has no private double-restoration registration.
  const registry = api.createGroupHandleRegistry({
    persistence: f.fixture.device,
    providerID: f.fixture.device.providerID,
    packages: f.fixture.packages,
    recovery: { ...f.fixture.environment, identity: { ...f.fixture.identity } },
  })
  try {
    const access = await registry.access(f.key.groupID)
    expect((await access.read()).epoch).toBe(0)
    const accepted = await f.fixture.acceptedOrdinary(access)
    expect(await access.adopt(accepted.candidate, accepted.expected, accepted.write)).toBe(
      'installed',
    )
    expect((await access.read()).epoch).toBe(1)
  } finally {
    await registry.dispose()
  }
})

test('supplied options survive every native isolated restoration', async () => {
  const commitPolicy = vi.fn(() => 'accept' as const)
  const resolveLedgerEntries = vi.fn(async () => [])
  const onLedgerEntries = vi.fn()
  const options = {
    commitPolicy,
    resolveLedgerEntries,
    onLedgerEntries,
    keyRetention: {
      retainKeysForEpochs: 8,
      retainKeysForGenerations: 1200,
      maximumForwardRatchetSteps: 1400,
    },
  }
  const groupID = crypto.randomUUID()
  const fixture = await createRegistryFixture({
    mode: 'real-mls',
    setup: 'seeded',
    groupID,
    backgroundMaintenance: 'gated',
    options,
  })
  onTestFinished(() => fixture.close())
  await fixture.registry.dispose()
  vi.restoreAllMocks()
  let states = 0
  let candidates = 0
  const observe = (handle: GroupHandle) => {
    expect(handle.commitPolicy).toBe(commitPolicy)
    expect(handle.resolveLedgerEntries).toBe(resolveLedgerEntries)
    expect(handle.onLedgerEntries).toBe(onLedgerEntries)
    expect(handle.context.clientConfig?.keyRetentionConfig).toMatchObject(options.keyRetention)
    return handle
  }
  const restoreState = restoration.restoreRegistryState
  const restoreCandidate = restoration.restoreRegistryCandidate
  vi.spyOn(restoration, 'restoreRegistryState').mockImplementation(async (...args) => {
    states++
    return observe(await restoreState(...args))
  })
  vi.spyOn(restoration, 'restoreRegistryCandidate').mockImplementation(async (...args) => {
    candidates++
    return observe(await restoreCandidate(...args))
  })
  const registry = api.createGroupHandleRegistry({
    persistence: fixture.device,
    providerID: fixture.device.providerID,
    packages: fixture.packages,
    recovery: { ...fixture.environment, identity: { ...fixture.identity } },
  })
  try {
    testing.gateRegistryMaintenance(registry)
    const access = await registry.access(groupID)
    await access.read()
    await access.readControl()
    const accepted = await fixture.acceptedOrdinary(access)
    expect(await access.adopt(accepted.candidate, accepted.expected, accepted.write)).toBe(
      'installed',
    )
    await access.read()
    expect(states).toBeGreaterThan(1)
    expect(candidates).toBeGreaterThan(0)
  } finally {
    await registry.dispose()
    vi.restoreAllMocks()
  }
})
