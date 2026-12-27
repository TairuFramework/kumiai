import { CAPABILITY_DIGEST_PATTERN } from '@kokuin/capability'
import {
  type ControllerLog,
  digestOf,
  isControllerLog,
  isKeyTarget,
  resolveBranches,
} from '@kokuin/controller'
import { type CryptoOptions, normalizeDID } from '@kokuin/token'

import type { GroupAnchor } from './anchor.js'
import { readCapability } from './capability.js'
import { resolveToken, type TokenLookup } from './capability-tokens.js'
import { ingestControllerLog } from './controller-ingest.js'
import {
  foldChain,
  foldControllerLog,
  memberDropIndices,
  memberTombstoneIndices,
  revokeIndices,
} from './controller-log.js'
import { checkCreatorRule } from './creator-rule.js'
import type { MLSCredentialIdentity } from './credential.js'
import {
  type ControllerHeadResolutionOptions,
  createControllerHeadCache,
  resolveControllerHead,
} from './embedded-resolver.js'
import { LeaveEntryError, RecoveryKnowledgeError, RevokeProofError } from './errors.js'
import type { FoldDrop, FoldInput } from './fold.js'
import type { GroupHandle } from './group-handle.js'
import { checkHubEntry, HUB_ENTRY_TYPE, type HubValue } from './hub-entry.js'
import { applyLeaveEntry, isLeaveValue, type LeaveRecord } from './leaving.js'
import type { VerifiedLedgerEntry } from './ledger.js'
import { authenticateLifecycleProof } from './lifecycle-proof.js'
import {
  claimsFor,
  type EffectClaim,
  type ProofRef,
  type RemovedEffect,
  type RemovedMember,
} from './member-root.js'
import { REMOVAL_ENTRY_TYPE } from './removal-entry.js'
import { isRemovedManager } from './removed-manager.js'
import {
  adminCount,
  ROLE_ENTRY_TYPE,
  type RoleValue,
  type RosterState,
  roleReducer,
} from './roster.js'
import type { YieldOptions } from './types.js'

export const DEVICE_ENTRY_TYPE = 'kumiai.device'

export type DeviceOp =
  | 'register'
  | 'add'
  | 'revoke'
  | 'label'
  | 'beacon'
  | 'reset'
  | 'clock'
  | 'log'
  | 'seed'
  | 'leave'
  | 'left'

export type DeviceValue = {
  op: DeviceOp
  leave?: string
  controller?: string
  label?: string
  capability?: string
  proof?: ControllerLog
  effects?: Array<EffectClaim>
  removed?: Array<RemovedEffect>
  survivors?: Array<string>
  revoked?: Array<RevokedEffect>
  time?: number
  attest?: true
  logLength?: number
  headDigest?: string
}

export type RevokedEffect = { did: string; cascadedFrom?: string }

export type Revocation = {
  controller: string
  proofRef: ProofRef
  reason?: 'reset'
  cascadedFrom?: string
}

export type DeviceRecord = {
  controller: string
  status: 'active' | 'revoked'
  label?: string
  proofRef?: ProofRef
  reason?: 'reset'
  cascadedFrom?: string
}

export type ControllerProjection = {
  recordedLog?: ControllerLog
  genFloor: number
  timeFloor: number
  attestations: ReadonlyMap<string, number>
  removedMembers: ReadonlyMap<string, RemovedMember>
  survivorGrants: ReadonlyMap<string, string>
  beacon?: ControllerBeacon
}

export function controllerProjection(): ControllerProjection {
  return {
    genFloor: 0,
    timeFloor: 0,
    attestations: new Map(),
    removedMembers: new Map(),
    survivorGrants: new Map(),
  }
}

export type ControllerBeacon = { logLength: number; headDigest: string }

export type DeviceRegistry = {
  leaves: ReadonlyMap<string, LeaveRecord>
  devices: ReadonlyMap<string, DeviceRecord>
  controllers: ReadonlyMap<string, ControllerProjection>
}

