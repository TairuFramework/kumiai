import { createFullIdentity, type OwnIdentity, randomIdentity } from '@kokuin/token'
import type { LogHub } from '@kumiai/hub-tunnel'
import {
  commitInvite,
  createInvite,
  createKeyPackageBundle,
  decodeClientState,
  encodeClientState,
  encodeKeyPackage,
  encodePrivateKeyPackage,
  GroupRestoreError as InvalidCandidateError,
  keyPackageRef,
  restoreGroup,
} from '@kumiai/mls'
import type { KeyPackageRecord } from '@kumiai/mls-hub'
import {
  type AdoptionExpected,
  type AdoptionWrite,
  asLogPosition,
  bindDurableClock,
  type ControlSlot,
  commitTopic,
  controlBatch,
  digestAppliedCommit,
  encodeCommitFrame,
  encodeHandshakeFrame,
  type GroupMLS,
  HANDSHAKE_KIND,
  type Operation,
  type OwnOccurrence,
  type StoredRejoinRecord,
} from '@kumiai/rpc'
import type { CommitOnceEvidence, StorageTestPorts } from '@kumiai/rpc-conformance'
import { createMemorySourceWire } from '@kumiai/rpc-conformance'
import { toB64U } from '@sozai/codec'
import { expect, vi } from 'vitest'

import { decodeAutoRotationCandidate } from '../../src/auto-rotation.js'
import { prepareCheckpointInstallationFromTrust } from '../../src/checkpoint-capture.js'
import { createControlAdoptionPort } from '../../src/control-adoption.js'
import { createControlBuildPort, createPersistenceBuildSaver } from '../../src/control-build.js'
import { decodeControlJournal } from '../../src/control-journal.js'
import { createControlValidationPort } from '../../src/control-validation.js'
import { createGroupCrypto } from '../../src/crypto.js'
import { groupDurableVersion } from '../../src/durable-clock.js'
import { type EntryCapability, entryCapability } from '../../src/entry-capability.js'
import { createHandlerCompletion } from '../../src/handler-completion.js'
import { memoryGroupOwnerQueues } from '../../src/memory-group-persistence.js'
import {
  assertMemoryWrite,
  createGroupStateStores,
  createMemoryPrepareTransaction,
  memoryTransactionEntry,
  memoryTransactionFailureSignal,
} from '../../src/memory-group-state.js'
import { groupOwnerKey, sameStoredValue } from '../../src/memory-incarnation-stores.js'
import * as packageReads from '../../src/memory-package-stores.js'
import { createGroupMLS, createLedgerEntrySlot } from '../../src/mls.js'
import { type OwnerEntry, ownerEntryFailureSignal } from '../../src/owner-queue.js'
import {
  decodeStoredValue,
  encodeStoredValue,
  physicalRecordKey,
  recordAAD,
} from '../../src/persistence-codec.js'
import type { GroupStateConflictError } from '../../src/persistence-errors.js'
import type {
  DevicePackageAdapters,
  DevicePersistence,
  DeviceStores,
  GroupKey,
  GroupPersistence,
  GroupStateRecord,
  MemoryStoreRows,
  MemoryTransaction,
  OwnershipContextPort,
  PendingCommitFault,
  PersistenceFixture,
  RawStoredRecord,
  TransactionalGroupEffects,
} from '../../src/persistence-types.js'
import { registryOptions } from '../../src/registry/validation.js'
import { createRegistryGroupMLS } from '../../src/registry-group-mls.js'
import { deferred } from '../../src/runtime.js'
import {
  createIncarnationStores,
  createMemoryDevicePersistence,
  createMemoryPackageStores,
  createMemoryTransaction,
  gateRegistryMaintenance,
  memoryFaults,
} from '../../src/testing.js'
import { createDeterministicAtRestCodec } from './at-rest.js'
import { createDevicePackages } from './device-packages.js'
import { createAsyncLocalOwnershipContext, openedDeliveryContext } from './ownership-context.js'
import { createTestCompletion, testGroupMLSDependencies } from './real-group.js'
import { createFixtureRegistry } from './registry-restoration.js'
import { requireValue } from './require-value.js'
import { createSealedControlAccess } from './sealed-control-access.js'
import {
  buildSealedMemoryOperation,
  memoryModel,
  restoreMemoryControlHandle,
  restoreMemoryControlSource,
  sealedMemoryValidation,
} from './sealed-memory-mls.js'
import {
  installSeed,
  makeStorageSeed,
  nextChange,
  type StorageSeed,
  storageTranscript,
} from './storage-seed.js'
import { createVersionedGroupPeerWithControlWalk as createGroupPeerWithControlWalk } from './versioned-peer.js'

const sideNamespace = 'host-side'
const transactionErrorObservers = new WeakMap<
  GroupPersistence<MemoryTransaction>,
  Set<(error: unknown) => void>
>()

export function observeStorageTransactionErrors(
  groups: GroupPersistence<MemoryTransaction>,
  observe: (error: unknown) => void,
): () => void {
  const observers = transactionErrorObservers.get(groups)
  if (observers === undefined) throw new Error('Unknown storage fixture')
  observers.add(observe)
  return () => observers.delete(observe)
}

const markerNamespaces = new Set(['group-owner', 'device-owner'])
const payloadNamespaces = new Set([
  'lifetime',
  'trust',
  'checkpoints',
  'state',
  'control',
  'recovery-request',
  'anchor',
  'pending',
  'poison',
  'cursor',
  'outbox',
  'meta',
  'device',
  'device-package',
  'device-last-resort',
  'device-receipt',
  'device-cleanup',
  'device-restore',
])

export async function writeSideRow(
  tx: MemoryTransaction,
  key: string,
  bytes: Uint8Array,
): Promise<void> {
  assertMemoryWrite(tx, 'side')
  const rows = tx.rows[sideNamespace]
  if (rows === undefined) throw new Error('Missing transaction side-row namespace')
  rows.set(key, bytes.slice())
}

function address(namespace: string, key: string): Omit<RawStoredRecord, 'bytes'> {
  const value: unknown = JSON.parse(key)
  if (
    !Array.isArray(value) ||
    value.length !== 3 ||
    typeof value[0] !== 'string' ||
    (value[1] !== null && !Number.isSafeInteger(value[1])) ||
    typeof value[2] !== 'string'
  ) {
    throw new Error('Invalid physical record address')
  }
  return { namespace, key, groupID: value[0], incarnation: value[1], recordID: value[2] }
}

type WorkFaultPoint = 'pending' | 'after-first-write' | 'before-commit' | 'commit-then-reject'
type WorkFaultControl = Pick<PendingCommitFault, 'rejected' | 'finish'>
type ArmedWorkFault = {
  point: WorkFaultPoint
  mutation: ReturnType<typeof deferred<string>>
  rejected: ReturnType<typeof deferred<void>>
  backend: ReturnType<typeof deferred<PendingCommitFault>>
}
type RegistryStoragePorts = {
  prepareInstallationCheckpoint: typeof prepareCheckpointInstallationFromTrust
  readConfirmedTranscriptHash(state: Uint8Array | null): Promise<Uint8Array>
  device: DevicePersistence<MemoryTransaction>
  packages: DevicePackageAdapters
  completion(key: {
    groupID: string
    incarnation: number
  }): ReturnType<typeof createHandlerCompletion<MemoryTransaction>>
  packageStores(sourceID: string): ReturnType<typeof createMemoryPackageStores>
}
export type RegistryStorageFixture = Omit<
  PersistenceFixture<RegistryStoragePorts>,
  'entry' | 'onPhase'
> & {
  onPhase(
    phase: Parameters<PersistenceFixture<RegistryStoragePorts>['onPhase']>[0] | 'retry' | 'outcome',
    fn: () => Promise<void> | void,
  ): void
  failStop(error: GroupStateConflictError): void
  transactionCount(): number
  seedClonedRecoveryRequest(record: StoredRejoinRecord, slot: string): Promise<void>
  pauseBarrier(): { started: Promise<void>; release(): void }
  entry(): EntryCapability<MemoryTransaction>
  observeCodec(fn: (kind: 'open' | 'seal', namespace: string, bytes: Uint8Array) => void): void
  armNextWorkFault(
    point: 'pending',
  ): WorkFaultControl & { mutationID: Promise<string>; disarm(): void }
  armNextWorkFault(point: Exclude<WorkFaultPoint, 'pending'>): {
    mutationID: Promise<string>
    disarm(): void
  }
  armWorkFault(mutationID: string, point: 'pending'): WorkFaultControl
  armWorkFault(mutationID: string, point: Exclude<WorkFaultPoint, 'pending'>): void
  holdProof(mutationID: string): { started: Promise<void>; release(): void }
  mutateState(
    key: GroupKey,
    fn: (value: GroupStateRecord & { deleted: false }) => GroupStateRecord,
  ): Promise<void>
  mutateMetadata(
    key: { groupID: string; incarnation: number },
    fn: (value: unknown) => unknown,
  ): Promise<void>
}

