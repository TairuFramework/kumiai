import {
  type ControllerLog,
  decodeKey,
  digestOf,
  type EpochEvent,
  type FoldResult,
  type KeyState,
  type MemberState,
  type SignedEvent,
} from '@kokuin/controller'
import { type CryptoOptions, documentDenied, normalizeDID, signingKeysOf } from '@kokuin/token'

import { capabilityKey, isMemberClaim, readCapability } from './capability.js'
import { resolveToken, type TokenLookup } from './capability-tokens.js'
import type { FoldOk } from './controller-ingest.js'
import { effectDelta } from './controller-ingest.js'
import { currentChainSegment, foldControllerLog } from './controller-log.js'
import type { ControllerBinding } from './credential.js'
import {
  type ControllerHeadResolutionOptions,
  createControllerHeadCache,
  prefixRelation,
  resolveControllerHead,
} from './embedded-resolver.js'
import { LeafBindingError, RevokeProofError } from './errors.js'
import { recordedProjectionFold } from './recorded-fold.js'
import type { ControllerProjection, DeviceRegistry, RevokedEffect } from './registry.js'
import { isRemovedManager } from './removed-manager.js'
import type { YieldOptions } from './types.js'

export type MemberRoot =
  { kind: 'root'; controller: string } | { kind: 'member'; did: string; add: string; gen: number }

export type EvidenceSlot = 'capability' | 'parent' | 'holder' | 'membership' | 'survivor'

export type ProofRef =
  { chainIndex: number } | { snapshot: number } | { event: string; epoch?: string }

export type EffectClaim =
  | { kind: 'deny'; did: string; ref: ProofRef }
  | { kind: 'remove'; member: { did: string; add: string }; ref: ProofRef }

type EffectTarget =
  | Omit<Extract<EffectClaim, { kind: 'deny' }>, 'ref'>
  | Omit<Extract<EffectClaim, { kind: 'remove' }>, 'ref'>

export type RemovedMember = { did: string; gen: number; proofRef: ProofRef }
export type RemovedEffect = { did: string; cascadedFrom: string }

export type MemberRootsOfParams = {
  tokens: TokenLookup
  binding: ControllerBinding
  leafDID: string
}

export function memberRootsOf({
  tokens,
  binding,
  leafDID,
}: MemberRootsOfParams): Array<{ slot: EvidenceSlot; root: MemberRoot }> {
  const tokenRoot = (raw: string): MemberRoot => {
    const { iss, mbr } = readCapability(raw).payload
    if (mbr != null && !isMemberClaim(mbr)) throw new LeafBindingError('capability-invalid')
    return mbr == null
      ? { kind: 'root', controller: binding.id }
      : { kind: 'member', did: iss, add: mbr.add, gen: mbr.g }
  }
  if (binding.member != null) {
    return [
      {
        slot: 'membership',
        root: { kind: 'member', did: leafDID, add: binding.member.add, gen: binding.member.g },
      },
    ]
  }
  if (binding.capabilityDigest == null) throw new LeafBindingError('controller-mismatch')
  const { capDigest } = readCapability(
    resolveToken({ digest: binding.capabilityDigest, lookup: tokens }),
  ).payload
  const parent = capDigest == null ? undefined : resolveToken({ digest: capDigest, lookup: tokens })
  const roots: Array<{ slot: EvidenceSlot; root: MemberRoot }> = [
    parent == null
      ? {
          slot: 'capability',
          root: tokenRoot(resolveToken({ digest: binding.capabilityDigest, lookup: tokens })),
        }
      : { slot: 'parent', root: tokenRoot(parent) },
  ]
  if (binding.holderGrantDigest != null)
    roots.push({
      slot: 'holder',
      root: tokenRoot(resolveToken({ digest: binding.holderGrantDigest, lookup: tokens })),
    })
  return roots
}

type FoldedLogParams = {
  controller: string
  log: ControllerLog
  options?: ControllerHeadResolutionOptions & CryptoOptions & YieldOptions
}

