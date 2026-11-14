import { encodeEventFrame } from '@kumiai/broadcast'
import * as Mls from '@kumiai/mls'
import {
  asLogPosition,
  bindDurableClock,
  controlBatch,
  digestAppliedCommit,
  durableClockOf,
  encodeAppAAD,
  frameID,
  PeerRemovedError,
  type SendAdmission,
} from '@kumiai/rpc'
import { describe, expect, test, vi } from 'vitest'

import { createControlAdoptionPort } from '../src/control-adoption.js'
import { entryCapability } from '../src/entry-capability.js'
import { createHandlerCompletion } from '../src/handler-completion.js'
import { createGroupMLS, createLedgerEntrySlot } from '../src/mls.js'
import * as coldModule from '../src/registry/cold.js'
import { loadValidatedGroup, restoreValidated } from '../src/registry/cold.js'
import * as liveSendModule from '../src/registry/live-send.js'
import { restoreCaptured } from '../src/registry/reserve.js'
import { registrySourceExecutor } from '../src/registry/source-executor.js'
import { createRegistryGroupMLS } from '../src/registry-group-mls.js'
import { testAdmission } from './fixtures/admission.js'
import { controlAdoptionFixture } from './fixtures/control-adoption.js'
import { createAsyncLocalOwnershipContext } from './fixtures/ownership-context.js'
import {
  createRealGroup,
  testGroupMLSDependencies,
  testHandleAccess,
} from './fixtures/real-group.js'
import { createRegistryFixture, registryFixtureRestore } from './fixtures/registry.js'
import { createRegistryCryptoGroup } from './fixtures/registry-crypto.js'
import type { createFixtureRegistry } from './fixtures/registry-restoration.js'
import { MemoryControlHandle } from './fixtures/sealed-memory-mls.js'
import { flushReady } from './fixtures/source-executor.js'
import { sourceReplayFixture, sourceReplayModes } from './fixtures/source-replay.js'
import { createTransactionalStore } from './fixtures/transactional-access.js'

test.each(['real-mls', 'double'] as const)(
  'cold access refuses terminal private restoration while saved plaintext can complete (%s)',
  async (mode) => {
    const group = await createRegistryCryptoGroup(mode, crypto.randomUUID(), 2, {
      backgroundMaintenance: 'gated',
    })
    let cold: Awaited<ReturnType<typeof createRegistryFixture>> | undefined
    try {
      const topicID = 'terminal-saved-plaintext'
      const aad = encodeAppAAD({ topicID, intent: 'log' })
      const ciphertext = await group.sender.handle.encrypt({
        plaintext: encodeEventFrame({ prc: 'posted', data: {} }),
        aad,
      })
      const frame = {
        ...group.key,
        id: frameID(topicID, ciphertext),
        topicID,
        protocol: 'chat',
        segment: group.access().epoch(),
        position: '01',
      }
      await group.receiver().unwrap({ bytes: ciphertext, expectedAAD: aad, frame })
      const f = group.fixture()
      const mls = await createRegistryGroupMLS({
        registry: f.registry,
        key: group.key,
        recovery: f.environment,
        identity: f.identity,
        entrySlot: createLedgerEntrySlot(),
        target: { targetID: 'hub', topicID: 'removal' },
      })
      const binding = controlBatch(mls)
      if (binding === undefined) throw new Error('Missing control batch')
      const commit = await group.prepareCommit(0)
      await binding.run({
        source: 'removal',
        admission: testAdmission,
        prepare: async (scope) => {
          const epoch = await scope.readEpoch()
          return scope.prepareCommit({
            commit,
            context: {
              adoption: (staged) => ({
                mutationID: crypto.randomUUID(),
                changes: {
                  commitOnce: null,
                  cursor: { position: asLogPosition('01'), epoch: staged.epochAfter },
                  putApplied: [
                    {
                      epoch,
                      digest: digestAppliedCommit(commit),
                      payloadDigest: 'removal',
                      sequenceID: asLogPosition('01'),
                      opID: null,
                      removed: staged.removed,
                    },
                  ],
                },
              }),
            },
          })
        },
      })
      expect(await group.fixture().device.groups.loadState(group.key)).toMatchObject({
        terminal: true,
      })
      cold = await group.fixture().reopen()
      const before = cold.restores()
      const commands = vi.spyOn(registrySourceExecutor(cold.registry).executor, 'execute')
      const result = await cold.registry.access(group.key.groupID).catch((error: unknown) => error)
      expect(cold.restores()).toBe(before)
      expect(result).toBeInstanceOf(PeerRemovedError)
      const completion = createHandlerCompletion({
        persistence: cold.device.groups,
        key: group.key,
      })
      await completion.complete([frame.id])
      const entry = entryCapability(cold.device.groups)
      if (entry === null) throw new Error('Missing entry capability')
      expect(
        await entry.read(group.key.groupID, (reads) => reads.pendingFrames(group.key.incarnation)),
      ).toEqual([])
      expect(cold.restores()).toBe(before)
      expect(commands).not.toHaveBeenCalled()
    } finally {
      await cold?.close()
      await group.close()
    }
  },
)