export async function createStorageFixture(params: {
  id: string
  mode: 'real-mls' | 'double'
  effects?: TransactionalGroupEffects<MemoryTransaction>
  ownershipContext?: OwnershipContextPort
  seed?: StorageSeed
  identity?: OwnIdentity
  setup?: 'empty' | 'seeded'
  rows?: MemoryStoreRows
}): Promise<RegistryStorageFixture> {
  const identity = params.identity ?? randomIdentity()
  const ownerDID = identity.id
  const providerID = 'storage-provider'
  const codec = createDeterministicAtRestCodec({ key: new Uint8Array(32).fill(98) })
  type Phase =
    | Parameters<PersistenceFixture<StorageTestPorts<MemoryTransaction>>['onPhase']>[0]
    | 'retry'
    | 'outcome'
  type Latch = { reached(): void; wait: Promise<void>; release(): void }
  let sealLatch: Latch | undefined
  let openLatch: Latch | undefined
  let sealFailure: Error | undefined
  let openFailure: Error | undefined
  let codecProbe: ((phase: string) => Promise<void>) | undefined
  let codecObserver:
    | ((kind: 'open' | 'seal', namespace: string, bytes: Uint8Array) => void)
    | undefined
  let retry = false
  const phaseCallbacks = new Map<Phase, () => Promise<void> | void>()
  const held = new Set<Latch>()
  function clearInstrumentation(): void {
    sealLatch = undefined
    openLatch = undefined
    sealFailure = undefined
    openFailure = undefined
    codecProbe = undefined
    codecObserver = undefined
    phaseCallbacks.clear()
  }
  async function codecCall(kind: 'seal' | 'open', bytes: Uint8Array, aad: Uint8Array) {
    codecObserver?.(
      kind,
      (JSON.parse(new TextDecoder().decode(aad)) as Array<string>)[3] as string,
      bytes.slice(),
    )
    const probe = codecProbe
    codecProbe = undefined
    const latch = kind === 'seal' ? sealLatch : openLatch
    const error = kind === 'seal' ? sealFailure : openFailure
    if (kind === 'seal') {
      sealLatch = undefined
      sealFailure = undefined
    } else {
      openLatch = undefined
      openFailure = undefined
    }
    if (probe !== undefined) await probe(memoryGroupOwnerQueues(db)?.current()?.phase ?? 'released')
    if (latch !== undefined) {
      held.add(latch)
      latch.reached()
      await latch.wait
      held.delete(latch)
    }
    if (error !== undefined) throw error
    return await codec[kind](bytes, aad)
  }
  const atRest = {
    open: (bytes: Uint8Array, aad: Uint8Array) => codecCall('open', bytes, aad),
    seal: (bytes: Uint8Array, aad: Uint8Array) => codecCall('seal', bytes, aad),
  }
  let db = createMemoryTransaction({ rows: params.rows ?? { [sideNamespace]: new Map() } })
  let closed = false
  let fakeTime = false
  const pending = new Set<{
    fault: PendingCommitFault
    rejected: boolean
    completed: Promise<void>
    done(): void
  }>()
  function trackPendingFault(fault: PendingCommitFault): PendingCommitFault {
    const { promise, resolve } = Promise.withResolvers<void>()
    const owner = { fault, rejected: false, completed: promise, done: resolve }
    pending.add(owner)
    void fault.rejected.then(() => {
      owner.rejected = true
    })
    return {
      ...fault,
      async finish(outcome) {
        await fault.finish(outcome)
        owner.done()
        pending.delete(owner)
      },
    }
  }
  let nextWorkFault: ArmedWorkFault | undefined
  const workFaults = new Map<string, ArmedWorkFault>()
  const proofHolds = new Map<
    string,
    { started: ReturnType<typeof deferred<void>>; released: ReturnType<typeof deferred<void>> }
  >()
  function arm(point: WorkFaultPoint): ArmedWorkFault {
    return {
      point,
      mutation: deferred<string>(),
      rejected: deferred<void>(),
      backend: deferred<PendingCommitFault>(),
    }
  }
  function pendingControl(armed: ArmedWorkFault): WorkFaultControl {
    return {
      rejected: armed.rejected.promise,
      async finish(outcome) {
        await (await armed.backend.promise).finish(outcome)
      },
    }
  }
  let readDevice!: <T>(fn: (stores: DeviceStores<MemoryTransaction>) => Promise<T>) => Promise<T>
  const instrumented = new WeakSet<object>()
  const activeEntries = new Map<string, OwnerEntry>()
  let registeredGroups!: GroupPersistence<MemoryTransaction>
  function instrumentOwners(database: typeof db): void {
    const owners = memoryGroupOwnerQueues(database)
    if (owners === undefined || instrumented.has(owners)) return
    instrumented.add(owners)
    const run = owners.run
    owners.run = (kind, scopes, body, options) => {
      const callbacks =
        kind === 'read' ? new Map<Phase, () => Promise<void> | void>() : new Map(phaseCallbacks)
      const retrying = kind !== 'read' && retry
      if (kind !== 'read') {
        phaseCallbacks.clear()
        retry = false
      }
      let hookResult: Promise<{ error: unknown } | undefined> = Promise.resolve(undefined)
      return run(
        kind,
        scopes,
        async (entry) => {
          if (entry.scopes.groupID !== null) activeEntries.set(entry.scopes.groupID, entry)
          let mutationID = entry.mutationID
          if (kind !== 'read' && mutationID !== null && nextWorkFault !== undefined) {
            if (workFaults.has(mutationID)) throw new Error('Work fault already armed')
            workFaults.set(mutationID, nextWorkFault)
            nextWorkFault = undefined
          }
          let attemptSignal: AbortSignal | undefined
          const invoke = (phase: Phase) => {
            const fn = callbacks.get(phase)
            callbacks.delete(phase)
            if (fn === undefined) return
            return entry.callback(fn)
          }
          const enter = entry.enter
          const retain = entry.retain
          const settle = entry.settle
          const retryRolledBack = entry.retryRolledBack
          const afterRetry = callbacks.get('retry')
          entry.retryRolledBack = async () => {
            await retryRolledBack()
            if (afterRetry !== undefined) await entry.callback(afterRetry)
          }
          let first = retrying
          let restarting = false
          const armWork = () => {
            if (kind !== 'read' && mutationID !== null && nextWorkFault !== undefined) {
              if (workFaults.has(mutationID)) throw new Error('Work fault already armed')
              workFaults.set(mutationID, nextWorkFault)
              nextWorkFault = undefined
            }
            if (mutationID !== null) {
              const armed = workFaults.get(mutationID)
              if (armed !== undefined) {
                workFaults.delete(mutationID)
                armed.mutation.resolve(mutationID)
                const attempt = entry.attempt()
                let selected: MemoryTransaction | undefined
                // Work notification precedes backend work; select by its explicit owner/attempt binding.
                const select = (tx: MemoryTransaction) => {
                  if (
                    selected === undefined &&
                    memoryTransactionEntry(tx.rows) === entry &&
                    memoryTransactionFailureSignal(tx.rows) === attempt.signal
                  )
                    selected = tx
                  return selected === tx
                }
                if (armed.point === 'pending') {
                  const fault = trackPendingFault(
                    memoryFaults(database).rejectCommitPending(select),
                  )
                  armed.backend.resolve(fault)
                  void fault.rejected.then(() => armed.rejected.resolve())
                } else if (armed.point === 'commit-then-reject')
                  memoryFaults(database).commitThenReject(select)
                else memoryFaults(database).failNext(armed.point, select)
              }
            }
          }
          const bindMutationID = entry.bindMutationID
          entry.bindMutationID = (id) => {
            bindMutationID(id)
            mutationID = id
            armWork()
          }
          entry.enter = async (phase) => {
            if (restarting && phase === 'prepare') return
            if (restarting && phase === 'work') restarting = false
            await enter(phase)
            if (phase === 'work') armWork()
            const nextSignal = entry.attempt().signal
            if (nextSignal !== attemptSignal) {
              attemptSignal?.removeEventListener('abort', clear)
              attemptSignal = nextSignal
              attemptSignal?.addEventListener('abort', clear, { once: true })
            }
            if (callbacks.has(phase as Phase)) await invoke(phase as Phase)
          }
          entry.retain = (proof) =>
            retain(async () => {
              const hold = mutationID === null ? undefined : proofHolds.get(mutationID)
              if (hold !== undefined) {
                hold.started.resolve()
                await hold.released.promise
                proofHolds.delete(mutationID as string)
              }
              await invoke('proof')
              return await proof()
            })
          entry.settle = (outcome) => {
            if (first && outcome === 'rolled-back') return
            settle(outcome)
          }
          const signal = ownerEntryFailureSignal(entry)
          const clear = () => {
            callbacks.clear()
            // A failed Read must not discard instrumentation reserved for the next transition.
            if (kind !== 'read') clearInstrumentation()
          }
          signal?.addEventListener('abort', clear, { once: true })
          try {
            return await entry.callback(async () => {
              if (callbacks.has('hook'))
                entry.onCommit(() => {
                  hookResult = (async () => {
                    try {
                      await invoke('hook')
                    } catch (error) {
                      return { error }
                    }
                  })()
                })
              if (first) memoryFaults(database).failNext('before-commit')
              try {
                return await body(entry)
              } catch (error) {
                clear()
                if (!first) throw error
                first = false
                if (
                  !(error instanceof Error) ||
                  error.message !== 'Injected before-commit failure'
                ) {
                  settle('rolled-back')
                  throw error
                }
                restarting = true
                return await body(entry)
              }
            })
          } finally {
            callbacks.clear()
            if (entry.scopes.groupID !== null && activeEntries.get(entry.scopes.groupID) === entry)
              activeEntries.delete(entry.scopes.groupID)
            signal?.removeEventListener('abort', clear)
            attemptSignal?.removeEventListener('abort', clear)
          }
        },
        options,
      ).then(async (value) => {
        const hook = await hookResult
        if (hook !== undefined) throw hook.error
        return value
      })
    }
  }
  let transactionCount = 0
  const errorObservers = new Set<(error: unknown) => void>()
  const countedDatabases = new WeakSet<object>()
  function ports(effects = params.effects, database = db) {
    if (!countedDatabases.has(database)) {
      countedDatabases.add(database)
      const transact = database.transact.bind(database)
      database.transact = (...args) => {
        transactionCount++
        return transact(...args).catch((error: unknown) => {
          for (const observe of errorObservers) observe(error)
          throw error
        })
      }
    }
    // Capture the registered public Read callback without adding a production test API.
    const bind = packageReads.bindMemoryPackageReads
    const capture = vi
      .spyOn(packageReads, 'bindMemoryPackageReads')
      .mockImplementation((device, read) => {
        readDevice = read
        bind(device, read)
      })
    let device: ReturnType<typeof createMemoryDevicePersistence>
    try {
      device = createMemoryDevicePersistence({
        legacyCommitJournal: null,
        db: database,
        atRest,
        providerID,
        ownerDID,
        effects,
        ownershipContext: params.ownershipContext,
      })
    } finally {
      capture.mockRestore()
    }
    instrumentOwners(database)
    registeredGroups = device.groups
    transactionErrorObservers.set(device.groups, errorObservers)
    return {
      prepareInstallationCheckpoint: prepareCheckpointInstallationFromTrust,
      async readConfirmedTranscriptHash(state: Uint8Array | null) {
        return storageTranscript(state)
      },
      device,
      completion: (key: { groupID: string; incarnation: number }) =>
        createHandlerCompletion({ persistence: device.groups, key }),
      packages: createDevicePackages(device, [
        { sourceID: 'source-1', kind: 'ordinary' },
        { sourceID: 'source-1-last-resort', kind: 'last-resort' },
      ]),
      packageStores: (sourceID: string) => createMemoryPackageStores({ device, sourceID }),
    }
  }
  const initial = ports({})
  await initial.device.load()
  if (params.setup !== 'empty' && params.rows === undefined) {
    const seed =
      params.seed ??
      (await makeStorageSeed({
        id: params.id,
        incarnation: 1,
        epoch: 3,
        mode: params.mode,
        identity: params.identity,
      }))
    await installSeed(initial.device.groups, seed, 'seed')
    if (params.id !== 'group-B') {
      const independent = await makeStorageSeed({
        id: 'group-B',
        incarnation: 1,
        epoch: 3,
        mode: params.mode,
        identity: params.identity,
      })
      await installSeed(initial.device.groups, independent, 'seed-B')
    }
    const plaintext = new TextEncoder().encode('plaintext-sentinel')
    const topicID = 'topic-secret'
    await initial.device.groups.transition(
      await nextChange(initial.device.groups, params.id, 'seed-records'),
      async (stores) => {
        const rows = stores.incarnation(1)
        await rows.control.apply(
          { putOutcomes: [{ id: 'operation-1', opID: 'operation-1', at: 1000, kind: 'unknown' }] },
          'seed-records',
        )
        await rows.anchor.save({ anchor: { epoch: 3, secret: new Uint8Array(32).fill(97) } })
        for (const [id, position] of [
          ['frame-2', '10'],
          ['frame-1', '2'],
        ]) {
          if (id === undefined || position === undefined) throw new Error('Missing frame address')
          const frame = {
            ...seed.key,
            id,
            topicID,
            protocol: 'chat',
            procedure: 'posted',
            segment: 3,
            position,
          }
          await rows.pending.put([
            {
              frame,
              payload: plaintext,
              senderDID: seed.trust.credential.id,
              epoch: 3,
              idempotencyKey: JSON.stringify([
                'kumiai/frame/v1',
                params.id,
                1,
                topicID,
                position,
                'chat',
                'posted',
              ]),
            },
          ])
        }
        await rows.pending.poison([
          {
            frame: {
              ...seed.key,
              id: 'poison-1',
              topicID,
              protocol: 'chat',
              segment: 3,
              position: '1',
            },
            reason: 'invalid frame',
            keyConsumed: true,
          },
        ])
        await rows.cursor.save(topicID, '2')
        const entry = {
          seq: 7,
          protocol: 'chat',
          prc: 'posted',
          data: plaintext,
          status: 'accepted' as const,
          lastAttempt: null,
        }
        await rows.outbox.put([entry])
        await rows.meta.putSettlement(7, {
          sequenceID: '10',
          attemptID: 'publish-1',
          topicID,
          outcome: 'published',
        })
        await rows.meta.putEvents([{ ...seed.key, id: 'event-1', kind: 'accepted', entry }])
      },
    )
    const bundle = await createKeyPackageBundle({ identity })
    const ordinary: KeyPackageRecord = {
      kind: 'ordinary',
      ref: await keyPackageRef({ keyPackage: bundle.publicPackage }),
      keyPackage: encodeKeyPackage(bundle.publicPackage),
      privatePackage: encodePrivateKeyPackage(bundle.privatePackage),
      notAfter: Number(bundle.publicPackage.leafNode.lifetime.notAfter),
    }
    await initial.device.transition(
      { mutationID: 'seed-device', expectedRevision: 0, group: null },
      async (stores) => {
        await stores.ordinary('source-1').put({ ownerDID, record: ordinary })
        // The receipt keeps its own real package reference, while another private record remains inspectable.
        const consumedBundle = await createKeyPackageBundle({ identity })
        const consumed = {
          ...ordinary,
          ref: await keyPackageRef({ keyPackage: consumedBundle.publicPackage }),
          keyPackage: encodeKeyPackage(consumedBundle.publicPackage),
          privatePackage: encodePrivateKeyPackage(consumedBundle.privatePackage),
        }
        await stores.ordinary('source-1').put({ ownerDID, record: consumed })
        await stores.ordinary('source-1').consume(consumed.ref, params.id)
        await stores
          .lastResort('source-1')
          .put({ ownerDID, record: { ...ordinary, kind: 'last-resort', uploadedAt: null } })
        await stores.cleanup.put({
          id: 'cleanup-1',
          ownerDID,
          sourceID: 'source-1',
          ref: consumed.ref,
          kind: 'ordinary',
          groupID: params.id,
          notAfter: ordinary.notAfter,
        })
        await stores.restore.save({
          id: 'restore-1',
          stage: 'invalidate',
          remainingGroups: [params.id],
        })
      },
    )
  }
  function active(): void {
    if (closed) throw new Error('Closed storage fixture')
  }
  function ciphertext(namespace: string, key: string): Uint8Array {
    active()
    if (!payloadNamespaces.has(namespace) || markerNamespaces.has(namespace))
      throw new Error('Not a ciphertext namespace')
    const value = db.snapshot()[namespace]?.get(key)
    if (value === undefined) throw new Error(`Missing ciphertext key: ${key}`)
    if (!(value instanceof Uint8Array)) throw new Error('Not sealed bytes')
    return value.slice()
  }
  const fixture: RegistryStorageFixture = {
    armNextWorkFault(point: WorkFaultPoint) {
      active()
      if (nextWorkFault !== undefined) throw new Error('Next work fault already armed')
      const armed = arm(point)
      nextWorkFault = armed
      return {
        ...pendingControl(armed),
        mutationID: armed.mutation.promise,
        disarm() {
          if (nextWorkFault === armed) nextWorkFault = undefined
          for (const [mutationID, held] of workFaults)
            if (held === armed) workFaults.delete(mutationID)
        },
      }
    },
    armWorkFault(mutationID: string, point: WorkFaultPoint) {
      active()
      if (workFaults.has(mutationID)) throw new Error('Work fault already armed')
      const armed = arm(point)
      workFaults.set(mutationID, armed)
      return pendingControl(armed)
    },
    holdProof(mutationID) {
      active()
      if (proofHolds.has(mutationID)) throw new Error('Proof already held')
      const value = { started: deferred<void>(), released: deferred<void>() }
      proofHolds.set(mutationID, value)
      return { started: value.started.promise, release: () => value.released.resolve() }
    },
    // Synthetic historical/manual records copy an independently retained fixture key into a new source.
    async seedClonedRecoveryRequest(record, slot) {
      for (const [physical, bytes] of db.snapshot()['recovery-request'] ?? []) {
        const location = address('recovery-request', physical)
        const saved = decodeStoredValue(
          await codec.open(bytes as Uint8Array, recordAAD(location)),
        ) as {
          reference: Uint8Array
          requestID: string
          key: Uint8Array
          record: StoredRejoinRecord
        }
        if (
          !sameStoredValue(saved.reference, record.requestKey) ||
          saved.requestID !== record.requestID
        )
          continue
        if (sameStoredValue(saved.record.source.key, record.source.key)) return
        record.requestKey = crypto.getRandomValues(new Uint8Array(32))
        const target = {
          ...record.source.key,
          namespace: 'recovery-request',
          recordID: JSON.stringify([toB64U(record.requestKey), slot]),
        }
        memoryFaults(db).forceCommittedRow(
          'recovery-request',
          physicalRecordKey(target),
          await codec.seal(
            encodeStoredValue({
              slot,
              reference: record.requestKey,
              requestID: record.requestID,
              key: saved.key,
              record,
            }),
            recordAAD(target),
          ),
        )
        return
      }
    },
    async mutateState(key, fn) {
      active()
      const location = { ...key, namespace: 'state', recordID: 'current' }
      const physicalKey = physicalRecordKey(location)
      const bytes = ciphertext('state', physicalKey)
      const value = decodeStoredValue(
        await atRest.open(bytes, recordAAD(location)),
      ) as GroupStateRecord & { deleted: false }
      const changed = await atRest.seal(encodeStoredValue(fn(value)), recordAAD(location))
      memoryFaults(db).forceCommittedRow('state', physicalKey, changed)
    },
    async mutateMetadata(key, fn) {
      active()
      const location = { ...key, namespace: 'meta', recordID: JSON.stringify(['state-version']) }
      const physicalKey = physicalRecordKey(location)
      const bytes = ciphertext('meta', physicalKey)
      const value = decodeStoredValue(await atRest.open(bytes, recordAAD(location)))
      const changed = await atRest.seal(encodeStoredValue(fn(value)), recordAAD(location))
      memoryFaults(db).forceCommittedRow('meta', physicalKey, changed)
    },
    pauseBarrier() {
      const started = deferred<void>()
      const release = deferred<void>()
      const barrier = db.completionBarrier.bind(db)
      const spy = vi.spyOn(db, 'completionBarrier').mockImplementation(async (scope) => {
        if (scope.groupID === null) return barrier(scope)
        started.resolve()
        await release.promise
        return barrier(scope)
      })
      return {
        started: started.promise,
        release() {
          release.resolve()
          spy.mockRestore()
        },
      }
    },
    failStop(error: GroupStateConflictError) {
      const owners = memoryGroupOwnerQueues(db)
      if (owners === undefined) throw new Error('Missing fixture owners')
      owners.failStop(error)
    },
    transactionCount() {
      return transactionCount
    },
    entry() {
      active()
      const capability = entryCapability(registeredGroups)
      if (capability === null) throw new Error('Missing entry capability')
      return capability
    },
    constructPrepareStores(key) {
      active()
      const owners = memoryGroupOwnerQueues(db)
      const entry = activeEntries.get(key.groupID)
      if (owners === undefined || entry === undefined || entry.phase !== 'prepare')
        throw new Error('Missing prepare entry')
      const tx = createMemoryPrepareTransaction({
        rows: db.snapshot(key.groupID),
        entry,
        owners,
        groupID: key.groupID,
        providerID,
      })
      // Reconstructed containers retain the explicit binding through their guarded maps.
      return fixture.constructGroupStores({ ...tx, rows: { ...tx.rows } }, key)
    },
    ports: ports(),
    async reopenWithoutBarrier() {
      active()
      // A database wrapper creates fresh application queues over the same pending backend.
      const restarted = { ...db }
      fixture.ports = ports(params.effects, restarted)
      return fixture.ports
    },
    async reopen() {
      active()
      // An absent owner's transaction is invisible in the committed snapshot.
      await Promise.all(
        [...pending].filter((owner) => owner.rejected).map((owner) => owner.completed),
      )
      // Fence backend completion before replacing the database and all adapter caches.
      await db.completionBarrier({ groupID: null, devicePackages: true })
      const groups = new Set<string>()
      for (const key of db.snapshot()['group-owner']?.keys() ?? [])
        groups.add(address('group-owner', key).groupID)
      for (const groupID of groups) await db.completionBarrier({ groupID, devicePackages: false })
      clearInstrumentation()
      nextWorkFault = undefined
      workFaults.clear()
      for (const hold of proofHolds.values()) hold.released.resolve()
      proofHolds.clear()
      db = createMemoryTransaction({ rows: db.snapshot() })
      fixture.ports = ports()
      return fixture.ports
    },
    failNext(point) {
      active()
      memoryFaults(db).failNext(point)
    },
    commitThenReject() {
      active()
      memoryFaults(db).commitThenReject()
    },
    rejectCommitPending() {
      active()
      return trackPendingFault(memoryFaults(db).rejectCommitPending())
    },
    holdNextSeal() {
      active()
      if (sealLatch !== undefined) throw new Error('Seal already held')
      const reached = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      sealLatch = { reached: reached.resolve, wait: release.promise, release: release.resolve }
      return { reached: reached.promise, release: release.resolve }
    },
    failNextSeal(error = new Error('Injected seal failure')) {
      active()
      sealFailure = error
    },
    holdNextOpen() {
      active()
      if (openLatch !== undefined) throw new Error('Open already held')
      const started = Promise.withResolvers<void>()
      const released = Promise.withResolvers<void>()
      openLatch = { reached: started.resolve, wait: released.promise, release: released.resolve }
      return { started: started.promise, release: released.resolve }
    },
    failNextOpen(error = new Error('Injected open failure')) {
      active()
      openFailure = error
    },
    probeCodec(fn) {
      active()
      codecProbe = fn
    },
    observeCodec(fn) {
      codecObserver = fn
    },
    onPhase(phase, fn) {
      active()
      phaseCallbacks.set(phase, fn)
    },
    readWith(fn) {
      active()
      return readDevice(fn)
    },
    combinedWith(signal) {
      active()
      const owners = memoryGroupOwnerQueues(db)
      if (owners === undefined) throw new Error('Missing fixture owners')
      return owners.run(
        'combined',
        { ownerDID, groupID: params.id },
        async (entry) => {
          await entry.enter('prepare')
          await entry.enter('work')
          await entry.enter('outcome')
          entry.settle('committed')
        },
        { signal },
      )
    },
    retryNextTransition() {
      active()
      retry = true
    },
    async forceOwnerMarker(owner, marker) {
      active()
      const namespace = 'groupID' in owner ? 'group-owner' : 'device-owner'
      const key =
        'groupID' in owner
          ? groupOwnerKey(owner.groupID)
          : physicalRecordKey({
              groupID: owner.ownerDID,
              incarnation: null,
              namespace,
              recordID: 'current',
            })
      memoryFaults(db).forceCommittedRow(namespace, key, marker)
    },
    async deleteCommittedRow(namespace, key) {
      active()
      memoryFaults(db).forceCommittedRow(namespace, key, undefined)
    },
    constructGroupStores(tx, key) {
      active()
      const { lifetime, trust, checkpoints } = createGroupStateStores({
        tx,
        groupID: key.groupID,
        atRest,
      })
      return {
        tx,
        lifetime,
        trust,
        checkpoints,
        incarnation: (incarnation) =>
          createIncarnationStores({ tx, key: { groupID: key.groupID, incarnation }, atRest }),
      }
    },
    async inspectRows() {
      active()
      return db.snapshot()
    },
    async inspectRawBytes() {
      active()
      const records: Array<RawStoredRecord> = []
      for (const [namespace, rows] of Object.entries(db.snapshot())) {
        if (namespace === sideNamespace || markerNamespaces.has(namespace)) continue
        if (!payloadNamespaces.has(namespace))
          throw new Error(`Unclassified payload namespace: ${namespace}`)
        for (const [key, value] of rows) {
          if (!(value instanceof Uint8Array)) throw new Error(`Unsealed payload: ${namespace}`)
          records.push({ ...address(namespace, key), bytes: value.slice() })
        }
      }
      return records.sort(
        (a, b) => a.namespace.localeCompare(b.namespace) || a.key.localeCompare(b.key),
      )
    },
    async inspectSideRow(key) {
      active()
      const value = db.snapshot()[sideNamespace]?.get(key)
      if (value === undefined) return null
      if (!(value instanceof Uint8Array)) throw new Error('Invalid side-row bytes')
      return value.slice()
    },
    async mutateStoredRecord(namespace, key, mutate) {
      const before = ciphertext(namespace, key)
      const next = mutate(before.slice()).slice()
      const location = address(namespace, key)
      await db.transact(
        {
          groupID: namespace.startsWith('device') ? null : location.groupID,
          devicePackages: namespace.startsWith('device'),
        },
        async (tx) => {
          tx.rows[namespace]?.set(key, next)
        },
      )
    },
    async swapStoredRecords(namespace, keyA, keyB) {
      const first = ciphertext(namespace, keyA)
      const second = ciphertext(namespace, keyB)
      const left = address(namespace, keyA)
      const right = address(namespace, keyB)
      if (left.groupID !== right.groupID) throw new Error('Swap requires one owner')
      await db.transact(
        {
          groupID: namespace.startsWith('device') ? null : left.groupID,
          devicePackages: namespace.startsWith('device'),
        },
        async (tx) => {
          tx.rows[namespace]?.set(keyA, second)
          tx.rows[namespace]?.set(keyB, first)
        },
      )
    },
    setTime(now) {
      active()
      vi.useFakeTimers({ now })
      fakeTime = true
    },
    async advanceTime(ms) {
      active()
      if (!fakeTime) throw new Error('Set fixture time first')
      await vi.advanceTimersByTimeAsync(ms)
    },
    async close() {
      if (closed) return
      for (const hold of proofHolds.values()) hold.released.resolve()
      proofHolds.clear()
      sealLatch?.release()
      openLatch?.release()
      clearInstrumentation()
      for (const latch of held) latch.release()
      held.clear()
      for (const owner of pending) {
        if (owner.rejected) await owner.fault.finish('rollback')
        owner.done()
      }
      pending.clear()
      if (fakeTime) vi.useRealTimers()
      closed = true
    },
  }
  return fixture
}