async function foldedLog({ controller, log, options }: FoldedLogParams) {
  const folded = await foldControllerLog({ did: controller, log, options })
  if (!folded.ok) throw new RevokeProofError('effects-mismatch')
  return folded
}

function denies(state: KeyState, did: string): boolean {
  return state.deny.has(did) || documentDenied({ deny: state.deny, did })
}

type EffectProofs = {
  folded: FoldOk
  events: Map<string, SignedEvent<EpochEvent>>
  viewAt: (
    epoch: string | undefined,
  ) => Promise<{ folded: FoldResult; applied: Set<string> } | undefined>
  revokes: Map<string, Array<number>>
  drops: Map<string, Array<number>>
  tombstones: Map<string, Array<number>>
  snapshots: Map<string, Array<number>>
}

type EffectProofsParams = {
  did: string
  log: ControllerLog
  options?: ControllerHeadResolutionOptions & CryptoOptions & YieldOptions
}

async function effectProofs({ did, log, options }: EffectProofsParams): Promise<EffectProofs> {
  const folded = await foldedLog({ controller: did, log, options })
  const events = new Map(log.events.map((signed) => [digestOf(signed.event), signed]))
  const anchors = new Map(folded.states.map((state, index) => [state.digest, index]))
  const views = new Map<string, { folded: FoldResult; applied: Set<string> }>([
    [folded.head.epoch, { folded, applied: new Set(folded.applied) }],
  ])
  const drops = new Map<string, Array<number>>()
  const tombstones = new Map<string, Array<number>>()
  const revokes = new Map<string, Array<number>>()
  const snapshots = new Map<string, Array<number>>()
  const denials = folded.states.map((state) => new Set([...state.deny].map(normalizeDID)))
  const rootOnly = log.chain.every(({ event }, index) => event.t === (index === 0 ? 'icp' : 'rot'))
  type AppendParams = {
    indices: Map<string, Array<number>>
    target: string
    index: number
  }

  const append = ({ indices, target, index }: AppendParams) => {
    const held = indices.get(target) ?? []
    held.push(index)
    indices.set(target, held)
  }
  for (let index = 1; index < folded.states.length; index++) {
    const state = folded.states[index]
    const prior = folded.states[index - 1]
    if (state == null || prior == null || log.chain[index]?.event.t !== 'rot') continue
    for (const target of denials[index] ?? []) {
      if (state.gen > prior.gen) append({ indices: snapshots, target, index })
      else if (rootOnly && state.gen === prior.gen && !denials[index - 1]?.has(target))
        append({ indices: revokes, target, index })
    }
    if (state.gen !== prior.gen) continue
    for (const [add, member] of prior.members) {
      if (!member.removed && !state.members.has(add)) append({ indices: drops, target: add, index })
    }
    for (const add of state.tombstones?.keys() ?? []) {
      if (!prior.tombstones?.has(add)) append({ indices: tombstones, target: add, index })
    }
  }
  const viewAt = async (epoch: string | undefined) => {
    if (epoch == null) return views.get(folded.head.epoch)
    const held = views.get(epoch)
    if (held != null) return held
    const anchor = anchors.get(epoch)
    if (anchor == null) return undefined
    const historical = await foldControllerLog({
      did,
      log: {
        chain: log.chain.slice(0, anchor + 1),
        events: log.events,
      },
      options,
    })
    const view = {
      folded: historical,
      applied: new Set(historical.ok ? historical.applied : []),
    }
    views.set(epoch, view)
    return view
  }
  return { folded, events, drops, tombstones, revokes, snapshots, viewAt }
}

type CheckEffectParams = {
  log: ControllerLog
  claim: EffectClaim
  genFloor: number
  proofs: EffectProofs
}

