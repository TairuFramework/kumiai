import { defer } from '@sozai/async'
import { afterEach, expect, test, vi } from 'vitest'

import { deviceEntryCapability } from '../src/device-entry-capability.js'
import { createMemoryPackageStores } from '../src/memory-package-stores.js'
import { GroupStateConflictError } from '../src/persistence-errors.js'
import { provisionDevicePackage } from './fixtures/device-packages.js'
import { registryFixtureSourceDiagnostics } from './fixtures/registry.js'
import { flushReady } from './fixtures/source-executor.js'
import { createWelcomeRestoreFixture, welcomeRestoreCleanup } from './fixtures/welcome-restore.js'

afterEach(() => vi.restoreAllMocks())

test('proven Welcome installation kicks cleanup without another startup call', async () => {
  const f = await createWelcomeRestoreFixture({ groupID: 'cleanup-install', mode: 'double' })
  const cleanup = vi.fn(async () => 'removed' as const)
  f.packages.cleanup = cleanup
  try {
    const pair = await f.prepareWelcomePair('ordinary')
    await f.registry.start()
    await flushReady()
    expect(cleanup).not.toHaveBeenCalled()
    const key = await f.registry.seed(pair.first.handle, { packageUse: pair.first.packageUse })
    await flushReady()
    await vi.waitFor(() =>
      expect(cleanup, 'proven install cleans both source aliases').toHaveBeenCalledTimes(2),
    )
    expect(cleanup.mock.calls[0]).toEqual([
      expect.objectContaining({ groupID: key.groupID, ref: pair.first.packageUse.ref }),
    ])
    await f.cleanupPass()
    expect((await f.inspectRows())['device-cleanup']?.size ?? 0).toBe(0)
  } finally {
    await f.close()
  }
})

test('cleanup adapter releases device ownership and disposal drains it outside owners', async () => {
  const f = await createWelcomeRestoreFixture({ groupID: 'cleanup-disposal', mode: 'double' })
  const release = defer<void>()
  let entered = false
  const cleanup = vi.fn(async () => {
    // Host callbacks may use independent device roots while the adapter is suspended.
    await f.device.load()
    entered = true
    await release.promise
    return 'removed' as const
  })
  f.packages.cleanup = cleanup
  let disposing: Promise<void> | undefined
  try {
    const pair = await f.prepareWelcomePair('ordinary')
    await f.registry.seed(pair.first.handle, { packageUse: pair.first.packageUse })
    await flushReady()
    expect(entered, 'cleanup starts outside the device owner').toBe(true)
    const revision = (await f.device.load()).revision
    const other = await provisionDevicePackage({
      device: f.device,
      identity: f.identity,
      options: f.environment.options,
      sourceID: pair.first.packageUse.sourceID,
      kind: 'ordinary',
    })
    expect(
      (await f.device.load()).revision,
      'fresh provisioning commits during the adapter pause',
    ).toBeGreaterThan(revision)
    expect(other.ref).not.toBe(pair.first.packageUse.ref)
    const stores = createMemoryPackageStores({
      device: f.device,
      sourceID: other.sourceID,
    })
    expect((await stores.ordinary.list(f.device.ownerDID)).map((row) => row.ref)).toContain(
      other.ref,
    )
    let disposed = false
    disposing = f.registry.dispose().then(() => {
      disposed = true
    })
    await flushReady()
    expect(disposed, 'disposal waits for the started adapter').toBe(false)
    release.resolve()
    await disposing
    expect(
      (await f.inspectRows())['device-cleanup']?.size,
      'disposed adapter cannot remove durable debt',
    ).toBe(2)
  } finally {
    release.resolve()
    await disposing
    await f.close()
  }
})

test('normal startup resumes debt while declared restore starts no cleanup or network', async () => {
  let f = await createWelcomeRestoreFixture({ groupID: 'cleanup-startup', mode: 'double' })
  try {
    const pair = await f.prepareWelcomePair('ordinary')
    f.cleanupResults(['retry'])
    await f.registry.seed(pair.first.handle, { packageUse: pair.first.packageUse })
    await flushReady()
    f = await f.reopen()
    const normal = vi.fn(async () => 'retry' as const)
    f.packages.cleanup = normal
    await f.registry.start()
    await flushReady()
    expect(normal, 'normal startup resumes device cleanup').toHaveBeenCalledTimes(2)
    f = await f.reopen()
    const forbidden = vi.fn(async () => 'removed' as const)
    f.packages.cleanup = forbidden
    const registry = f.registry
    const kicks = vi.spyOn(welcomeRestoreCleanup(f), 'kick')
    await registry.declareRestoredFromBackup()
    await expect(registry.start()).rejects.toMatchObject({ reason: 'restore-pending' })
    await flushReady()
    expect(kicks, 'RestoreWork starts no cleanup pass').not.toHaveBeenCalled()
    expect(forbidden, 'RestoreWork starts no device network').not.toHaveBeenCalled()
    expect((await f.inspectRows())['device-cleanup']?.size).toBe(2)
    f = await f.reopen()
    f.packages.cleanup = forbidden
    await expect(f.registry.start()).rejects.toMatchObject({ reason: 'restore-pending' })
    await flushReady()
    expect(forbidden).not.toHaveBeenCalled()
  } finally {
    await f.close()
  }
})