export async function createControlCrashHarness(
  mode: 'real-mls' | 'double',
  seed?: StorageSeed,
  ownershipContext?: OwnershipContextPort,
  namedEntries = false,
  registryBound = false,
) {
  const boundSeed = registryBound
    ? (seed ??
      (await makeStorageSeed({
        id: 'control-crash',
        incarnation: 1,
        epoch: 0,
        mode,
        options: registryOptions({}),
      })))
    : seed
  const boundState =
    boundSeed?.state.state === null || boundSeed?.state.state === undefined
      ? undefined
      : decodeClientState(boundSeed.state.state)
  const boundIdentity =
    !registryBound || boundState === undefined
      ? undefined
      : {
          ...createFullIdentity({ privateKey: boundState.signaturePrivateKey }),
          privateKey: boundState.signaturePrivateKey,
        }
  const fixture = await createStorageFixture({
    id: 'control-crash',
    mode,
    seed: boundSeed,
    ownershipContext,
    identity: boundIdentity,
    setup: registryBound ? 'empty' : undefined,
  })
  if (registryBound && boundSeed !== undefined)
    await installSeed(fixture.ports.device.groups, boundSeed, 'bound-seed')
  const key = { groupID: 'control-crash', incarnation: 1 }
  const closers: Array<() => Promise<void>> = []
  const fixtureClose = fixture.close.bind(fixture)
  fixture.close = async () => {
    await fixtureClose()
    for (const close of closers) await close()
  }
  const observations = {
    builds: 0,
    buildCompletions: 0,
    ownAdoptions: 0,
    handlePublications: 0,
    welcomeDeliveries: 0,
  }
  const { FakeHub } = (await import(
    new URL('../../../rpc/test/fixtures/fake-hub.ts', import.meta.url).href
  )) as {
    FakeHub: new () => LogHub & {
      published: Array<{
        payload: Uint8Array
        publishID?: string
        sequenceID: string
        expectedHead?: string | null
      }>
    }
  }
  const hub = new FakeHub()
  let controlGap = false
  const publications: Array<{
    payload: Uint8Array
    publishID: string | undefined
    expectedHead: string | null
  }> = []
  const transport = {
    subscribe: hub.subscribe.bind(hub),
    unsubscribe: hub.unsubscribe?.bind(hub),
    receive: hub.receive.bind(hub),
    fetchTopic: async (input: Parameters<typeof hub.fetchTopic>[0]) => {
      const result = await hub.fetchTopic(input)
      return controlGap ? { ...result, gap: true } : result
    },
    publish: async (params: Parameters<typeof hub.publish>[0]) => {
      publications.push({
        payload: params.payload.slice(),
        publishID: params.publishID,
        expectedHead: params.expectedHead ?? null,
      })
      return hub.publish(params)
    },
  }
  const attach = async () => {
    const groups = fixture.ports.device.groups as GroupPersistence<MemoryTransaction>
    const control = groups.ports(key).control
    const hooks: {
      beforeSave?: (slot: ControlSlot) => void
      beforeAccept?: () => void
      beforeAdopt?: () => void
      beforeWelcome?: () => void | Promise<void>
    } = {}
    const persistBuild = createPersistenceBuildSaver({ persistence: groups, key })
    const saveBuilt: typeof persistBuild = async (intent, built, expected, mutationID) => {
      hooks.beforeSave?.(built)
      if (registryBound) {
        const current = (await groups.readEvidence(key)).source
        const saved = (await control.load()).commitOnce
        if (sameStoredValue(current, expected) && sameStoredValue(saved, built)) return 'saved'
      }
      return persistBuild(intent, built, expected, mutationID)
    }
    bindDurableClock(groupDurableVersion(groups, key.groupID), saveBuilt)
    const apply = control.apply.bind(control)
    control.apply = async (changes, mutationID) => {
      if (changes.commitOnce?.acceptedAs !== undefined) hooks.beforeAccept?.()
      return apply(changes, mutationID)
    }
    const source = async () => (await groups.readEvidence(key)).source
    const stored = await groups.loadState(key)
    if (stored === null || stored.deleted) throw new Error('Missing crash source')
    const retained = (await control.load()).commitOnce
    const sourceBytes =
      stored.state ??
      (retained === null ? undefined : decodeControlJournal(retained.journal).sourceState)
    if (sourceBytes === undefined) throw new Error('Missing retained crash source')
    const initial = decodeClientState(sourceBytes)
    if (initial === undefined) throw new Error('Invalid crash source')
    const identity = {
      ...createFullIdentity({ privateKey: initial.signaturePrivateKey }),
      privateKey: initial.signaturePrivateKey,
    }
    const restoreHandle = mode === 'double' ? restoreMemoryControlHandle : restoreGroup
    const entrySlot = createLedgerEntrySlot()
    const options = registryBound
      ? registryOptions({ resolveLedgerEntries: entrySlot.resolve })
      : {}
    const initialHandle = await restoreHandle({
      state: initial,
      credential: stored.credential,
      ledgerEntries: stored.ledger,
      options,
    })
    const host = await createSealedControlAccess(
      groups,
      key,
      () => observations.handlePublications++,
      () => hooks.beforeAdopt?.(),
      initialHandle,
      restoreHandle,
    )
    const restoreCandidate = async (bytes: Uint8Array) => {
      if (registryBound) {
        const candidate = decodeStoredValue(bytes) as { state: Uint8Array; ledger: Array<string> }
        const state = decodeClientState(candidate.state)
        if (state === undefined) throw new InvalidCandidateError('Invalid candidate')
        return restoreHandle({
          state,
          credential: stored.credential,
          ledgerEntries: candidate.ledger,
          options,
        })
      }
      let candidateBytes = bytes
      try {
        candidateBytes = decodeAutoRotationCandidate(bytes).state
      } catch {
        // Host invites retain their existing raw-state format.
      }
      const state = decodeClientState(candidateBytes)
      if (state === undefined) throw new InvalidCandidateError('Invalid candidate')
      const slot = (await control.load()).commitOnce
      return restoreHandle({
        state,
        credential: stored.credential,
        ledgerEntries: mode === 'double' ? undefined : (slot?.bodies ?? stored.ledger),
      })
    }
    const registry = registryBound
      ? createFixtureRegistry({
          persistence: fixture.ports.device,
          providerID: fixture.ports.device.providerID,
          packages: fixture.ports.packages,
          openedDeliveryContext,
          recovery: { identity, options },
          restore: async (record) => {
            const state = decodeClientState(record.state)
            if (state === undefined) throw new InvalidCandidateError('Invalid source')
            return restoreHandle({
              state,
              credential: record.credential,
              ledgerEntries: record.ledger,
              options,
            })
          },
          restoreCandidate,
        })
      : undefined
    if (registry !== undefined) closers.push(() => registry.dispose())
    if (registry !== undefined) gateRegistryMaintenance(registry)
    const registryAccess = await registry?.access(key.groupID)
    const access = registryAccess === undefined ? host.access : registryAccess
    const adoption =
      'replace' in access
        ? createControlAdoptionPort({ access, control, restoreCandidate })
        : createControlAdoptionPort({ access, control })
    const adoptControl: typeof adoption.adopt = async (bytes, expected, write) => {
      const result = await adoption.adopt(bytes, expected, write)
      if (result === 'installed') observations.ownAdoptions++
      return result
    }
    const buildHost = async (
      op: Operation,
      handle: Awaited<ReturnType<typeof restoreCandidate>>,
    ) => {
      observations.builds++
      if (mode === 'double') {
        const built = await buildSealedMemoryOperation(op, handle, namedEntries)
        if (!registryBound) return built
        const candidate = await restoreMemoryControlHandle({
          state: requireValue(decodeClientState(built.journal)),
          credential: stored.credential,
        })
        return {
          ...built,
          journal: encodeStoredValue({ state: built.journal, ledger: candidate.ledgerTokens }),
        }
      }
      const { invite, publicPackage } = decodeStoredValue(op.body) as {
        invite: Parameters<typeof commitInvite>[0]['invite']
        publicPackage: Parameters<typeof commitInvite>[0]['keyPackage']
      }
      const built = await commitInvite({ group: handle, keyPackage: publicPackage, invite })
      return {
        commit: built.commitMessage,
        bodies: invite.ledgerEntries,
        journal: registryBound
          ? encodeStoredValue({
              state: encodeClientState(built.newGroup.state),
              ledger: built.newGroup.ledgerTokens,
            })
          : encodeClientState(built.newGroup.state),
        welcome: { bytes: built.welcomeMessage, recipients: [invite.recipientDID] },
        incarnation: key.incarnation,
        epoch: Number(handle.epoch),
        authenticatorBefore: handle.state.keySchedule.epochAuthenticator.slice(),
        digest: digestAppliedCommit(built.commitMessage),
      }
    }
    const resolveBuild = async (op: Operation) => {
      observations.builds++
      const { invite, publicPackage } = decodeStoredValue(op.body) as {
        invite: Parameters<typeof commitInvite>[0]['invite']
        publicPackage: Parameters<typeof commitInvite>[0]['keyPackage']
      }
      return { kind: 'invite' as const, invite, keyPackage: publicPackage }
    }
    const buildPort = registryBound
      ? createControlBuildPort({
          access,
          control,
          resolveBuild,
          now: Date.now,
          newID: () => crypto.randomUUID(),
        })
      : createControlBuildPort({
          access: host.access,
          control,
          build: buildHost,
          rotate: mode === 'double' ? buildSealedMemoryOperation : undefined,
          restoreCandidate,
          restoreSource: async ({ state, credential, ledgerEntries }) => {
            const decoded = decodeClientState(state)
            if (decoded === undefined) throw new TypeError('Invalid control source state')
            return (mode === 'double' ? restoreMemoryControlSource : restoreGroup)({
              state: decoded,
              credential,
              ledgerEntries,
            })
          },
          saveBuilt,
          now: Date.now,
          newID: () => crypto.randomUUID(),
        })
    const cryptoPort =
      registryAccess === undefined
        ? createGroupCrypto({ access: host.access })
        : createGroupCrypto({ access: registryAccess })
    const mls: GroupMLS =
      registry !== undefined
        ? await createRegistryGroupMLS({
            registry,
            key,
            recovery: { identity, options },
            target: { targetID: 'control-hub', topicID: 'control-log' },
            identity,
            entrySlot,
          })
        : mode === 'double'
          ? new Proxy(memoryModel(initialHandle), {
              get(_target, property) {
                if (property === 'readRecoverySource')
                  return async () => {
                    const value = await source()
                    return value
                  }
                const current = memoryModel(host.live())
                const value = Reflect.get(current, property)
                return typeof value === 'function' ? value.bind(current) : value
              },
            })
          : createGroupMLS({
              ...testGroupMLSDependencies(host.access, control),
              identity,
              entrySlot,
            })
    const validation = registryBound
      ? createControlValidationPort({ access, identity, restoreCandidate, options })
      : mode === 'double'
        ? sealedMemoryValidation()
        : createControlValidationPort({ identity, restoreCandidate, options: {} })
    const sourceWire =
      registry === undefined ? createMemorySourceWire() : await registry.sourceWire(key)
    let running: ReturnType<typeof createGroupPeerWithControlWalk> | undefined
    const runtime = () => {
      if (running === undefined) {
        running = createGroupPeerWithControlWalk({
          sourceWire,
          completion: createTestCompletion(key, cryptoPort.pending),
          openedDeliveryContext,
          hub: transport,
          crypto: cryptoPort,
          mls,
          control,
          prepareBuild: bindDurableClock(
            groupDurableVersion(groups, key.groupID),
            async (op, frame) => {
              const result = await buildPort.prepareBuild(op, frame)
              if (result.kind === 'saved') observations.buildCompletions++
              return result
            },
          ),
          validation,
          adopt: bindDurableClock(groupDurableVersion(groups, key.groupID), adoptControl),
          appOutbox: groups.ports(key).outbox,
          appPublication: {
            assertRoot: () => {},
            snapshot: async () => null,
            prepare: async () => {
              throw new Error('This control fixture has no application publisher')
            },
          },
          appOutboxLimit: 128,
          appCursorStore: groups.ports(key).cursor,
          readEvidence: () => groups.readEvidence(key),
          // Anchor staging has its own durable owner; it must not move the guarded MLS row.
          anchorStore: groups.ports(registryBound ? key : { groupID: 'group-B', incarnation: 1 })
            .anchor,
          localDID: identity.id,
          protocols: {},
          handlers: {},
          deliverWelcome: async () => {
            await hooks.beforeWelcome?.()
            observations.welcomeDeliveries++
          },
        })
        closers.push(close)
      }
      return running
    }
    const close = async () => {
      if (running !== undefined) {
        await running.peer.dispose()
        await running.peer.drained()
      }
      await registry?.dispose()
    }
    const intent = async () => {
      const retained = (await control.load()).operations.find((row) => row.stage === 'intent')
      if (retained?.stage === 'intent') return retained
      const invitee = randomIdentity()
      const body = await (async () => {
        if (mode === 'double' && !registryBound) return encodeStoredValue({ target: invitee.id })
        const bundle = await createKeyPackageBundle({ identity: invitee })
        const { invite } =
          registryAccess === undefined
            ? await createInvite({
                group: host.live(),
                identity,
                recipientDID: invitee.id,
                permission: 'member',
              })
            : await registryAccess.createInvite({ recipientDID: invitee.id, permission: 'member' })
        return encodeStoredValue({ invite, publicPackage: bundle.publicPackage })
      })()
      const op: Operation & { stage: 'intent' } = {
        id: crypto.randomUUID(),
        kind: 'invite',
        revokes: false,
        body,
        seq: 1,
        enqueuedAt: Date.now(),
        deadline: Date.now() + 30_000,
        stage: 'intent',
      }
      await control.apply(
        { putOperations: [op], cursor: { position: null, epoch: stored.epoch } },
        'intent',
      )
      return op
    }
    const build = async () => {
      const op = await intent()
      if (registryBound) {
        await buildPort.prepareBuild(op, async (built, entries) => ({
          payload: encodeHandshakeFrame({
            kind: HANDSHAKE_KIND.commit,
            payload: encodeCommitFrame({ commit: built.commit, sealedEntries: entries.sealed }),
          }),
          publishID: crypto.randomUUID(),
          expectedHead: null,
        }))
        const slot = (await control.load()).commitOnce
        if (slot === null) throw new Error('Missing saved control preparation')
        return { intent: op, slot, expected: await source() }
      }
      let slot: ControlSlot | undefined
      let expected: AdoptionExpected | undefined
      const preparation = createControlBuildPort({
        access: host.access,
        control,
        build: buildHost,
        rotate: mode === 'double' ? buildSealedMemoryOperation : undefined,
        restoreCandidate,
        restoreSource: async ({ state, credential, ledgerEntries }) => {
          const decoded = decodeClientState(state)
          if (decoded === undefined) throw new TypeError('Invalid control source state')
          return (mode === 'double' ? restoreMemoryControlSource : restoreGroup)({
            state: decoded,
            credential,
            ledgerEntries,
          })
        },
        saveBuilt: bindDurableClock(
          groupDurableVersion(groups, key.groupID),
          async (_intent, value, source) => {
            slot = value
            expected = source
            return 'saved'
          },
        ),
        now: Date.now,
        newID: () => crypto.randomUUID(),
      })
      await preparation.prepareBuild(op, async (built, seal) => ({
        payload: encodeHandshakeFrame({
          kind: HANDSHAKE_KIND.commit,
          payload: encodeCommitFrame({ commit: built.commit, sealedEntries: seal.sealed }),
        }),
        publishID: crypto.randomUUID(),
        expectedHead: null,
      }))
      if (slot === undefined || expected === undefined) throw new Error('Missing preparation')
      return { intent: op, slot, expected }
    }
    const accept = async (slot: ControlSlot, mutationID: string) => {
      const proof: OwnOccurrence = {
        source: await source(),
        coverage: 'complete',
        position: asLogPosition('000000000001'),
        payloadDigest: slot.payloadDigest,
      }
      const current = (await control.load()).commitOnce
      if (current === null || current.opID !== slot.opID)
        throw new Error('Missing live crash build')
      await control.apply({ commitOnce: { ...current, acceptedAs: proof.position } }, mutationID)
      return proof
    }
    const adopt = async (
      expected: AdoptionExpected & { occurrence: OwnOccurrence },
      write: AdoptionWrite,
      fault: {
        skipTrust?: boolean
        reuseAuthenticator?: boolean
        staleLifetime?: boolean
        absentLifetime?: boolean
      } = {},
    ) => {
      const slot = (await control.load()).commitOnce
      if (slot === null) throw new Error('Missing durable crash slot')
      host.fault(fault)
      const result = await adoptControl(slot.journal, expected, write)
      if (result === 'moved') throw new Error('Control adoption moved')
    }

    const armAnchor = async (slot: ControlSlot) => {
      const state = await groups.loadState(key)
      if (state === null || state.deleted) throw new Error('Missing anchor source')
      await groups.ports(key).anchor.save({
        anchor: { epoch: slot.epoch, secret: new Uint8Array(32).fill(0x72) },
        pending: {
          epochBefore: slot.epoch,
          epochAfter: slot.epoch + 1,
          rosterBefore: [state.credential.id],
          forced: false,
          advance: slot.digest,
        },
      })
    }
    return {
      groups,
      async restoreHostSender() {
        const record = await groups.loadState(key)
        if (record === null || record.deleted || record.state === null)
          throw new Error('Missing host-owned state')
        const state = decodeClientState(record.state)
        if (state === undefined) throw new Error('Invalid host-owned state')
        return restoreHandle({
          state,
          credential: record.credential,
          ledgerEntries: record.ledger,
          options,
        })
      },
      setControlGap: (value: boolean) => {
        controlGap = value
      },
      mls,
      registry,
      registryAccess,
      controlBinding: controlBatch(mls),
      sourceWire,
      control,
      key,
      validation,
      get peer() {
        return runtime().peer
      },
      get controlWalk() {
        return runtime().controlWalk
      },
      intent,
      hub,
      publications,
      observations,
      hooks,
      close,
      localDID: identity.id,
      operation: async () => {
        const row = (await control.load()).operations[0]
        if (row === undefined) throw new Error('Missing queued operation')
        return row
      },
      topic: async () => commitTopic(await mls.exportRecoverySecret()),
      armFault: (
        stage: 'built' | 'accepted' | 'adoption',
        work: () => void | Promise<void>,
        hook?: () => void,
      ) => {
        const arm = () => {
          if (stage === 'built') hooks.beforeSave = undefined
          else if (stage === 'accepted') hooks.beforeAccept = undefined
          else hooks.beforeAdopt = undefined
          fixture.onPhase('work', work)
          if (hook !== undefined) fixture.onPhase('hook', hook)
        }
        if (stage === 'built') hooks.beforeSave = arm
        else if (stage === 'accepted') hooks.beforeAccept = arm
        else hooks.beforeAdopt = arm
      },
      source,
      build,
      saveBuilt,
      accept,
      adopt,
      armAnchor,
      loadAnchor: () => groups.ports(key).anchor.load(),
      recoveryTrust: () => groups.loadTrust(key.groupID),
      losePrivateState: async () => {
        const state = await groups.loadState(key)
        if (state === null || state.deleted) throw new Error('Missing private state')
        await groups.transition(
          await nextChange(groups, key.groupID, 'lost-private-state'),
          async (stores) => {
            await stores
              .incarnation(1)
              .state.save({ ...state, version: state.version + 1, state: null })
          },
        )
      },
    }
  }
  const attached = await attach()
  return Object.defineProperties(
    {
      fixture,
      async reopen() {
        for (const close of closers) await close()
        await fixture.reopen()
        return attach()
      },
    },
    {
      ...Object.getOwnPropertyDescriptors(attached),
    },
  ) as typeof attached & { fixture: typeof fixture; reopen(): ReturnType<typeof attach> }
}