async function checkEffect({ log, claim, genFloor, proofs }: CheckEffectParams): Promise<void> {
  let folded = proofs.folded
  const ref = claim.ref
  if ('event' in ref) {
    const view = await proofs.viewAt(ref.epoch)
    if (view == null) throw new RevokeProofError('no-rev')
    if (!view.folded.ok) throw new RevokeProofError('effects-mismatch')
    folded = view.folded
    const signed = proofs.events.get(ref.event)
    if (signed == null) throw new RevokeProofError('no-rev')
    const event = signed.event
    if (!view.applied.has(ref.event)) throw new RevokeProofError('effects-mismatch')
    if (event.g < genFloor) throw new RevokeProofError('generation-floor')
    if (claim.kind === 'deny') {
      if (event.t !== 'rev' || normalizeDID(event.x) !== normalizeDID(claim.did))
        throw new RevokeProofError('effects-mismatch')
    } else {
      const member = folded.head.members.get(claim.member.add)
      if (
        event.t !== 'rmv' ||
        event.add !== claim.member.add ||
        member == null ||
        normalizeDID(member.did) !== normalizeDID(claim.member.did)
      )
        throw new RevokeProofError('effects-mismatch')
    }
    return
  }
  const index = 'snapshot' in ref ? ref.snapshot : ref.chainIndex
  const state = folded.states[index]
  const prior = folded.states[index - 1]
  if (state == null || prior == null || log.chain[index]?.event.t !== 'rot')
    throw new RevokeProofError('no-rev')
  if ('snapshot' in ref) {
    if (claim.kind !== 'deny' || state.gen <= prior.gen || !denies(state, claim.did))
      throw new RevokeProofError('effects-mismatch')
  } else if (claim.kind === 'deny') {
    if (!proofs.revokes.get(normalizeDID(claim.did))?.includes(index))
      throw new RevokeProofError('no-rev')
  } else {
    const member = prior.members.get(claim.member.add)
    if (member != null && normalizeDID(member.did) !== normalizeDID(claim.member.did))
      throw new RevokeProofError('effects-mismatch')
    if (!proofs.drops.get(claim.member.add)?.includes(index)) {
      const tombstone = state.tombstones?.get(claim.member.add)
      if (tombstone == null || !proofs.tombstones.get(claim.member.add)?.includes(index))
        throw new RevokeProofError('no-rev')
      if (normalizeDID(tombstone.did) !== normalizeDID(claim.member.did))
        throw new RevokeProofError('effects-mismatch')
    }
  }
  if (state.gen < genFloor) throw new RevokeProofError('generation-floor')
}

export type EffectOfParams = {
  controller: string
  log: ControllerLog
  claim: EffectClaim
  genFloor: number
} & ControllerHeadResolutionOptions &
  CryptoOptions &
  YieldOptions

export async function effectOf({
  controller,
  log,
  claim,
  genFloor,
  ...options
}: EffectOfParams): Promise<void> {
  await (await effectProofContext({ controller, log, options })).effectOf(claim, genFloor)
}

export type EffectProofContextParams = {
  controller: string
  log: ControllerLog
  removedMembers?: ReadonlyMap<string, { did: string }>
  options?: ControllerHeadResolutionOptions & CryptoOptions & YieldOptions
}

export async function effectProofContext({
  controller,
  log,
  removedMembers,
  options,
}: EffectProofContextParams) {
  options = {
    ...options,
    controllerHeadCache: options?.controllerHeadCache ?? createControllerHeadCache(),
  }
  const did = normalizeDID(controller)
  log = { ...log, chain: currentChainSegment(log.chain) }
  const proofs = await effectProofs({ did, log, options })
  return {
    effectOf: async (claim: EffectClaim, genFloor: number) =>
      await checkEffect({ log, claim, genFloor, proofs }),
    claimsFor: async (recorded: ControllerLog | undefined, genFloor: number) =>
      await claimsWithProofs({
        did,
        recorded,
        merged: log,
        genFloor,
        proofs,
        removedMembers,
        options,
      }),
  }
}

export type ClaimsForParams = {
  controller: string
  recorded: ControllerLog | undefined
  merged: ControllerLog
  genFloor: number
  removedMembers?: ReadonlyMap<string, { did: string }>
} & ControllerHeadResolutionOptions &
  CryptoOptions &
  YieldOptions