export function registrySeed(): DeviceRegistry {
  return { devices: new Map(), controllers: new Map(), leaves: new Map() }
}

export function isDeviceValue(value: unknown): value is DeviceValue {
  if (value == null || typeof value !== 'object') return false
  const v = value as Record<string, unknown>
  if (v.op === 'leave' || v.op === 'left') return isLeaveValue(value)
  if (
    v.op !== 'register' &&
    v.op !== 'add' &&
    v.op !== 'revoke' &&
    v.op !== 'label' &&
    v.op !== 'beacon' &&
    v.op !== 'reset' &&
    v.op !== 'clock' &&
    v.op !== 'log' &&
    v.op !== 'seed'
  ) {
    return false
  }
  const logBearing = v.op === 'log' || v.op === 'seed'
  const proofBearing =
    logBearing || v.op === 'reset' || (v.op === 'revoke' && v.proof !== undefined)
  if (
    !proofBearing &&
    ('proof' in v || 'revoked' in v || 'effects' in v || 'removed' in v || 'survivors' in v)
  )
    return false
  if (
    logBearing &&
    (!isControllerLog(v.proof) ||
      'revoked' in v ||
      'effects' in v ||
      'removed' in v ||
      'survivors' in v ||
      'capability' in v)
  )
    return false
  if ((v.op === 'register' || v.op === 'add') && typeof v.controller !== 'string') return false
  if (v.op === 'beacon' && (typeof v.logLength !== 'number' || typeof v.headDigest !== 'string')) {
    return false
  }
  if (v.label !== undefined && typeof v.label !== 'string') return false
  if (v.controller !== undefined && typeof v.controller !== 'string') return false
  if (v.capability !== undefined && typeof v.capability !== 'string') return false
  if (v.logLength !== undefined && typeof v.logLength !== 'number') return false
  if (v.headDigest !== undefined && typeof v.headDigest !== 'string') return false
  if (v.time !== undefined && (typeof v.time !== 'number' || !Number.isFinite(v.time))) return false
  if (v.proof !== undefined && !isControllerLog(v.proof)) return false
  if (
    v.revoked !== undefined &&
    (!Array.isArray(v.revoked) ||
      v.revoked.some((effect: unknown) => {
        if (effect == null || typeof effect !== 'object') return true
        const record = effect as Record<string, unknown>
        return (
          typeof record.did !== 'string' ||
          (record.cascadedFrom !== undefined && typeof record.cascadedFrom !== 'string')
        )
      }))
  )
    return false
  if (v.op === 'clock' && typeof v.time !== 'number') return false
  if (v.attest !== undefined && (v.op !== 'clock' || v.attest !== true)) return false
  if (
    !logBearing &&
    (v.op === 'reset' || v.proof !== undefined) &&
    (!isControllerLog(v.proof) ||
      !Array.isArray(v.revoked) ||
      !Array.isArray(v.effects) ||
      !Array.isArray(v.removed))
  )
    return false
  if (
    v.effects !== undefined &&
    (!Array.isArray(v.effects) ||
      v.effects.some((claim: unknown) => {
        if (claim == null || typeof claim !== 'object') return true
        const c = claim as Record<string, unknown>
        if (
          c.kind === 'deny'
            ? typeof c.did !== 'string'
            : c.kind !== 'remove' ||
              c.member == null ||
              typeof c.member !== 'object' ||
              typeof (c.member as Record<string, unknown>).did !== 'string' ||
              typeof (c.member as Record<string, unknown>).add !== 'string'
        )
          return true
        if (c.ref == null || typeof c.ref !== 'object') return true
        const ref = c.ref as Record<string, unknown>
        const keys = Object.keys(ref)
        return !(
          (keys.length === 1 &&
            ((Number.isInteger(ref.chainIndex) && (ref.chainIndex as number) >= 0) ||
              (Number.isInteger(ref.snapshot) && (ref.snapshot as number) >= 0))) ||
          (typeof ref.event === 'string' &&
            keys.every((key) => key === 'event' || key === 'epoch') &&
            (ref.epoch === undefined || typeof ref.epoch === 'string'))
        )
      }))
  )
    return false
  if (
    v.removed !== undefined &&
    (!Array.isArray(v.removed) ||
      v.removed.some(
        (effect: unknown) =>
          effect == null ||
          typeof effect !== 'object' ||
          typeof (effect as Record<string, unknown>).did !== 'string' ||
          typeof (effect as Record<string, unknown>).cascadedFrom !== 'string',
      ))
  )
    return false
  if (
    v.survivors !== undefined &&
    (!Array.isArray(v.survivors) ||
      v.survivors.some(
        (raw: unknown) => typeof raw !== 'string' || !CAPABILITY_DIGEST_PATTERN.test(raw),
      ))
  )
    return false
  return true
}