async function assertControlOwnershipContext(
  harness: Awaited<ReturnType<typeof createControlCrashHarness>>,
  ownership: 'supplied' | 'absent',
): Promise<void> {
  let nested: Promise<string> | undefined
  await harness.fixture.entry().read(harness.key.groupID, async () => {
    await Promise.resolve()
    // Without the port D8 cannot diagnose this root until the holder releases.
    nested = harness.groups.load(harness.key.groupID).then(
      () => 'completed',
      (error: unknown) => (error instanceof Error ? error.name : String(error)),
    )
  })
  expect(await nested, 'control after-await root outcome').toBe(
    ownership === 'supplied' ? 'ReentrantOwnershipError' : 'completed',
  )
}

export async function runControlSlotGuards(
  mode: 'real-mls' | 'double',
  ownership: 'supplied' | 'absent' = 'absent',
): Promise<CommitOnceEvidence> {
  const h = await createControlCrashHarness(
    mode,
    undefined,
    ownership === 'supplied' ? createAsyncLocalOwnershipContext() : undefined,
  )
  try {
    await assertControlOwnershipContext(h, ownership)
    await h.peer.resync()
    const op = await h.intent()
    await h.controlWalk.stepOperation(op.id)
    const slot = (await h.control.load()).commitOnce
    if (slot === null) throw new Error('Missing saved slot')
    h.fixture.setTime(slot.deadline)
    await h.controlWalk.stepOperation(op.id)
    const reported = await h.control.load()
    const provisional = reported.outcomes.find((row) => row.opID === op.id)
    if (provisional?.kind !== 'unknown') throw new Error('Missing provisional report')
    expect(reported.commitOnce).toEqual({ ...slot, reported: true })
    await h.peer.ack(provisional.id)
    expect((await h.control.load()).commitOnce).toEqual(reported.commitOnce)
    const queued: Operation = {
      ...op,
      id: crypto.randomUUID(),
      seq: op.seq + 1,
      enqueuedAt: slot.deadline,
      deadline: slot.deadline + 30_000,
    }
    await h.control.apply({ putOperations: [queued] }, crypto.randomUUID())
    await h.controlWalk.stepOperation(queued.id)
    await h.control.apply(
      {
        deleteOperations: [queued.id],
        putOutcomes: [
          {
            id: crypto.randomUUID(),
            opID: queued.id,
            kind: 'rejected',
            at: slot.deadline,
            reason: 'Host authorization changed',
          },
        ],
      },
      crypto.randomUUID(),
    )
    expect((await h.control.load()).commitOnce).toEqual(reported.commitOnce)
    const beforeDeletion = await h.fixture.inspectRows()
    await expect(
      h.groups.transition(
        await nextChange(h.groups, h.key.groupID, 'delete-live-transport'),
        (stores) => stores.incarnation(h.key.incarnation).clearTransport(),
      ),
    ).rejects.toMatchObject({
      name: 'GroupStateConflictError',
      message: 'Live control build prevents transport clearing',
    })
    expect(await h.fixture.inspectRows()).toEqual(beforeDeletion)
    await h.control.apply(
      { putOperations: [{ ...queued, id: crypto.randomUUID(), seq: queued.seq + 1 }] },
      crypto.randomUUID(),
    )
    await h.peer.abandon()
    await h.peer.ack(provisional.id)
    const refused: Operation = { ...queued, id: crypto.randomUUID(), seq: queued.seq + 2 }
    await h.control.apply({ putOperations: [refused] }, crypto.randomUUID())
    await h.controlWalk.stepOperation(refused.id)
    expect((await h.control.load()).commitOnce).toBeNull()
    await h.close()
    const reopened = await h.reopen()
    try {
      await reopened.peer.replay()
      const facts = (await reopened.control.load()).outcomes
      for (const outcome of facts) await reopened.peer.ack(outcome.id)
      const after = await reopened.control.load()
      const current = await reopened.groups.readEvidence(reopened.key)
      return {
        outcome: 'unknown',
        builds: h.observations.builds,
        ownAdoptions: h.observations.ownAdoptions,
        welcomeDeliveries: h.observations.welcomeDeliveries,
        payloads: h.publications.map((row) => row.payload),
        publishIDs: h.publications.map((row) => {
          if (row.publishID === undefined) throw new Error('Missing control publish ID')
          return row.publishID
        }),
        expectedHeads: h.publications.map((row) => row.expectedHead),
        searchFrom: slot.head,
        slotAfterAck: after.commitOnce,
        abandonment: {
          sourceEpoch: slot.epoch,
          provisionalID: provisional.id,
          outcomes: facts.filter((row) => row.opID === op.id),
          spentSourceAfterAck: after.spentSource,
        },
        winnerFollowed: false,
        candidateMatchesReceiver: false,
        progressPreserved: false,
        cursor: after.cursor?.position ?? null,
        terminal: current.terminal,
        publicationsBeforeProof: 0,
      }
    } finally {
      await reopened.close()
    }
  } finally {
    await h.close()
    await h.fixture.close()
  }
}