export async function claimsFor({
  controller,
  recorded,
  merged,
  genFloor,
  removedMembers,
  ...options
}: ClaimsForParams): Promise<Array<EffectClaim>> {
  return (await effectProofContext({ controller, log: merged, removedMembers, options })).claimsFor(
    recorded,
    genFloor,
  )
}

type ClaimsWithProofsParams = {
  did: string
  recorded: ControllerLog | undefined
  merged: ControllerLog
  genFloor: number
  proofs: EffectProofs
  removedMembers?: ReadonlyMap<string, { did: string }>
  options?: ControllerHeadResolutionOptions & CryptoOptions & YieldOptions
}

async function claimsWithProofs({
  did,
  recorded,
  merged,
  genFloor,
  proofs,
  removedMembers,
  options,
}: ClaimsWithProofsParams): Promise<Array<EffectClaim>> {
  const before =
    recorded == null ? undefined : await foldedLog({ controller: did, log: recorded, options })
  const after = proofs.folded
  const eventClaims = new Map<string, Array<{ claim: EffectClaim; gen: number }>>()
  for (const [digest, { event }] of proofs.events) {
    if (event.t !== 'rev' && event.t !== 'rmv') continue
    const view = await proofs.viewAt(event.e)
    if (view == null || !view.folded.ok || !view.applied.has(digest)) continue
    const ref: ProofRef = {
      event: digest,
      ...(event.e === after.head.epoch ? {} : { epoch: event.e }),
    }
    let target: string
    let claim: EffectClaim
    if (event.t === 'rev') {
      target = `deny:${normalizeDID(event.x)}`
      claim = { kind: 'deny', did: normalizeDID(event.x), ref }
    } else {
      const member = view.folded.head.members.get(event.add)
      if (member == null) continue
      target = `remove:${event.add}`
      claim = { kind: 'remove', member: { did: normalizeDID(member.did), add: event.add }, ref }
    }
    const held = eventClaims.get(target) ?? []
    held.push({ claim, gen: event.g })
    eventClaims.set(target, held)
  }
  const delta = effectDelta({
    before: before?.head,
    after: after.head,
    states: after.states,
    removedMembers,
    provenRemovals: [...eventClaims.values()].flatMap((claims) =>
      claims.flatMap(({ claim, gen }) =>
        claim.kind === 'remove' && gen === after.head.gen ? [claim.member] : [],
      ),
    ),
  })
  const claims: Array<EffectTarget> = [
    ...delta.denied.map((did): EffectTarget => ({ kind: 'deny', did })),
    ...delta.removed
      .sort((a, b) => (a.add < b.add ? -1 : a.add > b.add ? 1 : 0))
      .map((member): EffectTarget => ({ kind: 'remove', member })),
  ]
  const effects: Array<EffectClaim> = []
  for (const claim of claims) {
    const floor = claim.kind === 'deny' ? Math.max(genFloor, after.head.gen) : genFloor
    const target = claim.kind === 'deny' ? `deny:${claim.did}` : `remove:${claim.member.add}`
    const event = eventClaims.get(target)?.find(({ claim: candidate, gen }) => {
      return (
        gen >= floor &&
        (claim.kind === 'deny' ||
          (candidate.kind === 'remove' && candidate.member.did === claim.member.did))
      )
    })
    if (event != null) {
      await checkEffect({ log: merged, claim: event.claim, genFloor: floor, proofs })
      effects.push(event.claim)
      continue
    }
    const atFloor = (index: number) => (after.states[index]?.gen ?? -1) >= floor
    const index =
      claim.kind === 'deny'
        ? proofs.revokes.get(claim.did)?.find(atFloor)
        : (proofs.drops.get(claim.member.add)?.find(atFloor) ??
          proofs.tombstones.get(claim.member.add)?.find(atFloor))
    let ref: ProofRef | undefined = index == null ? undefined : { chainIndex: index }
    if (claim.kind === 'deny') {
      const snapshot = proofs.snapshots
        .get(claim.did)
        ?.find((index) => (after.states[index]?.gen ?? -1) >= floor)
      if (ref == null && snapshot != null) ref = { snapshot }
    }
    if (ref != null) {
      const candidate = { ...claim, ref }
      await checkEffect({ log: merged, claim: candidate, genFloor: floor, proofs })
      effects.push(candidate)
      continue
    }
    if (
      claim.kind === 'remove' &&
      before != null &&
      !after.head.members.get(claim.member.add)?.removed &&
      !proofs.drops.has(claim.member.add) &&
      !eventClaims.has(target) &&
      (before.head.gen !== after.head.gen || denies(after.head, claim.member.did))
    )
      continue
    throw new RevokeProofError('no-rev')
  }
  return effects
}