test.each(
  (['real-mls', 'double'] as const).flatMap((mode) =>
    (['registry', 'access'] as const).map((boundary) => ({ mode, boundary })),
  ),
)(
  'supplied $boundary restorer checks the source terminal admission ($mode)',
  async ({ mode, boundary }) => {
    const captureCold = vi.spyOn(coldModule, 'loadValidatedGroup')
    const captureLive = vi.spyOn(liveSendModule, 'createLiveSend')
    let fixture: Awaited<ReturnType<typeof createRegistryFixture>> | undefined
    let restoreAdmission = () => {}
    try {
      const groupID = crypto.randomUUID()
      fixture = await createRegistryFixture({
        mode,
        groupID,
        setup: 'seeded',
        backgroundMaintenance: 'gated',
      })
      const key = { groupID, incarnation: 1 }
      await fixture.registry.access(groupID)
      const params = captureLive.mock.calls.find(
        ([input]) => input.owner.key.groupID === groupID,
      )?.[0]
      const restore =
        boundary === 'access'
          ? params?.environment.restore
          : captureCold.mock.calls.find(([, id]) => id === groupID)?.[3].restore
      const record = await fixture.device.groups.loadState(key)
      if (
        params === undefined ||
        restore === undefined ||
        record === null ||
        record.deleted ||
        record.state === null
      )
        throw new Error('Missing supplied source restorer')
      const prior = params.owner.admission
      restoreAdmission = () => {
        params.owner.admission = prior
      }
      params.owner.admission = { epoch: prior.epoch, admissible: false, reason: 'terminal' }
      const source = { ...record, state: record.state }
      const before = fixture.restores()
      const result = await Promise.resolve()
        .then(() => restore(source))
        .catch((error: unknown) => error)
      expect(fixture.restores()).toBe(before)
      expect(result).toBeInstanceOf(PeerRemovedError)
    } finally {
      restoreAdmission()
      captureCold.mockRestore()
      captureLive.mockRestore()
      await fixture?.close()
    }
  },
)

test.each(['load', 'validated', 'captured', 'boundary'] as const)(
  'registry restoration preserves terminal refusal through %s cleanup',
  async (boundary) => {
    const groupID = crypto.randomUUID()
    const key = { groupID, incarnation: 1 }
    const f = await createRegistryFixture({
      mode: 'double',
      groupID,
      setup: 'seeded',
      backgroundMaintenance: 'gated',
    })
    try {
      const capability = entryCapability(f.device.groups)
      if (capability === null) throw new Error('Missing entry capability')
      const environment = {
        ownerDID: f.identity.id,
        recovery: f.environment,
        restore: registryFixtureRestore(f),
      }
      const { value } = await capability.read(key.groupID, (reads) =>
        loadValidatedGroup(reads, key.groupID, null, environment),
      )
      const removed = new PeerRemovedError()
      const refused = {
        ...environment,
        restore: async () => {
          throw removed
        },
      }
      if (boundary === 'boundary') {
        const access = await f.registry.access(key.groupID)
        const before = access.runtime.snapshot()
        f.overrideRestore(refused.restore)
        await expect(access.read()).rejects.toBe(removed)
        expect(access.runtime.snapshot()).toEqual(before)
        expect(() => access.admission()).not.toThrow()
      } else {
        const work =
          boundary === 'load'
            ? capability.read(key.groupID, (reads) =>
                loadValidatedGroup(reads, key.groupID, null, refused),
              )
            : boundary === 'validated'
              ? restoreValidated(value, refused)
              : restoreCaptured(refused, value.record)
        await expect(work).rejects.toBe(removed)
      }
    } finally {
      await f.close()
    }
  },
)

