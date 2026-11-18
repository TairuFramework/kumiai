import { toPromise } from '@sozai/async'

import { bindDeviceEntryCapability, type DeviceEntryCapability } from './device-entry-capability.js'
import { coordinatorBinding, entryCapability } from './entry-capability.js'
import type { LegacyCommitJournalBoundary } from './legacy-control-migration.js'
import { createMemoryGroupCoordinator, memoryGroupOwnerQueues } from './memory-group-persistence.js'
import {
  bindMemoryOwner,
  coordinateMemoryTransaction,
  createMemoryPrepareTransaction,
  memoryOperation,
} from './memory-group-state.js'
import {
  copyStoredValue,
  type GroupOwnerMarker,
  groupOwnerKey,
  sameStoredValue,
} from './memory-incarnation-stores.js'
import {
  bindMemoryPackageReads,
  createTransactionPackageStores,
  memoryDeviceTable,
  ordinaryPackageSources,
} from './memory-package-stores.js'
import { createOwnerQueues, type OwnerEntry, type OwnerQueues } from './owner-queue.js'
import { physicalRecordKey } from './persistence-codec.js'
import {
  GroupStateConflictError,
  GroupStateUncertainError,
  PersistencePhaseError,
  StorageOutcomeUnknownError,
} from './persistence-errors.js'
import type {
  AtRestCodec,
  DevicePersistence,
  DeviceRecord,
  DeviceStores,
  GroupStores,
  HubCleanupRow,
  MemoryDatabase,
  MemoryTransaction,
  OwnershipContextPort,
  RestoreWork,
  TransactionalGroupEffects,
  TransactionHookSettlement,
} from './persistence-types.js'

type Proof = {
  previousDevice: GroupOwnerMarker | null
  nextDevice: GroupOwnerMarker
  group: { groupID: string; previous: GroupOwnerMarker | null } | null
  settlement?: TransactionHookSettlement
  outcome?: 'committed' | 'rolled-back'
}
type Binding = {
  providerID: string
  ownerDID: string
  proofs: Map<string, Proof>
  owners: OwnerQueues
}
const bindings = new WeakMap<MemoryDatabase, Binding>()
const scope = (groupID: string | null) => ({ groupID, devicePackages: true })

function marker(tx: MemoryTransaction, namespace: string, key: string): GroupOwnerMarker | null {
  const value = tx.rows[namespace]?.get(key)
  if (value === undefined || sameStoredValue(value, { mutationID: null, revision: 0 })) return null
  if (
    value === null ||
    typeof value !== 'object' ||
    !('revision' in value) ||
    !Number.isSafeInteger(value.revision) ||
    (value.revision as number) < 1 ||
    !('mutationID' in value) ||
    typeof value.mutationID !== 'string'
  )
    throw new GroupStateConflictError('Unreadable ownership marker')
  return value as GroupOwnerMarker
}

function sameMarker(left: GroupOwnerMarker | null, right: GroupOwnerMarker | null): boolean {
  return left === null || right === null
    ? left === right
    : left.revision === right.revision && left.mutationID === right.mutationID
}