export type MemberRootStatus =
  | { status: 'root' }
  | { status: 'effective'; leafKey: Uint8Array; authorityKey: Uint8Array; lease: number }
  | { status: 'removed' }
  | { status: 'unavailable'; why: 'no-log' | 'saturated' | 'unknown-incarnation' | 'prefix' }

export type ProjectionFoldParams = {
  controller: string
  projection: ControllerProjection | undefined
  options?: ControllerHeadResolutionOptions & CryptoOptions & YieldOptions
}

export async function projectionFold({ controller, projection, options }: ProjectionFoldParams) {
  return recordedProjectionFold({ controller, projection, options })
}

export type EffectiveAttestingMembersParams = {
  head: KeyState | undefined
  projection: ControllerProjection | undefined
  time?: number
}

export function effectiveAttestingMembers({
  head,
  projection,
  time,
}: EffectiveAttestingMembersParams): Array<[string, MemberState]> {
  if (head == null || head.saturated || head.gen < (projection?.genFloor ?? 0)) return []
  return [...head.members].filter(
    ([add, member]) =>
      member.effective &&
      !member.removed &&
      !projection?.removedMembers.has(add) &&
      (time == null || time <= member.lease),
  )
}

export type MemberRootStatusParams = {
  registry: DeviceRegistry
  controller: string
  root: MemberRoot
} & ControllerHeadResolutionOptions &
  CryptoOptions &
  YieldOptions

export async function memberRootStatus({
  registry,
  controller,
  root,
  ...options
}: MemberRootStatusParams): Promise<MemberRootStatus> {
  if (root.kind === 'root') return { status: 'root' }
  if (await isRemovedManager({ registry, controller, did: root.did, ...options }))
    return { status: 'removed' }
  const did = normalizeDID(controller)
  const projection = registry.controllers.get(did)
  if (projection?.removedMembers.has(root.add)) return { status: 'removed' }
  const folded = await projectionFold({ controller: did, projection, options })
  if (folded == null) return { status: 'unavailable', why: 'no-log' }
  if (!folded.ok) return { status: 'unavailable', why: 'prefix' }
  if (root.gen !== folded.head.gen || root.gen < (projection?.genFloor ?? 0))
    return { status: 'removed' }
  if (folded.head.saturated) return { status: 'unavailable', why: 'saturated' }
  const member = folded.head.members.get(root.add)
  if (member == null) return { status: 'unavailable', why: 'unknown-incarnation' }
  if (member.removed || !member.effective || normalizeDID(member.did) !== normalizeDID(root.did))
    return { status: 'removed' }
  const [authorityKey] = signingKeysOf({ did: member.did, relationship: 'assertionMethod' }) ?? []
  if (authorityKey == null) return { status: 'unavailable', why: 'unknown-incarnation' }
  return {
    status: 'effective',
    leafKey: decodeKey(member.key).publicKey,
    authorityKey: authorityKey.publicKey,
    lease: member.lease,
  }
}

export type IsUnrecordedMemberParams = MemberRootStatusParams & {
  prefix: ReadonlyArray<SignedEvent>
}