test('adoption rechecks terminal admission after its safety read before restore', async () => {
  const f = await controlAdoptionFixture()
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let terminal = false
  const restore = vi.fn(f.restoreCandidate)
  const port = createControlAdoptionPort({
    access: bindDurableClock(Reflect.get(f.host.access, durableClockOf), {
      ...f.host.access,
      admission: () =>
        terminal ? { epoch: 0, admissible: false, reason: 'terminal' } : f.host.access.admission(),
      readControl: async (fn) => {
        const result = await f.host.access.readControl(fn)
        entered.resolve()
        await release.promise
        return result
      },
    }),
    control: f.store.control,
    restoreCandidate: restore,
  })
  const before = f.store.snapshot()
  const work = port
    .adopt(f.slot.journal, await f.expected(), f.write)
    .catch((error: unknown) => error)
  try {
    await entered.promise
    terminal = true
    release.resolve()
    const result = await work
    expect(restore).not.toHaveBeenCalled()
    expect(result).toMatchObject({ name: 'PeerRemovedError' })
    expect(f.store.snapshot()).toEqual(before)
  } finally {
    release.resolve()
    await work
  }
})

test.each(['restore', 'seal'] as const)(
  'captured GroupInfo rechecks terminal admission immediately before %s',
  async (boundary) => {
    const group = await createRealGroup(1, 'terminal-capture')
    const member = group.members[0]
    if (member === undefined) throw new Error('Missing capture member')
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let admission: SendAdmission = { epoch: Number(member.handle.epoch), admissible: true }
    const base = testHandleAccess({ handle: () => member.handle, adopt: () => {} })
    const pause = async () => {
      entered.resolve()
      await release.promise
    }
    const port = createGroupMLS({
      ...testGroupMLSDependencies(
        {
          ...base,
          admission: () => admission,
          readControl: async (fn) => {
            const result = await base.readControl(fn)
            if (boundary === 'restore') await pause()
            return result
          },
        },
        createTransactionalStore(member.handle).control,
      ),
      identity: member.identity,
      entrySlot: member.slot,
    })
    const request = await port.createRecoveryRequest({ requestID: 'terminal-capture' })
    const restoreGroup = Mls.restoreGroup
    const restore = vi.spyOn(Mls, 'restoreGroup').mockImplementation(async (...args) => {
      const result = await restoreGroup(...args)
      if (boundary === 'seal') await pause()
      return result
    })
    const seal = vi.spyOn(Mls, 'sealCapturedGroupInfo')
    const work = port.sealGroupInfo(request.request, null).catch((error: unknown) => error)
    try {
      await entered.promise
      admission = { epoch: admission.epoch, admissible: false, reason: 'terminal' }
      restore.mockClear()
      release.resolve()
      const result = await work
      expect(restore).not.toHaveBeenCalled()
      expect(seal).not.toHaveBeenCalled()
      expect(result).toMatchObject({ name: 'PeerRemovedError' })
    } finally {
      release.resolve()
      await work
      restore.mockRestore()
      seal.mockRestore()
    }
  },
)