export function isLifecycleDeviceValue(value: DeviceValue): boolean {
  if (!isDeviceValue(value) || ('leave' in value && value.op !== 'left')) return false
  return (
    value.op === 'leave' ||
    value.op === 'left' ||
    value.op === 'beacon' ||
    value.op === 'clock' ||
    value.op === 'log' ||
    value.op === 'seed' ||
    ((value.op === 'revoke' || value.op === 'reset') &&
      value.proof !== undefined &&
      value.revoked !== undefined &&
      value.capability === undefined)
  )
}

export type RegistryApplyParams = {
  tokens: TokenLookup
  verified: VerifiedLedgerEntry<DeviceValue>
  state: DeviceRegistry
  controllerID?: string
  entryID?: string
  options?: ControllerHeadResolutionOptions & CryptoOptions & YieldOptions
}

export async function registryApply({
  tokens,
  verified,
  state,
  controllerID,
  entryID,
  options,
}: RegistryApplyParams): Promise<DeviceRegistry> {
  options = {
    ...options,
    controllerHeadCache: options?.controllerHeadCache ?? createControllerHeadCache(),
  }
  const subject = normalizeDID(verified.entry.subject)
  const value = verified.entry.value
  if (value.op === 'leave' || value.op === 'left') {
    if (controllerID == null) throw new LeaveEntryError('controller-required')
    if (entryID == null || !isLeaveValue(value)) throw new LeaveEntryError('malformed')
    return applyLeaveEntry({
      registry: state,
      controller: controllerID,
      verified: { ...verified, entry: { ...verified.entry, value } },
      entryID,
    })
  }
  const devices = new Map(state.devices)
  const controllers = new Map(state.controllers)
  const existing = devices.get(subject)
  if (
    controllerID != null &&
    (value.op === 'reset' ||
      value.op === 'revoke' ||
      value.op === 'clock' ||
      value.op === 'log' ||
      value.op === 'seed')
  ) {
    const controller = normalizeDID(controllerID)
    if (await isRemovedManager({ registry: state, controller, did: verified.issuer, ...options }))
      throw new RevokeProofError('effects-mismatch')
    const previous = controllers.get(controller) ?? controllerProjection()
    if (value.op === 'clock') {
      if (value.attest === true) {
        const folded =
          previous.recordedLog == null
            ? undefined
            : await foldControllerLog({ did: controller, log: previous.recordedLog, options })
        const member = folded?.ok
          ? [...folded.head.members.values()].find(
              (member) =>
                member.effective && normalizeDID(member.did) === normalizeDID(verified.issuer),
            )
          : undefined
        if (member == null) throw new RevokeProofError('effects-mismatch')
        const attestations = new Map(previous.attestations)
        attestations.set(
          member.key,
          Math.max(attestations.get(member.key) ?? 0, value.time as number),
        )
        controllers.set(controller, { ...previous, attestations })
      } else {
        controllers.set(controller, {
          ...previous,
          timeFloor: Math.max(previous.timeFloor, value.time as number),
        })
      }
    } else {
      const effect = await authenticateLifecycleProof({
        controllerID: controller,
        verified,
        registry: state,
        options,
      })
      let projection = {
        ...previous,
        recordedLog: effect.recordedLog,
        genFloor: effect.genFloor,
      }
      if (value.op === 'seed')
        projection = await seedEffects({ controller, devices, projection, options })
      controllers.set(controller, projection)
      const resetRef = effect.resetRef
      const denials = new Map(
        (value.effects ?? []).flatMap((claim) =>
          claim.kind === 'deny' ? [[normalizeDID(claim.did), claim.ref] as const] : [],
        ),
      )
      for (const revoked of value.revoked ?? []) {
        const did = normalizeDID(revoked.did)
        const held = devices.get(did)
        if (held?.status === 'revoked' && (value.op === 'reset' || !isResetOnly(held))) continue
        const proofRef = denials.get(normalizeDID(revoked.cascadedFrom ?? did)) ?? resetRef
        if (proofRef == null) throw new RevokeProofError('effects-mismatch')
        devices.set(did, {
          controller,
          status: 'revoked',
          proofRef,
          ...(value.op === 'reset' ? { reason: 'reset' as const } : {}),
          ...(revoked.cascadedFrom == null
            ? {}
            : { cascadedFrom: normalizeDID(revoked.cascadedFrom) }),
        })
      }
      for (const [did, proofRef] of denials) {
        const held = devices.get(did)
        if (held?.status === 'revoked' && !isResetOnly(held)) continue
        devices.set(did, { controller, status: 'revoked', proofRef })
      }
      const removedMembers = new Map(projection.removedMembers)
      for (const claim of value.effects ?? []) {
        if (claim.kind !== 'remove') continue
        removedMembers.set(claim.member.add, {
          did: normalizeDID(claim.member.did),
          gen: effect.genFloor,
          proofRef: claim.ref,
        })
      }
      for (const [add, member] of removedMembers) {
        if (!('event' in member.proofRef)) continue
        const chain = effect.recordedLog.chain
        const index =
          (await memberDropIndices({ did: controller, chain, add, ...options })).at(-1) ??
          (
            await memberTombstoneIndices({
              did: controller,
              chain,
              add,
              member: member.did,
              options,
            })
          ).at(-1)
        if (index != null) removedMembers.set(add, { ...member, proofRef: { chainIndex: index } })
      }
      const survivorGrants = new Map(projection.survivorGrants)
      for (const digest of value.survivors ?? []) {
        const raw = resolveToken({ digest, lookup: tokens })
        survivorGrants.set(normalizeDID(readCapability(raw).payload.aud), raw)
      }
      controllers.set(controller, { ...projection, removedMembers, survivorGrants })
      for (const [did, held] of devices) {
        if (held.controller !== controller || held.proofRef == null || !('event' in held.proofRef))
          continue
        const index = (
          await revokeIndices({
            did: controller,
            chain: effect.recordedLog.chain,
            subject: held.cascadedFrom ?? did,
            options,
          })
        ).at(-1)
        if (index != null) devices.set(did, { ...held, proofRef: { chainIndex: index } })
      }
    }
    return { devices, controllers, leaves: state.leaves }
  }
  switch (value.op) {
    case 'register':
    case 'add': {
      if (existing?.status === 'revoked' && !isResetOnly(existing)) {
        return { devices, controllers, leaves: state.leaves }
      }
      const controller = normalizeDID(value.controller as string)
      devices.set(subject, {
        controller,
        status: 'active',
        ...(value.label !== undefined
          ? { label: value.label }
          : existing?.label !== undefined
            ? { label: existing.label }
            : {}),
      })
      return { devices, controllers, leaves: state.leaves }
    }
    case 'revoke': {
      if (existing == null) return { devices, controllers, leaves: state.leaves }
      const { reason: _reason, ...terminal } = existing
      devices.set(subject, { ...terminal, status: 'revoked' })
      return { devices, controllers, leaves: state.leaves }
    }
    case 'reset':
    case 'clock':
    case 'log':
    case 'seed':
      return { devices, controllers, leaves: state.leaves }
    case 'label': {
      if (existing == null) return { devices, controllers, leaves: state.leaves }
      devices.set(subject, {
        ...existing,
        ...(value.label !== undefined ? { label: value.label } : {}),
      })
      return { devices, controllers, leaves: state.leaves }
    }
    case 'beacon': {
      const previous = controllers.get(subject) ?? controllerProjection()
      controllers.set(subject, {
        ...previous,
        beacon: { logLength: value.logLength as number, headDigest: value.headDigest as string },
      })
      return { devices, controllers, leaves: state.leaves }
    }
  }
}

