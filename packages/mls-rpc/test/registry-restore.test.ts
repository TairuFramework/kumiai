import { nobleCrypto } from '@kokuin/crypto'
import { createNobleCryptoProvider } from '@kumiai/mls'
import type { LogHub, SourceWireGate } from '@kumiai/rpc'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { createCheckpointPort, createCheckpointService } from '../src/checkpoint.js'
import { createGroupCrypto } from '../src/crypto.js'
import { deviceEntryCapability } from '../src/device-entry-capability.js'
import { entryCapability } from '../src/entry-capability.js'
import { createHandlerCompletion } from '../src/handler-completion.js'
import { createLedgerEntrySlot } from '../src/mls.js'
import type { PendingCommitFault } from '../src/persistence-types.js'
import { createRecoveryContinuationPort } from '../src/registry/continuation.js'
import { createGroupHandleRegistry } from '../src/registry/registry.js'
import { registrySafety } from '../src/registry/safety.js'
import { executeWelcomeInstall, registrySourceExecutor } from '../src/registry/source-executor.js'
import { createRegistryGroupMLS } from '../src/registry-group-mls.js'
import { createRegistryPeer } from '../src/registry-peer.js'
import { deferred } from '../src/runtime.js'
import { memoryFaults } from '../src/testing.js'
import { createDevicePackages, provisionDevicePackage } from './fixtures/device-packages.js'
import { createGatedRegistryFixture } from './fixtures/registry.js'
import { keys, restoreFixture, savedEntry, work } from './fixtures/restore-quarantine.js'
import { flushReady, sourceExecutorFixture } from './fixtures/source-executor.js'
import { makeStorageSeed } from './fixtures/storage-seed.js'

const held = { name: 'GroupUnavailableError', reason: 'restore-pending' }
afterEach(() => vi.restoreAllMocks())

function restoredRegistry(f: Awaited<ReturnType<typeof restoreFixture>>) {
  const packages = createDevicePackages(f.device)
  const cleanup = vi.spyOn(packages, 'cleanup')
  const rotate = vi.spyOn(packages, 'rotateAvailability')
  const registry = createGroupHandleRegistry({
    persistence: f.device,
    providerID: f.device.providerID,
    packages,
    recovery: { identity: f.identity, options: {} },
  })
  return { registry, cleanup, rotate }
}

async function cold() {
  return createGatedRegistryFixture({ groupID: 'restore-source', mode: 'double', setup: 'seeded' })
}

