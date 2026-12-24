import { normalizeDID } from '@kokuin/token'
import {
  DEVICE_ENTRY_TYPE,
  type DeviceValue,
  type GroupAnchor,
  type GroupHandle,
  type GroupHandleEvents,
  type LedgerLogEntry,
  readGroupAnchor,
  revocationOf,
  type SendAdmission,
} from '@kumiai/mls'
import { toB64U } from '@sozai/codec'
import { EventEmitter } from '@sozai/event'

import type { DecryptFailure } from './encryptor.js'
import type { GroupStateVersion } from './group-state-store.js'
import type { RegistryCore } from './registry-core.js'
import type { RegistryDurableOpen } from './registry-durable-open.js'
import type { RegistryLifecycle } from './registry-lifecycle.js'
import type { RegistrySenderLease } from './registry-sender-lease.js'
import {
  type AdoptionEvents,
  type ControlSnapshot,
  type EpochChangeListener,
  type InstallCommittedIntentParams,
  MissingGroupMLSStateError,
  NoPublishedAdmissionError,
  type PublishEpochParams,
  type PublishedControlSnapshot,
  type RegistryHandleEvents,
  type StateMismatch,
} from './registry-types.js'

export type RegistrySnapshotsParams<TScope> = {
  durableOpen: RegistryDurableOpen<TScope>
  core: RegistryCore<TScope>
  lifecycle: RegistryLifecycle<TScope>
  senderLease: RegistrySenderLease<TScope>
}

type PublishedTree = {
  epoch: bigint
  lineage: number
  treeHash: string
}

export class RegistrySnapshots<TScope> {
  #params: RegistrySnapshotsParams<TScope>
  #handleEvents = new EventEmitter<RegistryHandleEvents>()
  #controlSnapshots: Map<string, PublishedControlSnapshot> = new Map()
  #committedAbsent: Set<string> = new Set()
  #publishedVersions: Map<string, GroupStateVersion> = new Map()
  #epochs: Map<string, number> = new Map()
  #admissions: Map<string, SendAdmission> = new Map()
  #unavailableEpochs: Set<string> = new Set()
  #stateMismatchListeners: Set<(mismatch: StateMismatch) => void> = new Set()
  #decryptFailureListeners: Set<(failure: DecryptFailure) => void> = new Set()
  #publishedTrees: Map<string, PublishedTree> = new Map()
  #epochListeners: Set<EpochChangeListener> = new Set()
  #lineages: Map<string, number> = new Map()
  #displacedListeners: Set<(groupID: string) => void> = new Set()

  constructor(params: RegistrySnapshotsParams<TScope>) {
    this.#params = params
  }

  get committedAbsent() {
    return this.#committedAbsent
  }

  get publishedVersions() {
    return this.#publishedVersions
  }

  get lineages() {
    return this.#lineages
  }

  onHandleEvent<Event extends keyof RegistryHandleEvents>(
    name: Event,
    listener: (event: RegistryHandleEvents[Event]) => void,
  ): () => void {
    return this.#handleEvents.on(name, listener)
  }

  adoptionDelta(
    before: { epoch: bigint; entries: Set<string> },
    after: GroupHandle,
  ): AdoptionEvents {
    const delta: AdoptionEvents = { revoked: [], beacons: [] }
    if (after.epoch <= before.epoch) return delta
    const prior = before.entries
    const revoked: GroupHandleEvents['deviceRevoked'] = []
    for (const held of after.ledger) {
      if (prior.has(held.entryID) || held.verified.entry.type !== DEVICE_ENTRY_TYPE) continue
      const entry = held.verified.entry
      const value = entry.value as DeviceValue
      if (value.op === 'revoke' || value.op === 'reset') {
        for (const effect of value.revoked ?? []) {
          const device = normalizeDID(effect.did)
          const record = revocationOf({ group: after, did: device })
          if (record != null) revoked.push({ device, ...record })
        }
      } else if (value.op === 'beacon' && value.logLength != null && value.headDigest != null) {
        delta.beacons.push({
          controller: normalizeDID(entry.subject),
          logLength: value.logLength,
          headDigest: value.headDigest,
        })
      }
    }
    delta.revoked = revoked
    return delta
  }