export function isResetOnly(record: DeviceRecord): boolean {
  return record.status === 'revoked' && record.reason === 'reset' && record.cascadedFrom == null
}

export type MayReadmitResetDeviceParams = {
  registry: DeviceRegistry
  parsed: MLSCredentialIdentity
  options?: ControllerHeadResolutionOptions & CryptoOptions & YieldOptions
}

export async function mayReadmitResetDevice({
  registry,
  parsed,
  options,
}: MayReadmitResetDeviceParams): Promise<boolean> {
  const record = registry.devices.get(normalizeDID(parsed.id))
  const binding = parsed.controller
  if (
    binding != null &&
    (await isRemovedManager({ registry, controller: binding.id, did: parsed.id, ...options }))
  )
    return false
  if (
    record == null ||
    !isResetOnly(record) ||
    binding == null ||
    normalizeDID(binding.id) !== record.controller
  )
    return false
  const folded = await foldChain({
    did: binding.id,
    chain: await resolveControllerHead({
      ...options,
      registry,
      controllerID: binding.id,
      head: binding.head,
    }),
    options,
  })
  return (
    folded.ok &&
    (folded.states.at(-1)?.gen ?? 0) >= (registry.controllers.get(record.controller)?.genFloor ?? 0)
  )
}

export type ControllerOfParams = {
  registry: DeviceRegistry
  deviceDID: string
}