export function createMemoryDevicePersistence(params: {
  db: MemoryDatabase
  atRest: AtRestCodec
  providerID: string
  ownerDID: string
  effects?: TransactionalGroupEffects<MemoryTransaction>
  ownershipContext?: OwnershipContextPort
  legacyCommitJournal?: LegacyCommitJournalBoundary<MemoryTransaction> | null
}): DevicePersistence<MemoryTransaction> {
  const { db, atRest, providerID, ownerDID, effects } = params
  if (atRest == null || typeof atRest.seal !== 'function' || typeof atRest.open !== 'function')
    throw new TypeError('Expected callable at-rest seal and open')
  let binding = bindings.get(db)
  if (binding !== undefined && binding.providerID !== providerID)
    throw new GroupStateConflictError('Persistence provider mismatch')
  if (binding !== undefined && binding.ownerDID !== ownerDID)
    throw new GroupStateConflictError('Persistence owner mismatch')
  if (binding === undefined) {
    binding = {
      providerID,
      ownerDID,
      proofs: new Map(),
      owners: memoryGroupOwnerQueues(db) ?? createOwnerQueues(),
    }
  }
  const owners = binding.owners
  owners.bindOwnershipContext(params.ownershipContext)
  const coordinator = createMemoryGroupCoordinator({
    db,
    owners,
    atRest,
    providerID,
    effects,
    ownershipContext: params.ownershipContext,
    legacyCommitJournal: params.legacyCommitJournal,
  })
  bindings.set(db, binding)
  const { groups } = coordinator
  const proofs = binding.proofs
  const ownerKey = physicalRecordKey({
    groupID: ownerDID,
    incarnation: null,
    namespace: 'device-owner',
    recordID: 'current',
  })
  const boundTx = (tx: MemoryTransaction, entry: OwnerEntry): MemoryTransaction => {
    bindMemoryOwner(tx, entry, owners)
    return {
      ...tx,
      providerID,
      onCommit: (hook) => entry.onCommit(hook),
      onRollback: (hook) => entry.onRollback(hook),
    }
  }
  async function prepareOwnerBarrier(entry: OwnerEntry): Promise<void> {
    await entry.enter('prepare')
    const keys = [JSON.stringify(['device', ownerDID])]
    if (entry.scopes.groupID !== null) keys.push(JSON.stringify(['group', entry.scopes.groupID]))
    if (keys.some((key) => !owners.started(key))) {
      await db.completionBarrier(scope(entry.scopes.groupID))
      if (owners.failure !== null) throw owners.failure
      try {
        await db.transact(scope(entry.scopes.groupID), async (tx) => {
          marker(tx, 'device-owner', ownerKey)
          if (entry.scopes.groupID !== null)
            marker(tx, 'group-owner', groupOwnerKey(entry.scopes.groupID))
        })
      } catch (error) {
        if (error instanceof GroupStateConflictError) owners.failStop(error)
        throw error
      }
      for (const key of keys) owners.markStarted(key)
    }
  }
  async function prepareBarrier(entry: OwnerEntry): Promise<void> {
    await prepareOwnerBarrier(entry)
    if (entry.scopes.groupID !== null) await coordinator.activate(entry.scopes.groupID)
  }
  async function prepare(entry: OwnerEntry): Promise<void> {
    await prepareBarrier(entry)
    await entry.enter('work')
  }
  function read<TValue>(work: (tx: MemoryTransaction) => Promise<TValue>): Promise<TValue> {
    return owners.run('read', { ownerDID, groupID: null }, async (entry) => {
      await prepare(entry)
      return await db.transact(scope(null), async (baseTx) => {
        const tx = boundTx(baseTx, entry)
        try {
          const result = await entry.callback(() => work(tx))
          await entry.enter('outcome')
          return result
        } catch (error) {
          entry
            .attempt()
            .revoke(
              owners.failure ??
                new PersistencePhaseError('Read attempt rejected', { cause: error }),
            )
          entry.release()
          throw error
        }
      })
    })
  }
  function table<TValue>(tx: MemoryTransaction, namespace: string) {
    return memoryDeviceTable<TValue>({ tx, atRest, providerID, ownerDID, namespace })
  }
  function unlockedRestore(tx: MemoryTransaction): DeviceStores<MemoryTransaction>['restore'] {
    const rows = table<RestoreWork>(tx, 'device-restore')
    const raw = {
      async load() {
        const ids = rows.ids()
        if (ids.length > 1) throw new GroupStateConflictError('Multiple restore work records')
        if (ids.length === 0) return null
        const work = await rows.load(ids[0] as string)
        if (
          work === null ||
          work.id !== ids[0] ||
          !['invalidate', 'rotate', 'groups'].includes(work.stage) ||
          !Array.isArray(work.remainingGroups) ||
          !work.remainingGroups.every((id) => typeof id === 'string')
        )
          throw new GroupStateConflictError('Invalid restore work')
        return work
      },
      async save(work: RestoreWork | null) {
        const owned = copyStoredValue(work)
        const ids = rows.ids()
        if (owned !== null) {
          if (
            typeof owned.id !== 'string' ||
            !['invalidate', 'rotate', 'groups'].includes(owned.stage) ||
            !Array.isArray(owned.remainingGroups) ||
            !owned.remainingGroups.every((id) => typeof id === 'string')
          )
            throw new GroupStateConflictError('Invalid restore work')
          await rows.save(owned.id, owned)
        }
        for (const id of ids) if (id !== owned?.id) rows.remove(id)
      },
    }
    return raw
  }
  async function load(tx: MemoryTransaction): Promise<DeviceRecord> {
    const value = await table<Omit<DeviceRecord, 'restoreWork'>>(tx, 'device').load('current')
    const owner = marker(tx, 'device-owner', ownerKey)
    if (value === null) {
      if (owner !== null) throw new GroupStateConflictError('Missing device revision record')
      return { revision: 0, mutationID: 'initial', restoreWork: await unlockedRestore(tx).load() }
    }
    if (!sameMarker(value, owner)) throw new GroupStateConflictError('Device ownership conflict')
    return {
      revision: value.revision,
      mutationID: value.mutationID,
      restoreWork: await unlockedRestore(tx).load(),
    }
  }
  function stores(
    tx: MemoryTransaction,
    group: GroupStores<MemoryTransaction> | null,
  ): DeviceStores<MemoryTransaction> {
    const cleanup = table<HubCleanupRow>(tx, 'device-cleanup')
    const rawCleanup: DeviceStores<MemoryTransaction>['cleanup'] = {
      async list() {
        const values: Array<HubCleanupRow> = []
        for (const id of cleanup.ids()) {
          const row = await cleanup.load(id)
          if (row === null || row.ownerDID !== ownerDID || row.id !== id)
            throw new GroupStateConflictError('Cleanup owner or ID mismatch')
          values.push(row)
        }
        return values
      },
      async put(row) {
        const owned = copyStoredValue(row)
        cleanup.ids()
        if (owned.ownerDID !== ownerDID) throw new GroupStateConflictError('Cleanup owner mismatch')
        if (
          typeof owned.sourceID !== 'string' ||
          typeof owned.ref !== 'string' ||
          typeof owned.id !== 'string' ||
          !['ordinary', 'last-resort'].includes(owned.kind)
        )
          throw new GroupStateConflictError('Cleanup source or kind mismatch')
        await cleanup.save(owned.id, owned)
      },
      async remove(id) {
        cleanup.remove(id)
      },
    }
    return {
      tx,
      group,
      ordinary: (sourceID) =>
        createTransactionPackageStores({ tx, atRest, providerID, ownerDID, sourceID }).ordinary,
      lastResort: (sourceID) =>
        createTransactionPackageStores({ tx, atRest, providerID, ownerDID, sourceID }).lastResort,
      cleanup: {
        list: memoryOperation(tx, rawCleanup.list),
        put: memoryOperation(tx, rawCleanup.put, 'side'),
        remove: memoryOperation(tx, rawCleanup.remove, 'side'),
      },
      restore: {
        load: memoryOperation(tx, unlockedRestore(tx).load),
        save: memoryOperation(tx, unlockedRestore(tx).save, 'side'),
      },
    }
  }
  async function prove(mutationID: string, proof: Proof): Promise<'committed' | 'rolled-back'> {
    if (owners.failure !== null) throw owners.failure
    const requestedScope = scope(proof.group?.groupID ?? null)
    await db.completionBarrier(requestedScope)
    if (owners.failure !== null) throw owners.failure
    let markers: { device: GroupOwnerMarker | null; group: GroupOwnerMarker | null }
    try {
      markers = await db.transact(requestedScope, async (tx) => ({
        device: marker(tx, 'device-owner', ownerKey),
        group:
          proof.group === null
            ? null
            : marker(tx, 'group-owner', groupOwnerKey(proof.group.groupID)),
      }))
    } catch (error) {
      if (error instanceof GroupStateConflictError) owners.failStop(error)
      throw error
    }
    // Every touched owner must agree; a single matching marker cannot prove a combined entry.
    const committed =
      markers.device?.mutationID === mutationID &&
      (proof.group === null || markers.group?.mutationID === mutationID)
    const rolledBack =
      sameMarker(markers.device, proof.previousDevice) &&
      (proof.group === null || sameMarker(markers.group, proof.group.previous))
    const outcome = committed ? 'committed' : rolledBack ? 'rolled-back' : undefined
    if (outcome === undefined) {
      const error = new GroupStateConflictError('Device or group ownership conflict')
      owners.failStop(error)
      throw error
    }
    proof.settlement?.settle(outcome)
    proof.outcome = outcome
    return outcome
  }
  async function resolve(mutationID: string): Promise<'committed' | 'rolled-back'> {
    if (owners.current() !== undefined)
      return await owners.run('read', { ownerDID, groupID: null }, async () => 'committed' as const)
    if (owners.failure !== null) throw owners.failure
    const pending = owners.joinProof({ ownerDID }, mutationID)
    if (pending !== null) return await pending
    return await owners.run('read', { ownerDID, groupID: null }, async (entry) => {
      await entry.enter('prepare')
      await db.completionBarrier(scope(null))
      if (owners.failure !== null) throw owners.failure
      let current: GroupOwnerMarker | null
      try {
        current = await db.transact(scope(null), async (tx) => marker(tx, 'device-owner', ownerKey))
      } catch (error) {
        if (error instanceof GroupStateConflictError) owners.failStop(error)
        throw error
      }
      owners.markStarted(JSON.stringify(['device', ownerDID]))
      await entry.enter('outcome')
      if (current?.mutationID === mutationID) return 'committed' as const
      throw new GroupStateUncertainError('Device mutation is superseded or unclassifiable')
    })
  }
  async function transitionOwned<TValue>(
    owned: Parameters<DevicePersistence<MemoryTransaction>['transition']>[0],
    work: (stores: DeviceStores<MemoryTransaction>) => Promise<TValue>,
    entry: OwnerEntry,
    quarantine?: { workID: string; write(tx: MemoryTransaction): Promise<void> },
  ): Promise<TValue> {
    if (owned.group !== null && owned.group.mutationID !== owned.mutationID)
      throw new GroupStateConflictError('Participant mutation ID mismatch')
    let proof: Proof | undefined
    let result!: Awaited<ReturnType<typeof work>>
    try {
      return await db.transact(
        scope(owned.group?.groupID ?? null),
        async (baseTx) => {
          const tx = boundTx(baseTx, entry)
          try {
            const before = await memoryOperation(tx, () => load(tx))()
            if (before.revision !== owned.expectedRevision)
              throw new GroupStateConflictError('Device revision conflict')
            if (
              quarantine !== undefined &&
              (before.restoreWork?.id !== quarantine.workID ||
                owned.group === null ||
                !before.restoreWork.remainingGroups.includes(owned.group.groupID))
            )
              throw new GroupStateConflictError('Undeclared restore quarantine')
            const prior = proofs.get(owned.mutationID)
            if (prior !== undefined && prior.outcome !== 'rolled-back')
              throw new GroupStateConflictError('Mutation ID already used; resolve its proof')
            proof = {
              previousDevice: marker(tx, 'device-owner', ownerKey),
              nextDevice: { revision: before.revision + 1, mutationID: owned.mutationID },
              group:
                owned.group === null
                  ? null
                  : {
                      groupID: owned.group.groupID,
                      previous: marker(tx, 'group-owner', groupOwnerKey(owned.group.groupID)),
                    },
            }
            proofs.set(owned.mutationID, proof)
            if (owned.group === null) {
              result = await entry.callback(() => work(stores(tx, null)))
              await entry.enter('finalise')
              await entry.enter('effects')
              await entry.enter('account')
            } else if (quarantine !== undefined) {
              await quarantine.write(tx)
            } else {
              result = await coordinator.transitionInTransaction(
                tx,
                owned.group,
                async (group) => await work(stores(tx, group)),
              )
            }
            const nextDevice = proof.nextDevice
            await coordinateMemoryTransaction(tx, async (tx) => {
              tx.rows['device-owner']?.set(ownerKey, nextDevice)
              await table<Omit<DeviceRecord, 'restoreWork'>>(tx, 'device').save(
                'current',
                nextDevice,
              )
            })
            if (entry.rollbackOnly)
              throw new GroupStateConflictError('Transaction is rollback-only')
            return result
          } catch (error) {
            entry
              .attempt()
              .revoke(
                owners.failure ??
                  new PersistencePhaseError('Transition attempt rejected', { cause: error }),
              )
            throw error
          } finally {
            if (owners.failure === null) await entry.enter('outcome')
          }
        },
        {
          onUnknown(settlement) {
            if (proof !== undefined) {
              proof.settlement = settlement
              const retainedProof = proof
              void entry.retain(() => prove(owned.mutationID, retainedProof))
            }
          },
        },
      )
    } catch (error) {
      if (!(error instanceof StorageOutcomeUnknownError)) {
        if (proof !== undefined) proof.outcome = 'rolled-back'
        throw error
      }
      const pending = owners.joinProof({ ownerDID }, owned.mutationID)
      if (pending !== null && (await pending) === 'committed') return result
      throw error
    } finally {
      if (proof !== undefined && proof.outcome === undefined && proof.settlement === undefined)
        proof.outcome = 'committed'
      if (proof?.settlement === undefined && owners.failure === null && entry.phase === 'outcome')
        entry.settle(proof?.outcome ?? 'rolled-back')
    }
  }
  const device: DevicePersistence<MemoryTransaction> = {
    providerID,
    ownerDID,
    groups,
    load: () => read((tx) => memoryOperation(tx, () => load(tx))()),
    transition(change, work) {
      const owned = copyStoredValue(change)
      return owners.run(
        owned.group === null ? 'transition' : 'combined',
        { ownerDID, groupID: owned.group?.groupID ?? null },
        async (entry) => {
          await prepare(entry)
          return transitionOwned(owned, work, entry)
        },
        { mutationID: owned.mutationID },
      )
    },
    resolve,
  }
  const groupCapability = entryCapability(groups)
  const bindingIdentity = coordinatorBinding(groups)
  if (groupCapability === null || bindingIdentity === null)
    throw new GroupStateConflictError('Missing group coordinator binding')
  const capability: DeviceEntryCapability<MemoryTransaction> = {
    assertRoot: () => groupCapability.assertRoot(),
    quarantineRestoredGroup(request) {
      groupCapability.assertRoot()
      const { workID, groupID } = copyStoredValue(request)
      const mutationID = crypto.randomUUID()
      return owners.run(
        'combined',
        { ownerDID, groupID },
        async (entry) => {
          try {
            await prepareOwnerBarrier(entry)
            const tx = createMemoryPrepareTransaction({
              rows: db.snapshot(),
              entry,
              owners,
              groupID,
              devicePackages: true,
              providerID,
            })
            const device = await memoryOperation(tx, () => load(tx))()
            if (
              device.restoreWork?.id !== workID ||
              !device.restoreWork.remainingGroups.includes(groupID)
            )
              throw new GroupStateConflictError('Undeclared restore quarantine')
            const reads = coordinator.prepareReads(entry, groupID)
            const life = await reads.lifetime()
            if (life === null) throw new GroupStateConflictError('Missing restored group')
            let empty = true
            for (let incarnation = 1; incarnation <= life.latestIncarnation; incarnation++)
              if ((await reads.outbox(incarnation)).length > 0) empty = false
            if (life.restorePending && empty) {
              await entry.enter('outcome')
              entry.settle('committed')
              return
            }
            const group = {
              groupID,
              mutationID,
              expected: { revision: life.revision, activeIncarnation: life.activeIncarnation },
            }
            const write = coordinator.prepareRestoreQuarantine(entry, { workID, change: group })
            await entry.enter('work')
            await transitionOwned(
              { mutationID, expectedRevision: device.revision, group },
              async () => {},
              entry,
              { workID, write },
            )
          } catch (error) {
            entry
              .attempt()
              .revoke(
                owners.failure ??
                  new PersistencePhaseError('Restore quarantine rejected', { cause: error }),
              )
            throw error
          }
        },
        { mutationID },
      )
    },
    read(work) {
      return owners.run('read', { ownerDID, groupID: null }, async (entry) => {
        try {
          await prepareBarrier(entry)
          const tx = createMemoryPrepareTransaction({
            rows: db.snapshot(),
            entry,
            owners,
            groupID: null,
            devicePackages: true,
            providerID,
          })
          const result = await entry.callback(() => work(stores(tx, null)))
          await entry.enter('outcome')
          return result
        } catch (error) {
          entry
            .attempt()
            .revoke(
              owners.failure ?? new PersistencePhaseError('Device read rejected', { cause: error }),
            )
          entry.release()
          throw error
        }
      })
    },
    readCombined(groupID, work) {
      return owners.run('read', { ownerDID, groupID }, async (entry) => {
        try {
          await prepareBarrier(entry)
          const tx = createMemoryPrepareTransaction({
            rows: db.snapshot(),
            entry,
            owners,
            groupID,
            devicePackages: true,
            providerID,
          })
          const result = await entry.callback(() =>
            work({
              device: memoryOperation(tx, () => load(tx)),
              ordinarySources: (ref) =>
                ordinaryPackageSources({ tx, atRest, providerID, ownerDID }, ref),
              group: coordinator.prepareReads(entry, groupID),
              ordinary: (sourceID) => {
                const port = stores(tx, null).ordinary(sourceID)
                return { list: port.list, receipt: port.receipt }
              },
              lastResort: (sourceID) => {
                const port = stores(tx, null).lastResort(sourceID)
                return { list: port.list, receipt: port.receipt }
              },
            }),
          )
          entry.attempt().assertLive()
          await entry.enter('outcome')
          return result
        } catch (error) {
          entry
            .attempt()
            .revoke(
              owners.failure ??
                new PersistencePhaseError('Destination read rejected', { cause: error }),
            )
          entry.release()
          throw error
        }
      })
    },
    runCombined(request, prepare, work) {
      // AbortSignal is a live capability, not stored data.
      const owned = { groupID: request.groupID, mutationID: request.mutationID }
      const signal = request.signal
      return owners.run(
        'combined',
        { ownerDID, groupID: owned.groupID },
        async (entry) => {
          try {
            await prepareBarrier(entry)
            const tx = createMemoryPrepareTransaction({
              rows: db.snapshot(),
              entry,
              owners,
              groupID: owned.groupID,
              devicePackages: true,
              providerID,
            })
            const closing = coordinator.closingPreparation(entry, owned)
            const attempt = entry.attempt()
            let cancel!: () => void
            const cancelled = new Promise<never>((_resolve, reject) => {
              cancel = () => reject(signal?.aborted ? signal.reason : attempt.signal.reason)
              attempt.signal.addEventListener('abort', cancel, { once: true })
              if (attempt.revoked) cancel()
            })
            const prepared = await Promise.race([
              toPromise(() =>
                entry.callback(() =>
                  prepare(
                    {
                      device: memoryOperation(tx, () => load(tx)),
                      ordinarySources: (ref) =>
                        ordinaryPackageSources({ tx, atRest, providerID, ownerDID }, ref),
                      group: coordinator.prepareReads(entry, owned.groupID),
                      ordinary: (sourceID) => {
                        const port = stores(tx, null).ordinary(sourceID)
                        return { list: port.list, receipt: port.receipt }
                      },
                      lastResort: (sourceID) => {
                        const port = stores(tx, null).lastResort(sourceID)
                        return { list: port.list, receipt: port.receipt }
                      },
                    },
                    closing.closing,
                  ),
                ),
              ),
              cancelled,
            ]).finally(() => attempt.signal.removeEventListener('abort', cancel))
            const change = entry.callback(() => ({
              mutationID: owned.mutationID,
              expectedRevision: prepared.expectedDeviceRevision,
              group: { ...owned, expected: copyStoredValue(prepared.expected) },
            }))
            const value = entry.callback(() => closing.consume(prepared))
            await entry.enter('work')
            attempt.assertLive()
            if (entry.rollbackOnly) throw new GroupStateConflictError('Prepare is rollback-only')
            return await transitionOwned(change, (stores) => work(stores, value), entry)
          } catch (error) {
            entry
              .attempt()
              .revoke(
                owners.failure ??
                  new PersistencePhaseError('Combined prepare rejected', { cause: error }),
              )
            throw error
          }
        },
        { mutationID: owned.mutationID, signal },
      )
    },
  }
  bindDeviceEntryCapability({ device, capability, coordinatorBinding: bindingIdentity })
  bindMemoryPackageReads(device, (work) => read((tx) => work(stores(tx, null))))
  return device
}
