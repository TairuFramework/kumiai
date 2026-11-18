import { randomIdentity } from '@kokuin/token'
import {
  createKeyPackageBundle,
  encodeKeyPackage,
  encodePrivateKeyPackage,
  keyPackageRef,
} from '@kumiai/mls'
import type { KeyPackageRecord } from '@kumiai/mls-hub'
import { defer } from '@sozai/async'

import { retirementDomain } from '../../src/closing-preparation.js'
import { createDeviceCleanup } from '../../src/device-cleanup.js'
import { deviceEntryCapability } from '../../src/device-entry-capability.js'
import { validateDevicePackages } from '../../src/device-packages.js'
import { entryCapability } from '../../src/entry-capability.js'
import { createMemoryDevicePersistence } from '../../src/memory-device-persistence.js'
import { createMemoryPackageStores } from '../../src/memory-package-stores.js'
import { createMemoryTransaction } from '../../src/memory-transaction.js'
import { physicalRecordKey } from '../../src/persistence-codec.js'
import type {
  AtRestCodec,
  DevicePackageAdapters,
  DeviceStores,
  HubCleanupRow,
  MemoryTransaction,
} from '../../src/persistence-types.js'
import { deleteIncarnations } from '../../src/registry/retired.js'
import { createDeterministicAtRestCodec } from './at-rest.js'
import { createDevicePackages, provisionDevicePackage } from './device-packages.js'
import { createAsyncLocalOwnershipContext } from './ownership-context.js'
import { installSeed, makeStorageSeed } from './storage-seed.js'

export type CleanupReply = Awaited<ReturnType<DevicePackageAdapters['cleanup']>>