export function controllerOf({ registry, deviceDID }: ControllerOfParams): string | undefined {
  return registry.devices.get(normalizeDID(deviceDID))?.controller
}

export type BeaconOfParams = {
  registry: DeviceRegistry
  controllerDID: string
}

export function beaconOf({
  registry,
  controllerDID,
}: BeaconOfParams): ControllerBeacon | undefined {
  return registry.controllers.get(normalizeDID(controllerDID))?.beacon
}

export type RecordedLogOfParams = {
  registry: DeviceRegistry
  controller: string
}

export function recordedLogOf({
  registry,
  controller,
}: RecordedLogOfParams): ControllerLog | undefined {
  return registry.controllers.get(normalizeDID(controller))?.recordedLog
}

export type RecordedKeyDenialsParams = {
  registry: DeviceRegistry
  controllerID: string
} & ControllerHeadResolutionOptions &
  CryptoOptions &
  YieldOptions

export async function recordedKeyDenials({
  registry,
  controllerID,
  ...options
}: RecordedKeyDenialsParams): Promise<ReadonlySet<string>> {
  const log = recordedLogOf({ registry, controller: controllerID })
  if (log == null) return new Set()
  const folded = await foldControllerLog({ did: controllerID, log, options })
  if (!folded.ok) throw new Error(folded.reason)
  return new Set([...folded.head.deny].filter(isKeyTarget))
}

export type AssertRetainsKnownEffectsParams = {
  controller: string
  known: DeviceRegistry
  candidate: DeviceRegistry
} & ControllerHeadResolutionOptions &
  CryptoOptions &
  YieldOptions