test('device network policy rechecks fail-stop between cleanup read and adapter invocation', async () => {
  let f = await createWelcomeRestoreFixture({ groupID: 'cleanup-policy', mode: 'double' })
  try {
    const pair = await f.prepareWelcomePair('ordinary')
    await f.registry.seed(pair.first.handle, { packageUse: pair.first.packageUse })
    f = await f.reopen()
    const cleanup = vi.fn(async () => 'removed' as const)
    f.packages.cleanup = cleanup
    const device = f.device
    const entry = deviceEntryCapability(device)
    if (entry === null) throw new Error('Missing device entry')
    const read = entry.read.bind(entry)
    const diagnostics = registryFixtureSourceDiagnostics(f)
    const fault = new GroupStateConflictError('Device cleanup fail-stop')
    let readReturned = false
    vi.spyOn(entry, 'read').mockImplementation(async (work) => {
      const value = await read(work)
      readReturned = true
      diagnostics.failStop(fault)
      return value
    })
    await f.registry.start()
    await flushReady()
    expect(readReturned, 'cleanup reached the post-read policy boundary').toBe(true)
    expect(cleanup, 'device policy refuses network after fail-stop').not.toHaveBeenCalled()
  } finally {
    await f.close()
  }
})

test('cleanup adapter invocation obeys the shared device declaration policy', async () => {
  let f = await createWelcomeRestoreFixture({ groupID: 'cleanup-declaration', mode: 'double' })
  try {
    const pair = await f.prepareWelcomePair('ordinary')
    await f.registry.seed(pair.first.handle, { packageUse: pair.first.packageUse })
    await f.cleanupPass()
    expect((await f.inspectRows())['device-cleanup']?.size).toBe(2)
    f = await f.reopen()
    const cleanup = vi.fn(async () => 'removed' as const)
    f.packages.cleanup = cleanup
    await f.registry.declareRestoredFromBackup()
    // Drive the production worker directly to test invocation admission independently of scheduling.
    await f.cleanupPass()
    expect(cleanup, 'shared device declaration refuses adapter network').not.toHaveBeenCalled()
    expect((await f.inspectRows())['device-cleanup']?.size).toBe(2)
  } finally {
    await f.close()
  }
})

test('unsupported cleanup keeps its residual until expiry without restoring a key', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  const f = await createWelcomeRestoreFixture({ groupID: 'cleanup-expiry', mode: 'double' })
  const cleanup = vi.fn(async () => 'unsupported' as const)
  f.packages.cleanup = cleanup
  try {
    const pair = await f.prepareWelcomePair('ordinary')
    await f.registry.seed(pair.first.handle, { packageUse: pair.first.packageUse })
    await f.cleanupPass()
    expect(cleanup).toHaveBeenCalledTimes(2)
    const entry = deviceEntryCapability(f.device)
    if (entry === null) throw new Error('Missing device entry')
    const rows = await entry.read((stores) => stores.cleanup.list())
    const row = rows[0]
    if (row === undefined) throw new Error('Missing unsupported cleanup residual')
    await vi.advanceTimersByTimeAsync(row.notAfter * 1000 - Date.now() - 1)
    expect((await entry.read((stores) => stores.cleanup.list())).map((value) => value.id)).toEqual([
      ...rows.map((value) => value.id),
    ])
    expect(cleanup).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    await f.cleanupPass()
    expect(await entry.read((stores) => stores.cleanup.list())).toEqual([])
    expect(cleanup, 'expiry needs no targeted-removal support').toHaveBeenCalledTimes(2)
    const source = f.packages.sources.find(
      (value) => value.sourceID === pair.first.packageUse.sourceID,
    )
    if (source === undefined) throw new Error('Missing source')
    expect(await source.bundles()).toEqual([])
    expect(await source.receipt(pair.first.packageUse.ref)).toEqual({ groupID: 'cleanup-expiry-A' })
  } finally {
    await f.close()
    vi.useRealTimers()
  }
})