describe.each(sourceReplayModes)('$mode / $context ownership context', (mode) => {
  test.each(['device', 'group', 'metadata'] as const)(
    'direct managed switch refuses %s admission before private preparation',
    async (scope) => {
      const { createFixtureRegistry } = await import('./fixtures/registry-restoration.js')
      const s = await sourceReplayFixture(mode)
      let owner: ReturnType<typeof createFixtureRegistry> | undefined
      const capture = vi.spyOn(Mls, 'relinquishSend')
      const restore = vi.spyOn(Mls, 'restoreGroup')
      try {
        const candidate = await s.managed()
        if (scope === 'device') {
          const device = await s.f.device.load()
          await s.f.device.transition(
            { mutationID: crypto.randomUUID(), expectedRevision: device.revision, group: null },
            async (stores) => {
              await stores.restore.save({
                id: 'declared-switch',
                stage: 'invalidate',
                remainingGroups: [s.key.groupID],
              })
            },
          )
        } else if (scope === 'group') {
          await s.entry.run(
            { groupID: s.key.groupID, mutationID: 'group-quarantine' },
            async (reads) => ({ expected: await reads.lifetime(), value: null }),
            async (stores) => {
              const lifetime = await stores.lifetime.load()
              if (lifetime === null) throw new Error('Missing lifetime')
              await stores.lifetime.save({
                ...lifetime,
                restorePending: true,
                revision: lifetime.revision + 1,
                mutationID: 'group-quarantine',
              })
            },
          )
        } else await s.f.mutateMetadata(s.key, () => null)
        await s.f.registry.dispose()
        owner = createFixtureRegistry({
          persistence: s.f.device,
          providerID: s.f.device.providerID,
          packages: s.f.packages,
          recovery: s.f.environment,
          restore: registryFixtureRestore(s.f),
          restoreCandidate: async () => {
            throw new Error('Raw candidate restoration forbidden')
          },
        })
        capture.mockClear()
        restore.mockClear()
        const result = await owner
          .switchIncarnation(candidate, s.params)
          .catch((error: unknown) => error)
        expect(
          capture,
          'admission precedes capture for semantic switch inputs too',
        ).not.toHaveBeenCalled()
        expect(restore).not.toHaveBeenCalled()
        expect(result).toMatchObject({
          name: 'GroupUnavailableError',
          reason: scope === 'metadata' ? 'invalid' : 'restore-pending',
        })
      } finally {
        capture.mockRestore()
        restore.mockRestore()
        await owner?.dispose().catch(() => {})
        await s.f.close()
      }
    },
  )
})