export async function assertRetainsKnownEffects({
  controller,
  known,
  candidate,
  ...options
}: AssertRetainsKnownEffectsParams): Promise<void> {
  for (const [entryID, record] of known.leaves) {
    const retained = candidate.leaves.get(entryID)
    if (retained?.did !== record.did || (record.closed && !retained.closed))
      throw new RecoveryKnowledgeError('leave')
  }
  options.controllerHeadCache ??= createControllerHeadCache()
  const did = normalizeDID(controller)
  const held = known.controllers.get(did)
  const offered = candidate.controllers.get(did)
  const folded = await Promise.allSettled(
    [held, offered].map((projection) =>
      projection?.recordedLog == null
        ? undefined
        : foldControllerLog({ did, log: projection.recordedLog, options }),
    ),
  )
  const [before, after] = folded.map((result) => {
    if (result.status === 'rejected') throw result.reason
    return result.value
  })
  if (before?.ok && (!after?.ok || after.head.saturated))
    throw new RecoveryKnowledgeError('epoch-event')
  if (held?.recordedLog != null && offered?.recordedLog != null) {
    const branches = await resolveBranches({
      foldScope: options?.controllerHeadCache,
      ...options,
      did: did,
      chains: [held.recordedLog.chain, offered.recordedLog.chain],
    })
    const winner = branches.ok
      ? await foldChain({ did, chain: branches.winner, options })
      : undefined
    if (!winner?.ok || (after?.ok && after.head.epoch !== winner.head.epoch))
      throw new RecoveryKnowledgeError('forked')
  }
  if (
    (offered?.timeFloor ?? 0) < (held?.timeFloor ?? 0) ||
    (offered?.genFloor ?? 0) < (held?.genFloor ?? 0)
  )
    throw new RecoveryKnowledgeError('floor')
  for (const [device, record] of known.devices) {
    if (record.controller !== did || record.status !== 'revoked' || isResetOnly(record)) continue
    const retained = candidate.devices.get(device)
    if (retained?.controller !== did || retained.status !== 'revoked' || isResetOnly(retained))
      throw new RecoveryKnowledgeError('revocation')
  }
  const resetPast = (generation: number): boolean =>
    after?.ok === true && after.head.gen > generation && (offered?.genFloor ?? 0) > generation
  for (const [add, member] of held?.removedMembers ?? []) {
    if (
      !offered?.removedMembers.has(add) &&
      !(
        after?.ok &&
        [...after.head.members].some(
          ([entryID, effective]) =>
            effective.effective &&
            normalizeDID(effective.did) === normalizeDID(member.did) &&
            !held?.removedMembers.has(entryID) &&
            !offered?.removedMembers.has(entryID),
        )
      )
    )
      throw new RecoveryKnowledgeError('removal')
  }
  if (before?.ok) {
    const retained = new Set(after?.ok ? after.applied : [])
    const settledAt = after?.ok
      ? after.states.findIndex((state) => state.digest === before.head.epoch)
      : -1
    const settled = after?.ok === true && settledAt >= 0 && settledAt < after.states.length - 1
    for (const event of before.applied) {
      if (!retained.has(event) && !settled && !resetPast(before.head.gen))
        throw new RecoveryKnowledgeError('epoch-event')
    }
  }
  if (after?.ok) {
    for (const member of after.head.members.values()) {
      if (
        member.effective &&
        (offered?.attestations.get(member.key) ?? 0) < (held?.attestations.get(member.key) ?? 0)
      )
        throw new RecoveryKnowledgeError('attestation')
    }
  }
}

export type RegistryForLogParams = {
  controller: string
  log: ControllerLog
} & ControllerHeadResolutionOptions &
  CryptoOptions &
  YieldOptions