export async function isUnrecordedMember({
  registry,
  controller,
  root,
  prefix,
  ...options
}: IsUnrecordedMemberParams): Promise<boolean> {
  if (root.kind !== 'member') return false
  if (await isRemovedManager({ registry, controller, did: root.did, ...options })) return false
  const did = normalizeDID(controller)
  const projection = registry.controllers.get(did)
  const recorded = projection?.recordedLog
  if (recorded == null || projection?.removedMembers.has(root.add)) return false
  if (prefixRelation({ recorded, prefix }) !== 'contained') return false
  const folded = await projectionFold({ controller: did, projection, options })
  if (!folded?.ok || folded.head.saturated) return false
  if (root.gen !== folded.head.gen || root.gen < (projection?.genFloor ?? 0)) return false
  return (
    ![folded.head, ...folded.states].some(
      (state) => state.members.has(root.add) || state.tombstones?.has(root.add) === true,
    ) && !recorded.events.some((signed) => digestOf(signed.event) === root.add)
  )
}

export type LeafRef = { did: string; binding: ControllerBinding; leafKey: Uint8Array }

function substituteRoot(raw: string, leaf: LeafRef): MemberRoot | undefined {
  try {
    const { payload } = readCapability(raw)
    const key = capabilityKey(payload).publicKey
    if (
      normalizeDID(payload.aud) !== normalizeDID(leaf.did) ||
      key.length !== leaf.leafKey.length ||
      key.some((byte, index) => byte !== leaf.leafKey[index])
    )
      return undefined
    if (payload.mbr != null && !isMemberClaim(payload.mbr)) return undefined
    return payload.mbr == null
      ? { kind: 'root', controller: leaf.binding.id }
      : { kind: 'member', did: payload.iss, add: payload.mbr.add, gen: payload.mbr.g }
  } catch {
    return undefined
  }
}

export type EffectiveAuthorityOfParams = {
  tokens: TokenLookup
  leaf: LeafRef
  registry: DeviceRegistry
  controller: string
} & ControllerHeadResolutionOptions &
  CryptoOptions &
  YieldOptions

export async function effectiveAuthorityOf({
  leaf,
  registry,
  controller,
  ...options
}: EffectiveAuthorityOfParams): Promise<
  | { root: MemberRoot; slot: EvidenceSlot; expiry?: number }
  | { status: 'removed' }
  | { status: 'unavailable' }
> {
  options.controllerHeadCache ??= createControllerHeadCache()
  const did = normalizeDID(controller)
  if (normalizeDID(leaf.binding.id) !== did) return { status: 'unavailable' }
  if (await isRemovedManager({ registry, controller: did, did: leaf.did, ...options }))
    return { status: 'removed' }
  const roots = memberRootsOf({ tokens: options.tokens, binding: leaf.binding, leafDID: leaf.did })
  const primary = roots[0]
  if (primary == null) return { status: 'unavailable' }
  const status = await memberRootStatus({
    registry,
    controller: did,
    root: primary.root,
    ...options,
  })
  const projection = registry.controllers.get(did)
  const chain =
    projection?.recordedLog == null ? undefined : currentChainSegment(projection.recordedLog.chain)
  if (
    chain != null &&
    currentChainSegment(
      await resolveControllerHead({
        ...options,
        registry,
        controllerID: leaf.binding.id,
        head: leaf.binding.head,
      }),
    ).some((signed, index) => {
      const recorded = chain[index]
      return recorded == null || digestOf(recorded.event) !== digestOf(signed.event)
    })
  )
    return { status: status.status === 'removed' ? 'removed' : 'unavailable' }
  if (status.status === 'root' || status.status === 'effective') {
    const holder = roots.find(({ slot }) => slot === 'holder')
    if (holder != null) {
      const held = await memberRootStatus({
        registry,
        controller: did,
        root: holder.root,
        ...options,
      })
      if (held.status === 'removed' || held.status === 'unavailable') return { status: held.status }
    }
    return primary
  }
  if (status.status === 'unavailable') return { status: 'unavailable' }
  const substitutes: Array<{ slot: EvidenceSlot; raw: string | undefined }> = [
    {
      slot: 'holder',
      raw:
        leaf.binding.holderGrantDigest == null
          ? undefined
          : resolveToken({ digest: leaf.binding.holderGrantDigest, lookup: options.tokens }),
    },
    { slot: 'survivor', raw: projection?.survivorGrants.get(normalizeDID(leaf.did)) },
  ]
  for (const { slot, raw } of substitutes) {
    if (raw == null) continue
    const root = substituteRoot(raw, leaf)
    if (root == null) continue
    const status = await memberRootStatus({ registry, controller: did, root, ...options })
    if (status.status === 'root' || status.status === 'effective')
      return { root, slot, expiry: readCapability(raw).payload.exp }
  }
  return { status: 'removed' }
}