  notifyAdopted(groupID: string, delta: AdoptionEvents): void {
    for (const data of delta.beacons)
      this.#handleEvents.fire('controllerBeaconChanged', { groupID, data })
    if (delta.revoked.length > 0)
      this.#handleEvents.fire('deviceRevoked', { groupID, data: delta.revoked })
  }

  async readControlSnapshot(
    groupID: string,
    options?: { scope?: TScope },
  ): Promise<ControlSnapshot> {
    this.#params.durableOpen.throwIfUncertainOpen(groupID)
    const intent = this.#params.core.entries.get(groupID)?.intent
    if (intent != null && intent.scope === options?.scope) {
      if (intent.deleted || intent.handle == null) throw new MissingGroupMLSStateError(groupID)
      return this.#copyControlSnapshot(this.#makeControlSnapshot(intent.handle))
    }
    const published = this.#controlSnapshots.get(groupID)
    if (published != null) return this.#copyControlSnapshot(published.value)
    if (this.#committedAbsent.has(groupID) && options?.scope == null) {
      throw new MissingGroupMLSStateError(groupID)
    }
    const scope = options?.scope ?? this.#params.core.scopes.base
    if (scope !== this.#params.core.scopes.base) {
      const restored = await this.#params.lifecycle.restoreShared({
        scope,
        groupID,
        generation: this.#params.core.generation(groupID),
      })
      this.#params.durableOpen.throwIfUncertainOpen(groupID)
      return this.#copyControlSnapshot(this.#makeControlSnapshot(restored.handle))
    }
    const deadline = this.#params.core.runtime.monotonicNow() + this.#params.core.mutexTimeoutMs
    for (;;) {
      const generation = this.#params.core.generation(groupID)
      await this.#params.lifecycle.restoreShared({ scope, groupID, generation })
      this.#params.durableOpen.throwIfUncertainOpen(groupID)
      if (this.#params.core.generation(groupID) !== generation) {
        if (this.#params.core.runtime.monotonicNow() >= deadline) {
          throw new Error(`Group ${groupID} control snapshot was invalidated repeatedly`)
        }
        continue
      }
      const current = this.#controlSnapshots.get(groupID)
      if (current != null) return this.#copyControlSnapshot(current.value)
      if (this.#committedAbsent.has(groupID)) {
        throw new MissingGroupMLSStateError(groupID)
      }
      if (this.#params.core.runtime.monotonicNow() >= deadline) {
        throw new Error(`Group ${groupID} control snapshot was not published`)
      }
    }
  }

  #copyControlSnapshot(snapshot: ControlSnapshot): ControlSnapshot {
    return {
      get capabilityTokens() {
        return new Map(snapshot.capabilityTokens)
      },
      get anchor() {
        return snapshot.anchor == null
          ? null
          : (JSON.parse(JSON.stringify(snapshot.anchor)) as GroupAnchor)
      },
      get roster() {
        return { roles: new Map(snapshot.roster.roles) }
      },
      get hub() {
        return snapshot.hub == null ? null : { ...snapshot.hub }
      },
      get ledger() {
        return JSON.parse(JSON.stringify(snapshot.ledger)) as Array<LedgerLogEntry>
      },
      get bindings() {
        return new Map(
          Array.from(snapshot.bindings, ([did, binding]) => [did, structuredClone(binding)]),
        )
      },
      get revokedDIDs() {
        return new Set(snapshot.revokedDIDs)
      },
      get terminalRevokedDIDs() {
        return new Set(snapshot.terminalRevokedDIDs)
      },
      get memberLongForms() {
        return new Map(snapshot.memberLongForms)
      },
    }
  }

  #publishControlSnapshot(groupID: string, handle: GroupHandle): ControlSnapshot {
    const roster = handle.roster
    const ledger = handle.ledger
    const previous = this.#controlSnapshots.get(groupID)
    if (
      previous?.handle === handle &&
      previous.roster === roster &&
      previous.ledger === ledger &&
      previous.epoch === handle.epoch
    ) {
      return previous.value
    }
    const value = this.#makeControlSnapshot(handle)
    this.#controlSnapshots.set(groupID, {
      handle,
      roster,
      ledger,
      epoch: handle.epoch,
      value,
    })
    return value
  }

  isBehindPublished(groupID: string, version: GroupStateVersion | null): boolean {
    const published = this.#publishedVersions.get(groupID)
    if (published == null) return false
    return (
      version == null ||
      version.epoch < published.epoch ||
      (version.epoch === published.epoch && version.stateVersion < published.stateVersion)
    )
  }

  publishCommitted(
    groupID: string,
    state:
      | { handle: GroupHandle; version: GroupStateVersion; senderHWM?: number }
      | { handle: null; version: GroupStateVersion | null },
  ): boolean {
    const version = state.version
    if (this.isBehindPublished(groupID, version)) return false
    if (version != null) this.#publishedVersions.set(groupID, version)
    if (state.handle == null) {
      const entry = this.#params.core.entries.get(groupID)
      entry?.receiverTimer?.cancel()
      this.#params.core.entries.delete(groupID)
      this.#controlSnapshots.delete(groupID)
      this.#admissions.delete(groupID)
      this.#unavailableEpochs.delete(groupID)
      this.#publishedTrees.delete(groupID)
      this.#committedAbsent.add(groupID)
      this.#params.core.generations.set(groupID, this.#params.core.generation(groupID) + 1)
      return true
    }
    if (version == null) return false
    const resolver = this.#params.core.resolverFor(this.#params.core.scopes.base)
    if (resolver != null) state.handle.setControllerChainResolver(resolver)
    const entry = this.#params.core.getOrCreateEntry(groupID)
    const replacing = entry.handle !== state.handle
    entry.handle = state.handle
    if (replacing) {
      entry.receiverDirty = 0
      entry.receiverGenerationRanges.clear()
      entry.receiverSpentGenerations.clear()
    }
    if (state.senderHWM != null)
      this.#params.senderLease.observe({ groupID, epoch: version.epoch, hwm: state.senderHWM })
    entry.durableEpoch = version.epoch
    entry.durableVersion = version.stateVersion
    this.#committedAbsent.delete(groupID)
    let members: ReadonlySet<string>
    try {
      members = new Set(this.#publishControlSnapshot(groupID, state.handle).memberLongForms.keys())
    } catch (error) {
      this.#publishEpoch({ groupID, handle: state.handle })
      throw error
    }
    this.#publishEpoch({ groupID, handle: state.handle, members })
    return true
  }

  #makeControlSnapshot(handle: GroupHandle): ControlSnapshot {
    const roster = handle.roster
    const ledger = handle.ledger
    const members = handle.listMembers()
    return {
      anchor: readGroupAnchor(handle),
      capabilityTokens: new Map(handle.capabilityTokens),
      bindings: new Map(
        members.flatMap((member) => {
          const did = normalizeDID(member.id)
          const binding = handle.bindingOfDID(did)
          return binding == null ? [] : [[did, binding] as const]
        }),
      ),
      revokedDIDs: new Set(handle.revokedDevices().map(({ device }) => normalizeDID(device))),
      terminalRevokedDIDs: new Set(
        [...handle.registry.devices]
          .filter(
            ([, record]) =>
              record.status === 'revoked' &&
              (record.reason !== 'reset' || record.cascadedFrom != null),
          )
          .map(([device]) => normalizeDID(device)),
      ),
      roster: { roles: new Map(roster.roles) },
      hub: handle.hub,
      ledger: ledger.slice(),
      memberLongForms: new Map(members.map((member) => [normalizeDID(member.id), member.longForm])),
    }
  }

  groupEpoch(groupID: string): number | null {
    return this.#epochs.get(groupID) ?? null
  }

  handleLineage(groupID: string): number {
    return this.#lineages.get(groupID) ?? 0
  }

  onHandleDisplaced(listener: (groupID: string) => void): () => void {
    this.#displacedListeners.add(listener)
    return () => {
      this.#displacedListeners.delete(listener)
    }
  }

  notifyDisplaced(groupID: string): void {
    for (const listener of this.#displacedListeners) {
      try {
        listener(groupID)
      } catch (error) {
        this.#params.core.logger.warn('handle-displaced listener threw', { groupID, error })
      }
    }
  }

  groupAdmission(groupID: string): SendAdmission {
    const admission = this.#admissions.get(groupID)
    if (admission == null) throw new NoPublishedAdmissionError(groupID)
    return { ...admission }
  }

  onEpochChanged(listener: EpochChangeListener): () => void {
    this.#epochListeners.add(listener)
    return () => {
      this.#epochListeners.delete(listener)
    }
  }

  onDecryptFailure(listener: (failure: DecryptFailure) => void): () => void {
    this.#decryptFailureListeners.add(listener)
    return () => {
      this.#decryptFailureListeners.delete(listener)
    }
  }

  reportDecryptFailure(failure: DecryptFailure): void {
    for (const listener of this.#decryptFailureListeners) {
      try {
        listener(failure)
      } catch (error) {
        this.#params.core.logger.warn('decrypt-failure listener threw', {
          groupID: failure.groupID,
          error,
        })
      }
    }
  }

  onStateMismatch(listener: (mismatch: StateMismatch) => void): () => void {
    this.#stateMismatchListeners.add(listener)
    return () => {
      this.#stateMismatchListeners.delete(listener)
    }
  }

  reportStateMismatch(mismatch: StateMismatch): void {
    for (const listener of this.#stateMismatchListeners) {
      try {
        listener(mismatch)
      } catch (error) {
        this.#params.core.logger.warn('state-mismatch listener threw', {
          groupID: mismatch.groupID,
          error,
        })
      }
    }
  }

  #publishEpoch({ groupID, handle, members }: PublishEpochParams): void {
    const epoch = Number(handle.epoch)
    const previous = this.#epochs.get(groupID)
    const recovering = this.#unavailableEpochs.has(groupID)
    const published = this.#publishedTrees.get(groupID)
    const tree: PublishedTree = {
      epoch: handle.epoch,
      lineage: this.handleLineage(groupID),
      treeHash: toB64U(handle.treeHash),
    }
    this.#admissions.set(groupID, handle.sendAdmission())
    this.#epochs.set(groupID, epoch)
    this.#publishedTrees.set(groupID, tree)
    const sameLineage = published?.lineage === tree.lineage
    if (sameLineage && published.epoch === tree.epoch && published.treeHash !== tree.treeHash)
      this.notifyDisplaced(groupID)
    if (members === undefined) this.#unavailableEpochs.add(groupID)
    else this.#unavailableEpochs.delete(groupID)
    if (
      previous === undefined ||
      (previous === epoch && (members === undefined ? recovering : !recovering))
    ) {
      return
    }
    const transition = handle.lastTransition
    const changes =
      members !== undefined &&
      !recovering &&
      sameLineage &&
      transition?.groupID === groupID &&
      transition.fromEpoch === published.epoch &&
      transition.fromTreeHash === published.treeHash &&
      transition.toEpoch === tree.epoch
        ? transition.changes
        : null
    for (const listener of this.#epochListeners) {
      try {
        listener(groupID, epoch, members, changes)
      } catch (error) {
        this.#params.core.logger.warn('epoch-change listener threw', { groupID, epoch, error })
      }
    }
  }

  invalidate(groupID: string): void {
    const entry = this.#params.core.entries.get(groupID)
    if (entry?.uncertainOpen != null) {
      this.#controlSnapshots.delete(groupID)
      this.#committedAbsent.delete(groupID)
      return
    }
    entry?.receiverTimer?.cancel()
    this.#params.core.entries.delete(groupID)
    this.#controlSnapshots.delete(groupID)
    this.#committedAbsent.delete(groupID)
    this.#params.core.generations.set(groupID, this.#params.core.generation(groupID) + 1)
  }

  forget(groupID: string): void {
    this.invalidate(groupID)
    this.#publishedVersions.delete(groupID)
    this.#params.senderLease.releaseUnused(groupID)
  }

  installCommittedIntent({ groupID, entry, intent }: InstallCommittedIntentParams<TScope>): void {
    if (this.#params.core.entries.get(groupID) !== entry || intent.handle == null) return
    if (
      this.publishCommitted(groupID, {
        handle: intent.handle,
        version: { epoch: intent.epoch, stateVersion: intent.version },
      })
    ) {
      this.#params.core.generations.set(groupID, this.#params.core.generation(groupID) + 1)
      this.notifyAdopted(groupID, intent.adoption)
      intent.handle.confirmAdopted()
    }
  }
}