export async function registryForLog({
  controller,
  log,
  ...options
}: RegistryForLogParams): Promise<DeviceRegistry> {
  options.controllerHeadCache ??= createControllerHeadCache()
  const { log: recordedLog, after } = await ingestControllerLog({
    controller,
    recorded: undefined,
    proof: log,
    ...options,
  })
  const devices = new Map<string, DeviceRecord>()
  const projection = await seedEffects({
    controller: normalizeDID(controller),
    devices,
    projection: {
      ...controllerProjection(),
      recordedLog,
      genFloor: after.head.gen,
    },
    options,
  })
  return {
    devices,
    leaves: new Map(),
    controllers: new Map([[normalizeDID(controller), projection]]),
  }
}

type SeedEffectsParams = {
  controller: string
  devices: Map<string, DeviceRecord>
  projection: ControllerProjection & { recordedLog: ControllerLog }
  options?: ControllerHeadResolutionOptions & CryptoOptions & YieldOptions
}

async function seedEffects({
  controller,
  devices,
  projection,
  options,
}: SeedEffectsParams): Promise<ControllerProjection & { recordedLog: ControllerLog }> {
  const log = projection.recordedLog
  const folded = await foldControllerLog({ did: controller, log, options })
  if (!folded.ok) throw new RevokeProofError('effects-mismatch')
  const removedMembers = new Map(projection.removedMembers)
  for (const claim of await claimsFor({
    controller,
    recorded: undefined,
    merged: log,
    genFloor: 0,
    ...options,
  })) {
    if (claim.kind === 'deny') {
      devices.set(normalizeDID(claim.did), { controller, status: 'revoked', proofRef: claim.ref })
    } else {
      const ref = claim.ref
      const gen =
        'event' in ref
          ? log.events.find(({ event }) => digestOf(event) === ref.event)?.event.g
          : folded.states['chainIndex' in ref ? ref.chainIndex : ref.snapshot]?.gen
      if (gen == null) throw new RevokeProofError('no-rev')
      removedMembers.set(claim.member.add, {
        did: normalizeDID(claim.member.did),
        gen,
        proofRef: ref,
      })
    }
  }
  return { ...projection, removedMembers }
}

export function denySetOf(registry: DeviceRegistry): ReadonlySet<string> {
  const denied = new Set<string>()
  for (const [did, record] of registry.devices) {
    if (record.status === 'revoked') denied.add(did)
  }
  return denied
}

export type AuthorityParams = {
  registry: DeviceRegistry
  issuer: string
}

export function authority({ registry, issuer }: AuthorityParams): string {
  const norm = normalizeDID(issuer)
  const record = registry.devices.get(norm)
  return record != null && record.status === 'active' ? record.controller : norm
}

export type FoldControlParams = {
  tokens: TokenLookup
  entries: Array<FoldInput>
  anchor: GroupAnchor
  groupID: string
  onDrop?: (drop: FoldDrop) => void
  onEntry?: (entry: FoldInput & { registry: DeviceRegistry }) => Promise<void>
} & ControllerHeadResolutionOptions &
  CryptoOptions &
  YieldOptions

export type FoldControlResult = {
  roster: RosterState
  registry: DeviceRegistry
  hub: HubValue | null
  removed: ReadonlySet<string>
}