export async function runControlProofConflict(
  mode: 'real-mls' | 'double',
  stage: 'built' | 'accepted' | 'adoption' = 'built',
  ownership: 'supplied' | 'absent' = 'absent',
): Promise<CommitOnceEvidence> {
  const h = await createControlCrashHarness(
    mode,
    undefined,
    ownership === 'supplied' ? createAsyncLocalOwnershipContext() : undefined,
  )
  await assertControlOwnershipContext(h, ownership)
  await h.peer.resync()
  const intent = await h.intent()
  if (stage !== 'built') {
    await h.controlWalk.stepOperation(intent.id)
    const built = (await h.control.load()).commitOnce
    if (built === null) throw new Error('Missing saved slot')
    if (stage === 'adoption')
      await h.hub.publish({
        senderDID: h.localDID,
        topicID: await h.topic(),
        payload: built.payload,
        publishID: built.publishID,
        retain: 'log',
      })
  }
  const baseline = h.publications.length
  const controlBefore = await h.control.load()
  const calls: Array<string> = []
  const started = Promise.withResolvers<ReturnType<typeof h.fixture.rejectCommitPending>>()
  h.armFault(
    stage,
    () => started.resolve(h.fixture.rejectCommitPending()),
    () => calls.push('hook'),
  )
  let fault: ReturnType<typeof h.fixture.rejectCommitPending> | undefined
  let completed = false
  let latch: ReturnType<typeof h.fixture.holdNextSeal> | undefined
  try {
    const saving = h.controlWalk.stepOperation(intent.id).then(
      () => null,
      (error: unknown) => error,
    )
    fault = await started.promise
    await fault.rejected
    await fault.barrierWaiting
    expect(h.publications).toHaveLength(baseline + (stage === 'accepted' ? 1 : 0))
    expect(calls).toEqual([])
    const otherChange = await nextChange(h.groups, 'group-B', 'draining')
    latch = h.fixture.holdNextSeal()
    const operations: Array<Promise<unknown>> = []
    const draining = h.groups
      .transition(otherChange, async (stores) => {
        operations.push(
          stores
            .incarnation(1)
            .cursor.save('active', '2')
            .then(
              () => null,
              (error: unknown) => error,
            ),
        )
        operations.push(
          stores
            .incarnation(1)
            .cursor.save('queued', '3')
            .then(
              () => null,
              (error: unknown) => error,
            ),
        )
        await Promise.all(operations)
      })
      .then(
        () => null,
        (error: unknown) => error,
      )
    await latch.reached
    const later = h.groups.load('group-B').then(
      () => null,
      (error: unknown) => error,
    )
    await h.fixture.forceOwnerMarker(
      { groupID: h.key.groupID },
      { mutationID: 'intruder', revision: 99 },
    )
    await fault.finish('rollback')
    completed = true
    const error = await saving
    expect(error).toMatchObject({ name: 'GroupStateConflictError' })
    expect(await later).toBe(error)
    expect(await draining).toBe(error)
    for (const operation of operations) expect(await operation).toBe(error)
    latch.release()
    expect(
      await h.groups.load(h.key.groupID).then(
        () => null,
        (failure: unknown) => failure,
      ),
    ).toBe(error)
    expect(calls).toEqual([])
    const reopened = await h.reopen()
    const restored = await reopened.control.load()
    if (stage !== 'adoption') expect(restored).toEqual(controlBefore)
    else {
      expect(restored.commitOnce).toEqual(controlBefore.commitOnce)
      expect(restored.applied).toEqual([])
    }
    const publications = h.publications.slice(baseline)
    return {
      outcome: 'unknown',
      builds: h.observations.builds,
      ownAdoptions: h.observations.ownAdoptions,
      welcomeDeliveries: h.observations.welcomeDeliveries,
      payloads: publications.map((row) => row.payload),
      publishIDs: publications.map((row) => {
        if (row.publishID === undefined) throw new Error('Missing control publish ID')
        return row.publishID
      }),
      expectedHeads: publications.map((row) => row.expectedHead ?? null),
      searchFrom: controlBefore.commitOnce?.head ?? null,
      slotAfterAck: (await reopened.control.load()).commitOnce,
      winnerFollowed: false,
      candidateMatchesReceiver: false,
      progressPreserved: false,
      cursor: (await reopened.control.load()).cursor?.position ?? null,
      terminal: (await reopened.groups.readEvidence(reopened.key)).terminal,
      publicationsBeforeProof: publications.length,
    }
  } finally {
    latch?.release()
    if (!completed) await fault?.finish('rollback')
    await h.fixture.close()
  }
}
