import { nobleCrypto } from '@kokuin/crypto'
import { createNobleCryptoProvider } from '@kumiai/mls'
import type { LogHub, SourceWireGate } from '@kumiai/rpc'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { createCheckpointPort, createCheckpointService } from '../src/checkpoint.js'
import { createGroupCrypto } from '../src/crypto.js'
import { deviceEntryCapability } from '../src/device-entry-capability.js'
import { entryCapability } from '../src/entry-capability.js'
import { createHandlerCompletion } from '../src/handler-completion.js'
import { memoryGroupOwnerQueues } from '../src/memory-group-persistence.js'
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

  test('delayed completion cannot publish debt after declaration commits', async () => {
    const f = await restoreFixture(false, undefined, false)
    const { registry } = restoredRegistry(f)
    const storage = registrySafety(registry)
    if (storage === null) throw new Error('Missing storage authority')
    const captured = deferred<void>()
    const release = deferred<void>()
    const load = f.device.load.bind(f.device)
    const spy = vi.spyOn(f.device, 'load').mockImplementationOnce(async () => {
      const record = await load()
      expect(record.restoreWork).toBeNull()
      captured.resolve()
      await release.promise
      return record
    })
    const completion = storage.settleAppPublications('restore-A')
    try {
      await captured.promise
      await registry.declareRestoredFromBackup()
      release.resolve()
      await completion
      await expect(registry.start()).rejects.toMatchObject(held)
      const work = (await f.device.load()).restoreWork
      if (work === null) throw new Error('Missing declared work')
      for (const key of keys) {
        const view = await f.view(key)
        expect(view.entries).toEqual([])
        expect(
          view.events.filter((event) => event.kind === 'published'),
          'declaration prevents published events',
        ).toEqual([])
        expect(
          view.events.filter((event) => event.kind === 'failed'),
          'both debt classes retain original data',
        ).toEqual(
          [7, 9].map((seq) => ({
            ...key,
            id: JSON.stringify(['database-restored', work.id, key.groupID, key.incarnation, seq]),
            kind: 'failed',
            reason: 'database-restored',
            entry: { ...savedEntry(key.incarnation, seq), status: 'failed' },
          })),
        )
      }
      const completionPort = createHandlerCompletion({ persistence: f.device.groups, key: keys[0] })
      await completionPort.transact([f.pending.frame.id], async (_tx, records) => {
        expect(records).toEqual([f.pending])
      })
      expect(await f.capability().read('restore-A', (reads) => reads.pendingFrames(1))).toEqual([])
      expect(f.privateOpens()).toBe(0)
    } finally {
      release.resolve()
      spy.mockRestore()
      await completion
      await registry.dispose()
    }
  })

  test('queued certified finalisation revalidates declaration inside its transaction', async () => {
    const f = await restoreFixture(false, undefined, false)
    const { registry } = restoredRegistry(f)
    const key = keys[1]
    const captured = deferred<void>()
    const releaseList = deferred<void>()
    const list = f.device.groups.list.bind(f.device.groups)
    vi.spyOn(f.device.groups, 'list').mockImplementationOnce(async () => {
      const lifetimes = await list()
      captured.resolve()
      await releaseList.promise
      return lifetimes
    })
    const declaring = registry.declareRestoredFromBackup()
    await captured.promise
    const entry = f.capability()
    const entered = deferred<void>()
    const release = deferred<void>()
    const blocker = entry.read(key.groupID, async () => {
      entered.resolve()
      await release.promise
    })
    await entered.promise
    const finalise = entry.finaliseCertifiedApp(key, 7).then(
      () => undefined,
      (error: unknown) => error,
    )
    try {
      releaseList.resolve()
      await declaring
      release.resolve()
      await blocker
      const result = await finalise
      expect(result, 'queued finaliser refuses declared device').toMatchObject(held)
      expect((await f.view(key)).events.filter((event) => event.kind === 'published')).toEqual([])
      await expect(registry.start()).rejects.toMatchObject(held)
      expect((await f.view(key)).events.filter((event) => event.kind === 'failed')).toHaveLength(2)
    } finally {
      releaseList.resolve()
      release.resolve()
      await blocker
      await finalise
      await declaring
      await registry.dispose()
    }
  })

  test('declaration during finaliser effects rolls back before submission', async () => {
    const entered = deferred<void>()
    const release = deferred<void>()
    const hooks: Array<string> = []
    const f = await restoreFixture(
      false,
      {
        async outbox(tx, event) {
          if (event.kind !== 'published') return
          tx.onCommit(() => {
            hooks.push('commit')
          })
          tx.onRollback(() => {
            hooks.push('rollback')
          })
          entered.resolve()
          await release.promise
        },
      },
      false,
    )
    const { registry } = restoredRegistry(f)
    const finalise = f
      .capability()
      .finaliseCertifiedApp(keys[1], 7)
      .then(
        () => undefined,
        (error: unknown) => error,
      )
    let declaring: Promise<void> | undefined
    try {
      await entered.promise
      declaring = registry.declareRestoredFromBackup()
      release.resolve()
      expect(await finalise).toMatchObject(held)
      await declaring
      expect(hooks, 'aborted finalisation settles rollback hooks only').toEqual(['rollback'])
      expect((await f.view(keys[1])).events.filter((event) => event.kind === 'published')).toEqual(
        [],
      )
      await expect(registry.start()).rejects.toMatchObject(held)
      const failed = (await f.view(keys[1])).events.filter((event) => event.kind === 'failed')
      expect(failed.map((event) => event.entry.data)).toEqual([
        savedEntry(2, 7).data,
        savedEntry(2, 9).data,
      ])
    } finally {
      release.resolve()
      await finalise
      await declaring
      await registry.dispose()
    }
  })

  test('finaliser outcome drainage revalidates declaration before submission', async () => {
    const f = await restoreFixture(false, undefined, false)
    const { registry } = restoredRegistry(f)
    const owners = memoryGroupOwnerQueues(f.db)
    if (owners === undefined) throw new Error('Missing owners')
    const entered = deferred<void>()
    const release = deferred<void>()
    const run = owners.run
    owners.run = (kind, scopes, body, options) =>
      run(
        kind,
        scopes,
        async (entry) => {
          if (kind === 'transition' && scopes.groupID === 'restore-A') {
            const enter = entry.enter.bind(entry)
            entry.enter = async (phase) => {
              await enter(phase)
              if (phase === 'outcome') {
                entered.resolve()
                await release.promise
              }
            }
          }
          return body(entry)
        },
        options,
      )
    const finalise = f
      .capability()
      .finaliseCertifiedApp(keys[1], 7)
      .then(
        () => undefined,
        (error: unknown) => error,
      )
    let declaring: Promise<void> | undefined
    try {
      await entered.promise
      declaring = registry.declareRestoredFromBackup()
      release.resolve()
      expect(await finalise, 'outcome drainage cannot submit stale finalisation').toMatchObject(
        held,
      )
      await declaring
      expect((await f.view(keys[1])).events.filter((event) => event.kind === 'published')).toEqual(
        [],
      )
      await expect(registry.start()).rejects.toMatchObject(held)
      expect(
        (await f.view(keys[1])).events.filter((event) => event.kind === 'failed'),
      ).toHaveLength(2)
    } finally {
      release.resolve()
      await finalise
      await declaring
      owners.run = run
      await registry.dispose()
    }
  })

  test('startup waiting for declaration cannot outlive disposal', async () => {
    const f = await restoreFixture(false, undefined, false)
    const { registry } = restoredRegistry(f)
    const captured = deferred<void>()
    const releaseDeclaration = deferred<void>()
    const releaseQuarantine = deferred<void>()
    const load = f.device.load.bind(f.device)
    vi.spyOn(f.device, 'load').mockImplementationOnce(async () => {
      const record = await load()
      captured.resolve()
      await releaseDeclaration.promise
      return record
    })
    const entry = deviceEntryCapability(f.device)
    if (entry === null) throw new Error('Missing device capability')
    const quarantine = entry.quarantineRestoredGroup.bind(entry)
    const worker = vi
      .spyOn(entry, 'quarantineRestoredGroup')
      .mockImplementation(async (request) => {
        await releaseQuarantine.promise
        return quarantine(request)
      })
    const declaring = registry.declareRestoredFromBackup()
    await captured.promise
    const starting = registry.start().then(
      () => undefined,
      (error: unknown) => error,
    )
    let disposed = false
    const disposing = registry.dispose().then(() => {
      disposed = true
    })
    try {
      await flushReady()
      expect(disposed, 'disposal drains outstanding declaration').toBe(false)
      releaseDeclaration.resolve()
      await declaring
      await flushReady()
      expect(worker, 'disposed registry must not begin quarantine').not.toHaveBeenCalled()
      expect(await starting).toMatchObject({ name: 'DisplacedGroupHandleError' })
      await disposing
      expect(disposed).toBe(true)
      await flushReady()
      expect(worker).not.toHaveBeenCalled()
    } finally {
      releaseDeclaration.resolve()
      releaseQuarantine.resolve()
      await Promise.allSettled([declaring, starting, disposing])
    }
  })

  test('failed declaration keeps replacement startup closed and permits re-declaration', async () => {
    const f = await restoreFixture(false, undefined, false)
    const first = restoredRegistry(f).registry
    const fault = new Error('Restore declaration storage unavailable')
    vi.spyOn(f.device, 'transition').mockRejectedValueOnce(fault)
    await expect(first.declareRestoredFromBackup()).rejects.toThrow()
    expect((await f.device.load()).restoreWork).toBeNull()
    await first.dispose()
    const second = restoredRegistry(f).registry
    try {
      await expect(
        second.start(),
        'failed declaration never starts replacement finalisers',
      ).rejects.toMatchObject(held)
      await second.declareRestoredFromBackup()
      await expect(second.start()).rejects.toMatchObject(held)
      for (const key of keys) {
        const view = await f.view(key)
        expect(view.entries).toEqual([])
        expect(view.events.filter((event) => event.kind === 'failed')).toHaveLength(2)
        expect(view.events.filter((event) => event.kind === 'published')).toEqual([])
      }
      expect(f.sourceRestore).not.toHaveBeenCalled()
    } finally {
      await second.dispose()
    }
  })

  test('failed declaration tells the host to re-declare after process restart', async () => {
    const f = await restoreFixture(false, undefined, false)
    const first = restoredRegistry(f).registry
    const fault = new Error('Restore declaration storage unavailable')
    vi.spyOn(f.device, 'transition').mockRejectedValueOnce(fault)
    try {
      await expect(first.declareRestoredFromBackup()).rejects.toMatchObject({
        name: 'BackupRestoreDeclarationError',
        cause: fault,
        message: expect.stringContaining('including after reopening or restarting'),
      })
      expect((await f.device.load()).restoreWork).toBeNull()
    } finally {
      await first.dispose()
    }
    // A fresh coordinator has no process-local declaration policy.
    f.reopen()
    const second = restoredRegistry(f).registry
    try {
      await second.declareRestoredFromBackup()
      await expect(second.start()).rejects.toMatchObject(held)
      for (const key of keys) {
        const view = await f.view(key)
        expect(view.entries).toEqual([])
        expect(view.events.filter((event) => event.kind === 'failed')).toHaveLength(2)
        expect(view.events.filter((event) => event.kind === 'published')).toEqual([])
      }
      expect(f.sourceRestore).not.toHaveBeenCalled()
    } finally {
      await second.dispose()
    }
  })

  test('registry replacement cannot reopen declared finalisation policy', async () => {
    const f = await restoreFixture(false, undefined, false)
    const first = restoredRegistry(f).registry
    await first.declareRestoredFromBackup()
    await first.dispose()
    const second = restoredRegistry(f).registry
    try {
      await expect(
        f.capability().finaliseCertifiedApp(keys[1], 7),
        'replacement keeps the device declaration authoritative',
      ).rejects.toMatchObject(held)
      expect((await f.view(keys[1])).events.filter((event) => event.kind === 'published')).toEqual(
        [],
      )
      await expect(second.start()).rejects.toMatchObject(held)
      expect(
        (await f.view(keys[1])).events.filter((event) => event.kind === 'failed'),
      ).toHaveLength(2)
    } finally {
      await second.dispose()
    }
  })

  test.each([1, 2])('disposal revalidates startup after device read %s', async (pauseAt) => {
    const f = await restoreFixture(false)
    const { registry } = restoredRegistry(f)
    const entered = deferred<void>()
    const release = deferred<void>()
    const load = f.device.load.bind(f.device)
    let reads = 0
    vi.spyOn(f.device, 'load').mockImplementation(async () => {
      const record = await load()
      if (++reads === pauseAt) {
        entered.resolve()
        await release.promise
      }
      return record
    })
    const entry = deviceEntryCapability(f.device)
    if (entry === null) throw new Error('Missing device capability')
    const worker = vi.spyOn(entry, 'quarantineRestoredGroup')
    const starting = registry.start().then(
      () => undefined,
      (error: unknown) => error,
    )
    try {
      await entered.promise
      let disposed = false
      const disposing = registry.dispose().then(() => {
        disposed = true
      })
      await flushReady()
      expect(disposed).toBe(false)
      release.resolve()
      await disposing
      expect(
        worker,
        'disposed startup does not submit quarantine after a stale device read',
      ).not.toHaveBeenCalled()
      expect(await starting).toMatchObject({ name: 'DisplacedGroupHandleError' })
    } finally {
      release.resolve()
      await starting
      await registry.dispose()
    }
  })

  test('disposal drains started quarantine and prevents further groups', async () => {
    const f = await restoreFixture(false)
    const { registry } = restoredRegistry(f)
    const entry = deviceEntryCapability(f.device)
    if (entry === null) throw new Error('Missing device capability')
    const quarantine = entry.quarantineRestoredGroup.bind(entry)
    const entered = deferred<void>()
    const release = deferred<void>()
    const worker = vi
      .spyOn(entry, 'quarantineRestoredGroup')
      .mockImplementation(async (request) => {
        entered.resolve()
        await release.promise
        return quarantine(request)
      })
    const starting = registry.start().then(
      () => undefined,
      (error: unknown) => error,
    )
    try {
      await entered.promise
      let disposed = false
      const disposing = registry.dispose().then(() => {
        disposed = true
      })
      await flushReady()
      expect(disposed, 'disposal waits for running quarantine').toBe(false)
      release.resolve()
      await disposing
      expect(await starting).toMatchObject({ name: 'DisplacedGroupHandleError' })
      expect(worker, 'disposal prevents the next quarantined group').toHaveBeenCalledTimes(1)
    } finally {
      release.resolve()
      await starting
      await registry.dispose()
    }
  })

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