export async function foldControl({
  tokens,
  entries,
  anchor,
  groupID,
  onDrop,
  onEntry,
  ...options
}: FoldControlParams): Promise<FoldControlResult> {
  options.controllerHeadCache ??= createControllerHeadCache()
  let roster = roleReducer.seed(anchor)
  let registry = registrySeed()
  let hub: HubValue | null = null
  const removed = new Set<string>()
  const seenHubs = new Set<string>()
  for (const [position, { verified, entryID }] of entries.entries()) {
    const { entry, issuer } = verified
    if (
      anchor.controller != null &&
      (entry.type === HUB_ENTRY_TYPE ||
        (entry.type === DEVICE_ENTRY_TYPE && (entry.value as DeviceValue)?.op === 'leave'))
    ) {
      if (seenHubs.has(entryID)) continue
      seenHubs.add(entryID)
    }
    if (entry.groupID !== groupID) {
      onDrop?.({ entryID, type: entry.type, reason: `cross-group entry for '${groupID}'` })
      continue
    }
    if (
      anchor.controller != null &&
      (await isRemovedManager({ registry, controller: anchor.controller, did: issuer, ...options }))
    ) {
      onDrop?.({ entryID, type: entry.type, reason: 'member-removed' })
      continue
    }
    const auth = authority({ registry, issuer })
    const rule = checkCreatorRule({ anchor, roster, removed, issuer: auth, entry })
    if (!rule.ok) {
      onDrop?.({ entryID, type: entry.type, reason: rule.reason })
      continue
    }
    if (entry.type !== HUB_ENTRY_TYPE) await onEntry?.({ verified, entryID, registry })
    if (entry.type === REMOVAL_ENTRY_TYPE) {
      removed.add(normalizeDID(entry.subject))
      continue
    }
    if (entry.type === DEVICE_ENTRY_TYPE) {
      if (!isDeviceValue(entry.value)) {
        onDrop?.({ entryID, type: entry.type, reason: 'malformed kumiai.device value' })
        continue
      }
      if (anchor.controller != null && !isLifecycleDeviceValue(entry.value)) {
        onDrop?.({
          entryID,
          type: entry.type,
          reason: 'device operation is not allowed in a lifecycle group',
        })
        continue
      }
      try {
        if (entry.value.op === 'seed' && position !== 0) throw new RevokeProofError('detached')
        registry = await registryApply({
          tokens,
          verified: { issuer, entry: { ...entry, value: entry.value } },
          state: registry,
          entryID,
          controllerID: anchor.controller,
          options,
        })
      } catch {
        onDrop?.({ entryID, type: entry.type, reason: 'invalid lifecycle proof' })
      }
      continue
    }
    if (entry.type === HUB_ENTRY_TYPE) {
      const checked = await checkHubEntry({
        anchor,
        roster,
        registry,
        removed,
        verified,
        ...options,
      })
      if (!checked.ok) {
        onDrop?.({ entryID, type: entry.type, reason: checked.reason })
        continue
      }
      await onEntry?.({ verified, entryID, registry })
      hub = checked.hub
      continue
    }
    if (anchor.controller != null || entry.type !== ROLE_ENTRY_TYPE) {
      onDrop?.({ entryID, type: entry.type, reason: `unrelated type '${entry.type}'` })
      continue
    }
    if (entry.value !== 'admin' && entry.value !== 'member') {
      onDrop?.({ entryID, type: entry.type, reason: 'invalid role value' })
      continue
    }
    if (roster.roles.get(auth) !== 'admin') {
      onDrop?.({
        entryID,
        type: entry.type,
        reason: `authority '${auth}' of issuer '${normalizeDID(issuer)}' is not admin`,
      })
      continue
    }
    const next = roleReducer.apply({
      verified: { issuer, entry: { ...entry, value: entry.value as RoleValue } },
      stateSoFar: roster,
    })
    if (adminCount(next) === 0) {
      onDrop?.({ entryID, type: entry.type, reason: 'would empty the admin set' })
      continue
    }
    roster = next
  }
  return { roster, registry, hub, removed }
}

export type RevocationOfParams = {
  group: GroupHandle
  did: string
}

export function revocationOf({ group, did }: RevocationOfParams): Revocation | null {
  const record = group.registry.devices.get(normalizeDID(did))
  if (record?.status !== 'revoked' || record.proofRef === undefined) return null
  return {
    controller: record.controller,
    proofRef: record.proofRef,
    ...(record.reason === undefined ? {} : { reason: record.reason }),
    ...(record.cascadedFrom === undefined ? {} : { cascadedFrom: record.cascadedFrom }),
  }
}