export async function deviceCleanupFixture() {
  const identity = randomIdentity()
  const providerID = 'device-cleanup-provider'
  const sourceID = 'ordinary-hub'
  const groupID = 'cleanup-source'
  const codec = createDeterministicAtRestCodec({ key: new Uint8Array(32).fill(71) })
  const codecWork = new Set<Promise<unknown>>()
  function track<TValue>(work: Promise<TValue>): Promise<TValue> {
    codecWork.add(work)
    void work.then(
      () => codecWork.delete(work),
      () => codecWork.delete(work),
    )
    return work
  }
  const atRest: AtRestCodec = {
    seal: (bytes, aad) => track(codec.seal(bytes, aad)),
    open: (bytes, aad) => track(codec.open(bytes, aad)),
  }
  const db = createMemoryTransaction({ rows: {} })
  const deviceParams = {
    db,
    atRest,
    providerID,
    ownerDID: identity.id,
    ownershipContext: createAsyncLocalOwnershipContext(),
  }
  const persistence = createMemoryDevicePersistence(deviceParams)
  const seed = await makeStorageSeed({ id: groupID, incarnation: 1, epoch: 2, mode: 'double' })
  await installSeed(persistence.groups, seed, 'cleanup-source-install')
  const packageUse = await provisionDevicePackage({
    device: persistence,
    identity,
    sourceID,
    kind: 'ordinary',
  })
  const freshBundle = await createKeyPackageBundle({ identity })
  const freshPackage: KeyPackageRecord = {
    kind: 'ordinary',
    ref: await keyPackageRef({ keyPackage: freshBundle.publicPackage }),
    keyPackage: encodeKeyPackage(freshBundle.publicPackage),
    privatePackage: encodePrivateKeyPackage(freshBundle.privatePackage),
    notAfter: Number(freshBundle.publicPackage.leafNode.lifetime.notAfter),
  }
  const debt: HubCleanupRow = {
    ...packageUse,
    id: 'ordinary-cleanup',
    ownerDID: identity.id,
    groupID,
    notAfter: Math.floor(Date.now() / 1000) + 3600,
  }
  async function write(work: (stores: DeviceStores<MemoryTransaction>) => Promise<void>) {
    await persistence.transition(
      {
        mutationID: crypto.randomUUID(),
        expectedRevision: (await persistence.load()).revision,
        group: null,
      },
      work,
    )
  }
  await write(async (stores) => {
    await stores.ordinary(sourceID).consume(debt.ref, groupID)
    await stores.cleanup.put(debt)
  })
  const capability = deviceEntryCapability(persistence)
  if (capability === null) throw new Error('Missing device Read')
  const rows = () => capability.read((stores) => stores.cleanup.list())
  const calls: Array<HubCleanupRow> = []
  let active = 0
  let maxActive = 0
  let admissionError: Error | undefined
  let admissionCalls = 0
  let adapter: (row: HubCleanupRow) => Promise<CleanupReply> = async () => 'retry'
  const workers: Array<ReturnType<typeof createDeviceCleanup>> = []
  const controllers: Array<AbortController> = []
  function worker(device = persistence) {
    const controller = new AbortController()
    const workerCalls: Array<HubCleanupRow> = []
    controllers.push(controller)
    const packages = validateDevicePackages(device, {
      ...createDevicePackages(device, [{ sourceID, kind: 'ordinary' }]),
      async cleanup(row) {
        calls.push(structuredClone(row))
        workerCalls.push(structuredClone(row))
        active++
        maxActive = Math.max(maxActive, active)
        try {
          return await adapter(row)
        } finally {
          active--
        }
      },
    })
    const service = createDeviceCleanup({
      persistence: device,
      packages,
      signal: controller.signal,
      assertDeviceNetwork() {
        admissionCalls++
        if (admissionError !== undefined) throw admissionError
      },
    })
    workers.push(service)
    return { ...service, controller, calls: workerCalls }
  }
  // Drain runnable codecs and continuations, never paused adapters or queued roots.
  async function flushReady(): Promise<void> {
    for (;;) {
      await new Promise<void>((resolve) => setImmediate(resolve))
      const pending = [...codecWork]
      if (pending.length === 0) return
      await Promise.all(pending)
    }
  }
  function pause() {
    const entered = defer<void>()
    const reply = defer<CleanupReply>()
    let returned = false
    adapter = async () => {
      entered.resolve()
      try {
        return await reply.promise
      } finally {
        returned = true
      }
    }
    return {
      entered: entered.promise,
      release: (result: CleanupReply = 'removed') => reply.resolve(result),
      reject: (error: unknown) => reply.reject(error),
      get returned() {
        return returned
      },
    }
  }
  return {
    db,
    persistence,
    debt,
    seed,
    sourceID,
    freshRef: freshPackage.ref,
    calls,
    rows,
    write,
    worker,
    pause,
    flushReady,
    get maxActive() {
      return maxActive
    },
    get admissionCalls() {
      return admissionCalls
    },
    refuse(error?: Error) {
      admissionError = error
    },
    reply(next: (row: HubCleanupRow) => Promise<CleanupReply>) {
      adapter = next
    },
    alias: () => createMemoryDevicePersistence(deviceParams),
    reconstruct() {
      return createMemoryDevicePersistence({
        ...deviceParams,
        db: createMemoryTransaction({ rows: db.snapshot() }),
        ownershipContext: createAsyncLocalOwnershipContext(),
      })
    },
    async retire() {
      const entry = entryCapability(persistence.groups)
      if (entry === null) throw new Error('Missing group entry')
      const mutationID = crypto.randomUUID()
      await entry.run(
        { groupID, mutationID },
        async (reads, closing) => {
          const previous = await reads.lifetime()
          if (previous === null) throw new Error('Missing source lifetime')
          const lifetime = {
            ...previous,
            revision: previous.revision + 1,
            mutationID,
            activeIncarnation: null,
          }
          return closing.freeze({
            source: seed.key,
            reason: 'delete',
            prepared: { expected: previous, value: lifetime },
            domain: await retirementDomain(reads, lifetime),
          })
        },
        (stores, lifetime) => deleteIncarnations(stores, seed.key, lifetime),
      )
    },
    async provision() {
      await createMemoryPackageStores({ device: persistence, sourceID }).ordinary.put({
        ownerDID: persistence.ownerDID,
        record: freshPackage,
      })
    },
    hasCanonicalPackage(ref: string) {
      return db.snapshot()['device-package']?.has(
        physicalRecordKey({
          groupID: persistence.ownerDID,
          incarnation: null,
          namespace: 'device-package',
          recordID: JSON.stringify(['ordinary', ref]),
        }),
      )
    },
    async receipt() {
      return await capability.read((stores) => stores.ordinary(sourceID).receipt(debt.ref))
    },
    async close() {
      for (const controller of controllers) controller.abort()
      await Promise.all(workers.map((service) => service.stop()))
    },
  }
}