test.each(sourceReplayModes)(
  'delayed terminal proof closes source before observers know removal ($mode, $context)',
  async ({ mode, context }) => {
    const prototype =
      mode === 'real-mls' ? Mls.GroupHandle.prototype : MemoryControlHandle.prototype
    const exporter = vi.spyOn(prototype, 'exportSecret')
    const header = vi.spyOn(prototype, 'readCommitHeader')
    let keyGenerations = 0
    const getSuite = Mls.nobleCryptoProvider.getCiphersuiteImpl.bind(Mls.nobleCryptoProvider)
    const provider = vi
      .spyOn(Mls.nobleCryptoProvider, 'getCiphersuiteImpl')
      .mockImplementation(async (id) => {
        const suite = await getSuite(id)
        return {
          ...suite,
          hpke: {
            ...suite.hpke,
            generateKeyPair: async (...args) => {
              keyGenerations++
              return suite.hpke.generateKeyPair(...args)
            },
          },
        }
      })
    const group = await createRegistryCryptoGroup(mode, crypto.randomUUID(), 2, {
      backgroundMaintenance: 'gated',
      ownershipContext: context === 'supplied' ? createAsyncLocalOwnershipContext() : undefined,
    })
    const f = group.fixture()
    const mls = await createRegistryGroupMLS({
      registry: f.registry,
      key: group.key,
      recovery: f.environment,
      identity: f.identity,
      entrySlot: createLedgerEntrySlot(),
      target: { targetID: 'hub', topicID: 'removal' },
    })
    const binding = controlBatch(mls)
    if (binding === undefined) throw new Error('Missing control batch')
    const wire = await f.registry.sourceWire(group.key)
    const cryptoPort = group.receiver()
    exporter.mockClear()
    await cryptoPort.exportSecret({ label: 'live-calibration' })
    expect(exporter, 'live exporter reaches its primitive').toHaveBeenCalled()
    const commit = await group.prepareCommit(0)
    header.mockClear()
    await mls.readCommitHeader(commit)
    expect(header, 'live header reaches its primitive').toHaveBeenCalled()
    keyGenerations = 0
    const liveRequest = await mls.createRecoveryRequest({ requestID: 'live-calibration' })
    expect(keyGenerations, 'live recovery reaches private key generation').toBeGreaterThan(0)
    mls.releaseRecoveryRequest(liveRequest.requestKey)
    const mutationID = crypto.randomUUID()
    const proof = f.holdProof(mutationID)
    f.armWorkFault(mutationID, 'commit-then-reject')
    const removed = binding
      .run({
        source: 'removal',
        admission: testAdmission,
        prepare: async (scope) => {
          const epoch = await scope.readEpoch()
          return scope.prepareCommit({
            commit,
            context: {
              adoption: (staged) => ({
                mutationID,
                changes: {
                  commitOnce: null,
                  cursor: { position: asLogPosition('01'), epoch: staged.epochAfter },
                  putApplied: [
                    {
                      epoch,
                      digest: digestAppliedCommit(commit),
                      payloadDigest: 'removal',
                      sequenceID: asLogPosition('01'),
                      opID: null,
                      removed: staged.removed,
                    },
                  ],
                },
              }),
            },
          })
        },
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      )
    try {
      await Promise.race([
        proof.started,
        removed.then((error) => {
          throw error ?? new Error('Proof was not retained')
        }),
      ])
      expect(group.access().admission().admissible, 'observers have not learned removal').toBe(true)
      expect(() => wire.assertInvocation(), 'wire closes before terminal proof').toThrow(
        PeerRemovedError,
      )
      const before = f.restores()
      exporter.mockClear()
      header.mockClear()
      keyGenerations = 0
      const assertNoPrimitives = () => {
        expect(exporter, 'closed references never enter exporter primitive').not.toHaveBeenCalled()
        expect(
          header,
          'closed references never enter commit-header primitive',
        ).not.toHaveBeenCalled()
        expect(keyGenerations, 'closed references never enter recovery key generation').toBe(0)
      }
      const restore = vi.spyOn(Mls, 'restoreGroup')
      try {
        const calls = [
          () => cryptoPort.exportSecret({ label: 'closed' }),
          () => mls.readCommitHeader(commit),
          () => mls.createRecoveryRequest({ requestID: 'closed' }),
        ].map((work) =>
          Promise.resolve()
            .then<unknown>(() => work())
            .catch((error: unknown) => error),
        )
        await flushReady()
        expect(f.restores(), 'owner excludes private work during unknown proof').toBe(before)
        assertNoPrimitives()
        proof.release()
        for (const result of await Promise.all(calls))
          expect(result).toBeInstanceOf(PeerRemovedError)
        assertNoPrimitives()
        for (const work of [
          () => cryptoPort.exportSecret({ label: 'after-proof' }),
          () => mls.readCommitHeader(commit),
          () => mls.createRecoveryRequest({ requestID: 'after-proof' }),
        ])
          await expect(Promise.resolve().then<unknown>(() => work())).rejects.toBeInstanceOf(
            PeerRemovedError,
          )
        assertNoPrimitives()
        expect(f.restores(), 'closed references restore no source').toBe(before)
        expect(restore, 'closed references initiate no MLS restoration').not.toHaveBeenCalled()
      } finally {
        restore.mockRestore()
      }
      expect(await removed).toBeUndefined()
    } finally {
      proof.release()
      await removed
      await group.close()
      exporter.mockRestore()
      header.mockRestore()
      provider.mockRestore()
    }
  },
)