describe('registry backup restore', () => {
  test('declaration wins before every managed authority acquisition', async () => {
    const f = await sourceExecutorFixture()
    const registry = createGroupHandleRegistry({
      persistence: f.persistence,
      providerID: f.persistence.providerID,
      packages: createDevicePackages(f.persistence),
      recovery: f.environment,
    })
    const source = registrySourceExecutor(registry)
    const checkpoint = createCheckpointPort({
      registry,
      key: f.seed.key,
      identity: f.environment.identity,
    })
    const candidate = await cold()
    const handle = await candidate.makeHandle(0)
    const pause = deferred<void>()
    const entered = deferred<void>()
    const load = f.persistence.load.bind(f.persistence)
    const spy = vi.spyOn(f.persistence, 'load').mockImplementationOnce(async () => {
      entered.resolve()
      await pause.promise
      return load()
    })
    try {
      expect(registry.declareRestoredFromBackup, 'public declaration authority').toBeTypeOf(
        'function',
      )
      const declaring = registry.declareRestoredFromBackup()
      await entered.promise
      f.opens.length = 0
      const commands = [
        ...(['source', 'recovery', 'destination'] as const).map(
          (purpose) => () => source.control.admit(f.seed.key, purpose),
        ),
        () => checkpoint.signInstalled('precreated-debt'),
        () =>
          executeWelcomeInstall(source.executor, {
            command: 'welcome.install',
            input: { candidate: handle, replace: false, packageUse: null },
          }),
      ]
      for (const command of commands)
        await expect(async () => command()).rejects.toMatchObject(held)
      const storage = registrySafety(registry)
      if (storage === null) throw new Error('Missing storage authority')
      await storage.settleAppPublications(f.seed.key.groupID)
      expect(f.opens, 'no source G/private work during declaration').toEqual([])
      pause.resolve()
      await declaring
      expect((await f.persistence.load()).restoreWork).toMatchObject({
        stage: 'invalidate',
        remainingGroups: [f.seed.key.groupID],
      })
    } finally {
      pause.resolve()
      spy.mockRestore()
      await registry.dispose()
      await candidate.close()
    }
    for (const first of ['start', 'source', 'recovery', 'signing'] as const) {
      const live = await cold()
      try {
        const registry = live.registry
        const source = registrySourceExecutor(registry)
        if (first === 'start') await registry.start()
        else if (first === 'signing') {
          const port = createCheckpointPort({
            registry,
            key: { groupID: 'restore-source', incarnation: 1 },
            identity: live.identity,
          })
          await port.signInstalled('missing-fact').catch(() => {})
        } else await source.control.admit({ groupID: 'restore-source', incarnation: 1 }, first)
        const before = await live.inspectRows()
        await expect(registry.declareRestoredFromBackup()).rejects.toBeInstanceOf(TypeError)
        expect(await live.inspectRows(), 'late declaration writes nothing').toEqual(before)
      } finally {
        await live.close()
      }
    }
  })

  test.each(['commit', 'rollback'] as const)(
    'declaration proof publishes one durable work record (%s)',
    async (outcome) => {
      const f = await restoreFixture(false, undefined, false)
      const { registry, cleanup, rotate } = restoredRegistry(f)
      expect(registry.declareRestoredFromBackup).toBeTypeOf('function')
      const armed = deferred<PendingCommitFault>()
      let backend: PendingCommitFault | undefined
      const lives = await f.device.groups.list()
      const duplicate = lives[0]
      if (duplicate === undefined) throw new Error('Missing restored lifetime')
      vi.spyOn(f.device.groups, 'list').mockResolvedValueOnce([...lives.reverse(), duplicate])
      const seal = f.atRest.seal.bind(f.atRest)
      vi.spyOn(f.atRest, 'seal').mockImplementation(async (bytes, aad) => {
        if (!backend && JSON.parse(new TextDecoder().decode(aad))[3] === 'device-restore') {
          backend = memoryFaults(f.db).rejectCommitPending()
          armed.resolve(backend)
        }
        return seal(bytes, aad)
      })
      try {
        expect(registry.declareRestoredFromBackup).toBeTypeOf('function')
        const first = registry.declareRestoredFromBackup().then(
          () => 'committed',
          (e: unknown) => e,
        )
        const second = registry.declareRestoredFromBackup().then(
          () => 'committed',
          (e: unknown) => e,
        )
        const pending = await armed.promise
        await pending.rejected
        let started = false
        const start = registry.start().catch((e: unknown) => {
          started = true
          return e
        })
        await pending.barrierWaiting
        await flushReady()
        expect(started, 'startup waits for declaration proof').toBe(false)
        expect(f.sourceRestore).not.toHaveBeenCalled()
        expect(cleanup).not.toHaveBeenCalled()
        expect(rotate).not.toHaveBeenCalled()
        await pending.finish(outcome)
        const results = await Promise.all([first, second])
        expect(results[0]).toEqual(results[1])
        if (outcome === 'commit') expect(results).toEqual(['committed', 'committed'])
        else expect(results[0]).toBeInstanceOf(Error)
        await start
        if (outcome === 'rollback') await registry.declareRestoredFromBackup()
        const saved = (await f.device.load()).restoreWork
        expect(saved).toEqual({
          id: expect.any(String),
          stage: 'invalidate',
          remainingGroups: ['restore-A', 'restore-B'],
        })
        expect(saved?.id).toMatch(/^[0-9a-f-]{36}$/)
        const before = f.db.snapshot()
        await registry.declareRestoredFromBackup()
        expect(f.db.snapshot(), 'repeat declaration joins existing work').toEqual(before)
      } finally {
        await backend?.finish(outcome)
        await registry.dispose()
      }
    },
  )

  test('startup quarantine precedes certified finalisation', async () => {
    const f = await restoreFixture(false)
    const { registry, cleanup, rotate } = restoredRegistry(f)
    try {
      await expect(registry.start()).rejects.toMatchObject(held)
      for (const key of keys) {
        const view = await f.view(key)
        expect(view.entries, 'startup quarantines both certified and unproven debt').toEqual([])
        expect(view.life?.restorePending).toBe(true)
        expect(view.events.filter((e) => e.kind === 'failed')).toEqual(
          [7, 9].map((seq) => ({
            ...key,
            id: JSON.stringify(['database-restored', work.id, key.groupID, key.incarnation, seq]),
            kind: 'failed',
            reason: 'database-restored',
            entry: { ...savedEntry(key.incarnation, seq), status: 'failed' },
          })),
        )
        expect(view.events.some((e) => e.kind === 'published')).toBe(false)
      }
      expect(cleanup).not.toHaveBeenCalled()
      expect(rotate).not.toHaveBeenCalled()
      expect(f.privateOpens()).toBe(0)
      expect(f.sourceRestore).not.toHaveBeenCalled()
      expect(f.network).not.toHaveBeenCalled()
    } finally {
      await registry.dispose()
    }
  })

  test('peer startup quarantines before host factories', async () => {
    const f = await restoreFixture(false)
    const { registry } = restoredRegistry(f)
    const createMLS = vi.fn(async () => {
      throw new Error('Unexpected host MLS factory')
    })
    const createPeer = vi.fn(async () => {
      throw new Error('Unexpected host peer factory')
    })
    const peer = await createRegistryPeer({
      registry,
      key: keys[2],
      recovery: { identity: f.identity, options: {} },
      target: { targetID: 'restore-target', topicID: 'restore-topic' },
      continuation: createRecoveryContinuationPort({ registry, persistence: f.device.groups }),
      createMLS,
      createPeer,
    })
    try {
      await expect(peer.ready).rejects.toMatchObject(held)
      expect(createMLS, 'quarantine precedes host MLS factory').not.toHaveBeenCalled()
      expect(createPeer, 'quarantine precedes host peer factory').not.toHaveBeenCalled()
      for (const key of keys) expect((await f.view(key)).entries).toEqual([])
      expect(f.network).not.toHaveBeenCalled()
    } finally {
      peer.dispose()
      await peer.drained().catch(() => {})
      await registry.dispose()
    }
  })

  test.each(['restore-A', 'restore-B'])(
    'reconstruction resumes quarantine without completing package stages (%s)',
    async (interrupt) => {
      const f = await restoreFixture(false)
      await provisionDevicePackage({
        device: f.device,
        identity: f.identity,
        sourceID: 'ordinary',
        kind: 'ordinary',
      })
      await provisionDevicePackage({
        device: f.device,
        identity: f.identity,
        sourceID: 'last-resort',
        kind: 'last-resort',
      })
      const packages = f.db.snapshot()
      const capability = deviceEntryCapability(f.device)
      if (capability === null) throw new Error('Missing device capability')
      const quarantine = capability.quarantineRestoredGroup.bind(capability)
      const fault = new Error('Interrupted quarantine')
      const spy = vi
        .spyOn(capability, 'quarantineRestoredGroup')
        .mockImplementation(async (input) => {
          if (input.groupID === interrupt) throw fault
          return quarantine(input)
        })
      let { registry } = restoredRegistry(f)
      try {
        await expect(registry.start()).rejects.toBe(fault)
        expect(
          (await f.device.load()).restoreWork,
          'interruption retains full invalidate list',
        ).toEqual(work)
        spy.mockRestore()
        await registry.dispose()
        f.reopen()
        registry = restoredRegistry(f).registry
        await expect(registry.start()).rejects.toMatchObject(held)
        expect(
          (await f.device.load()).restoreWork,
          'reconstruction retains full invalidate list',
        ).toEqual(work)
        for (const key of keys) {
          const view = await f.view(key)
          expect(view.entries, 'every listed group resumes quarantine').toEqual([])
          for (const event of view.events)
            await f.device.groups.ports(key).outbox.ackEvent(event.id)
        }
        await expect(registry.start()).rejects.toMatchObject(held)
        for (const key of keys) expect((await f.view(key)).events).toEqual([])
        expect(f.db.snapshot()['device-package']).toEqual(packages['device-package'])
        expect(f.db.snapshot()['device-last-resort']).toEqual(packages['device-last-resort'])
        expect((await f.device.load()).restoreWork).toEqual(work)
      } finally {
        spy.mockRestore()
        await registry.dispose()
      }
    },
  )

  test('precreated checkpoint debt cannot sign through declaration', async () => {
    const sign = vi.fn(nobleCrypto.sign.bind(nobleCrypto))
    const crypto = { ...nobleCrypto, sign }
    const provider = createNobleCryptoProvider({ crypto })
    const suite = vi.spyOn(provider, 'getCiphersuiteImpl')
    const live = await createGatedRegistryFixture({
      groupID: 'restore-source',
      mode: 'double',
      setup: 'seeded',
      options: { crypto, cryptoProvider: provider },
    })
    let f = live
    try {
      const key = { groupID: 'restore-source', incarnation: 1 }
      await f.installRows(
        await makeStorageSeed({
          id: 'restore-extra',
          incarnation: 1,
          epoch: 0,
          mode: 'double',
          identity: f.identity,
          options: f.environment.options,
        }),
      )
      const service = createCheckpointService({ registry: f.registry, key, identity: f.identity })
      const fact = (await service.readRecords()).find((r) => r.kind === 'fact')
      if (fact === undefined) throw new Error('Missing saved fact')
      // Calibrate signing in a separate live registry, then reconstruct pristine admission.
      const frame = await service.signInstalled(fact.id)
      expect(frame, 'live signer calibration').toBeInstanceOf(Uint8Array)
      if (frame === null) throw new Error('Missing signed checkpoint')
      expect(sign).toHaveBeenCalled()
      expect(suite).toHaveBeenCalled()
      f = await f.reopen()
      const precreated = createCheckpointService({
        registry: f.registry,
        key,
        identity: f.identity,
      })
      const entry = entryCapability(f.device.groups)
      if (entry === null) throw new Error('Missing entry')
      const sourceG = vi.spyOn(entry, 'run')
      sign.mockClear()
      suite.mockClear()
      const declaration = f.registry.declareRestoredFromBackup()
      await expect(precreated.signInstalled(fact.id)).rejects.toMatchObject(held)
      await declaration
      const deviceEntry = deviceEntryCapability(f.device)
      if (deviceEntry === null) throw new Error('Missing device entry')
      const quarantine = deviceEntry.quarantineRestoredGroup.bind(deviceEntry)
      const between = deferred<void>()
      const release = deferred<void>()
      const pause = vi
        .spyOn(deviceEntry, 'quarantineRestoredGroup')
        .mockImplementation(async (input) => {
          if (input.groupID === key.groupID) {
            between.resolve()
            await release.promise
          }
          await quarantine(input)
        })
      const startup = f.registry.start()
      void startup.catch(() => {})
      try {
        await between.promise
        await expect(
          precreated.signInstalled(fact.id),
          'signer refuses between quarantined groups',
        ).rejects.toMatchObject(held)
      } finally {
        release.resolve()
        pause.mockRestore()
      }
      await expect(startup).rejects.toMatchObject(held)
      await expect(precreated.signInstalled(fact.id)).rejects.toMatchObject(held)
      expect(
        await precreated.compare(key, frame),
        'public verification stays available',
      ).toMatchObject({ kind: 'agreement' })
      expect(await precreated.exportCheckpoints(key, [fact.epoch])).toHaveLength(1)
      expect(sourceG, 'held signing never acquires source G').not.toHaveBeenCalled()
      expect(sign).not.toHaveBeenCalled()
      expect(suite).not.toHaveBeenCalled()
      expect(f.restoreCount(key.groupID)).toBe(0)
      f = await f.reopen()
      sign.mockClear()
      suite.mockClear()
      const reopened = createCheckpointService({ registry: f.registry, key, identity: f.identity })
      await expect(reopened.signInstalled(fact.id)).rejects.toMatchObject(held)
      expect(sign).not.toHaveBeenCalled()
      expect(suite).not.toHaveBeenCalled()
      expect(f.restoreCount(key.groupID)).toBe(0)
      await f.registry.declareRestoredFromBackup()
    } finally {
      await f.close()
    }
  })

  test('group restore hold applies after prior startup', async () => {
    const f = await cold()
    try {
      const key = { groupID: 'restore-source', incarnation: 1 }
      const access = await f.registry.access(key.groupID)
      const crypto = createGroupCrypto({ access })
      await crypto.exportSecret({ label: 'live', length: 16 })
      const gate = await f.registry.sourceWire(key)
      gate.assertInvocation()
      const service = createCheckpointService({ registry: f.registry, key, identity: f.identity })
      const fact = (await service.readRecords()).find((r) => r.kind === 'fact')
      if (fact === undefined) throw new Error('Missing fact')
      await service.signInstalled(fact.id)
      const life = await f.device.groups.load(key.groupID)
      if (life === null) throw new Error('Missing life')
      const mutationID = globalThis.crypto.randomUUID()
      await f.device.groups.transition(
        { groupID: key.groupID, mutationID, expected: life },
        async (stores) => {
          await stores.lifetime.save({
            ...life,
            revision: life.revision + 1,
            mutationID,
            restorePending: true,
          })
        },
      )
      expect((await f.device.load()).restoreWork).toBeNull()
      expect(() => gate.assertInvocation()).toThrow('restore-pending')
      for (const command of [
        () => crypto.exportSecret({ label: 'held', length: 16 }),
        () => service.signInstalled(fact.id),
        () => f.registry.access(key.groupID),
      ])
        await expect(async () => command()).rejects.toMatchObject(held)
    } finally {
      await f.close()
    }
  })

  test('quarantine preserves storage inspection and plaintext completion', async () => {
    const f = await restoreFixture(false)
    const { registry } = restoredRegistry(f)
    try {
      await expect(registry.start()).rejects.toMatchObject(held)
      const key = keys[0]
      const service = createCheckpointService({ registry, key: keys[2], identity: f.identity })
      expect(await service.readRecords()).not.toEqual([])
      await service.updateRecords({ put: [] })
      const port = f.device.groups.ports(key)
      expect(await port.outbox.events()).toHaveLength(3)
      for (const event of await port.outbox.events()) await port.outbox.ackEvent(event.id)
      const completion = createHandlerCompletion({ persistence: f.device.groups, key })
      const completed: Array<unknown> = []
      await completion.transact([f.pending.frame.id], async (tx, records) => {
        expect(records).toEqual([f.pending])
        tx.onCommit(() => {
          completed.push(records)
        })
      })
      expect(completed).toEqual([[f.pending]])
      expect(await f.capability().read(key.groupID, (reads) => reads.pendingFrames(1))).toEqual([])
      expect(f.open.mock.calls.length, 'at-rest codec remains active').toBeGreaterThan(0)
      expect(f.privateOpens()).toBe(0)
      expect(f.sourceRestore).not.toHaveBeenCalled()
      expect(f.network).not.toHaveBeenCalled()
      expect((await f.device.load()).restoreWork).toEqual(work)
    } finally {
      await registry.dispose()
    }
  })

  test('managed factory claims device use before private construction', async () => {
    const f = await cold()
    try {
      await createRegistryGroupMLS({
        registry: f.registry,
        key: { groupID: 'restore-source', incarnation: 1 },
        identity: f.identity,
        recovery: f.environment,
        target: { targetID: 'restore-target', topicID: 'restore-commits' },
        entrySlot: createLedgerEntrySlot(),
      })
      await expect(f.registry.declareRestoredFromBackup()).rejects.toBeInstanceOf(TypeError)
      expect((await f.device.load()).restoreWork).toBeNull()
    } finally {
      await f.close()
    }
  })

  test('quarantine preserves safety reports and public identity inspection', async () => {
    const f = await cold()
    try {
      const key = { groupID: 'restore-source', incarnation: 1 }
      const identity = (await f.device.groups.loadTrust(key.groupID))?.installed
      if (identity === undefined) throw new Error('Missing installed identity')
      const safety = f.safety()
      await f.registry.declareRestoredFromBackup()
      await expect(f.registry.start()).rejects.toMatchObject(held)
      expect(await safety.epochAuthenticator(key)).toEqual(identity)
      await safety.reportFork(key, {
        kind: 'epoch-authenticator',
        epoch: identity.epoch,
        local: identity.authenticator,
        remote: new Uint8Array(identity.authenticator.length).fill(123),
      })
      expect((await safety.status(key)).hold).toBe('fork-halted')
      expect(await safety.events(key)).not.toEqual([])
      expect(f.restoreCount(key.groupID)).toBe(0)
      expect((await f.device.load()).restoreWork?.stage).toBe('invalidate')
    } finally {
      await f.close()
    }
  })

  test('one restored device cannot quarantine another', async () => {
    let a = await cold()
    const b = await createGatedRegistryFixture({
      groupID: 'independent-device',
      setup: 'empty',
      mode: 'double',
    })
    const { FakeHub } = (await import(
      new URL('../../rpc/test/fixtures/fake-hub.ts', import.meta.url).href
    )) as { FakeHub: new () => LogHub }
    const { createHubMux } = (await import(
      new URL('../../rpc/src/hub-mux.ts', import.meta.url).href
    )) as {
      createHubMux(params: { hub: LogHub; localDID: string; sourceWire: SourceWireGate }): {
        publish(params: { topicID: string; payload: Uint8Array }): Promise<unknown>
        dispose(): Promise<void>
      }
    }
    let mux: ReturnType<typeof createHubMux> | undefined
    try {
      await a.registry.declareRestoredFromBackup()
      await expect(a.registry.start()).rejects.toMatchObject(held)
      await expect(
        b.registry.start(),
        'device B starts despite device A quarantine',
      ).resolves.toBeUndefined()
      const key = await b.registry.seed(await b.makeHandle(0), { packageUse: null })
      const access = await b.registry.access(key.groupID)
      const secret = await createGroupCrypto({ access }).exportSecret({
        label: 'device-B',
        length: 32,
      })
      expect(secret.secret).toHaveLength(32)
      const gate = await b.registry.sourceWire(key)
      const hub = new FakeHub()
      const transport = vi.spyOn(hub, 'publish')
      mux = createHubMux({ hub, localDID: b.identity.id, sourceWire: gate })
      expect(await mux.publish({ topicID: 'device-B', payload: secret.secret })).toHaveProperty(
        'sequenceID',
      )
      a = await a.reopen()
      await expect(a.registry.start()).rejects.toMatchObject(held)
      expect(await mux.publish({ topicID: 'device-B', payload: secret.secret })).toHaveProperty(
        'sequenceID',
      )
      expect(transport).toHaveBeenCalledTimes(2)
      expect(
        await createGroupCrypto({ access }).exportSecret({ label: 'device-B', length: 32 }),
      ).toEqual(secret)
    } finally {
      await mux?.dispose()
      await a.close()
      await b.close()
    }
  })
})