export type CascadeOfParams = {
  tokens: TokenLookup
  leaves: ReadonlyArray<LeafRef & { leafIndex: number }>
  claims: ReadonlyArray<EffectClaim>
  before: DeviceRegistry
  after: DeviceRegistry
  controller: string
} & ControllerHeadResolutionOptions &
  CryptoOptions &
  YieldOptions

export async function cascadeOf({
  leaves,
  claims,
  before,
  after,
  controller,
  ...options
}: CascadeOfParams): Promise<{
  revoked: Array<RevokedEffect>
  removed: Array<RemovedEffect>
  removeLeafIndices: Array<number>
}> {
  options.controllerHeadCache ??= createControllerHeadCache()
  const revoked: Array<RevokedEffect> = claims
    .filter((claim) => claim.kind === 'deny')
    .map((claim) => ({ did: normalizeDID(claim.did) }))
  const direct = new Set(revoked.map(({ did }) => did))
  const affected = new Set(direct)
  const removed: Array<RemovedEffect> = []
  const removeLeafIndices: Array<number> = []
  for (const leaf of leaves) {
    const did = normalizeDID(leaf.did)
    if (normalizeDID(leaf.binding.id) !== normalizeDID(controller)) continue
    const capability =
      leaf.binding.capabilityDigest == null
        ? undefined
        : readCapability(
            resolveToken({ digest: leaf.binding.capabilityDigest, lookup: options.tokens }),
          ).payload
    const issuer = capability?.capDigest == null ? undefined : normalizeDID(capability.iss)
    const holderRoot =
      leaf.binding.holderGrantDigest == null
        ? undefined
        : substituteRoot(
            resolveToken({ digest: leaf.binding.holderGrantDigest, lookup: options.tokens }),
            leaf,
          )
    const holderStatus =
      holderRoot == null
        ? undefined
        : await memberRootStatus({ registry: after, controller, root: holderRoot, ...options })
    const authority = await effectiveAuthorityOf({ leaf, registry: after, controller, ...options })
    const evidenced =
      !direct.has(did) &&
      after.devices.get(did)?.status !== 'revoked' &&
      (holderStatus?.status === 'root' ||
        holderStatus?.status === 'effective' ||
        ('root' in authority && authority.slot === 'survivor'))
    if (issuer != null && direct.has(issuer) && !direct.has(did) && !evidenced) {
      if (!affected.has(did)) revoked.push({ did, cascadedFrom: issuer })
      affected.add(did)
    }
    if (affected.has(did)) {
      removeLeafIndices.push(leaf.leafIndex)
      continue
    }
    if (await isRemovedManager({ registry: after, controller, did, ...options })) {
      removed.push({ did, cascadedFrom: did })
      removeLeafIndices.push(leaf.leafIndex)
      continue
    }
    if (!('status' in authority) || authority.status !== 'removed') continue
    const prior = await effectiveAuthorityOf({ leaf, registry: before, controller, ...options })
    const roots = memberRootsOf({
      tokens: options.tokens,
      binding: leaf.binding,
      leafDID: leaf.did,
    }).map(({ root }) => root)
    if ('root' in prior) roots.unshift(prior.root)
    let root: (typeof roots)[number] | undefined
    for (const candidate of roots) {
      if (
        candidate.kind === 'member' &&
        (await memberRootStatus({ registry: after, controller, root: candidate, ...options }))
          .status === 'removed'
      ) {
        root = candidate
        break
      }
    }
    if (root?.kind !== 'member') continue
    removed.push({ did, cascadedFrom: normalizeDID(root.did) })
    removeLeafIndices.push(leaf.leafIndex)
  }
  return { revoked, removed, removeLeafIndices }
}
