import { assertCapabilityToken, checkCapability } from '@kokuin/capability'
import {
  ControllerErrors,
  type ControllerLog,
  isControllerLog,
  mergeLogs,
} from '@kokuin/controller'
import { type CryptoOptions, normalizeDID, verifyToken } from '@kokuin/token'

import {
  assertCapabilityLifetime,
  assertControllerGrant,
  capabilityKey,
  MLS_LEAF_ACT,
  MLS_LEAF_RES,
  readCapability,
} from './capability.js'
import { resolveToken, type TokenLookup } from './capability-tokens.js'
import {
  effectDelta,
  type IngestedControllerLog,
  ingestControllerLog,
} from './controller-ingest.js'
import { currentChainSegment, foldChain, foldControllerLog } from './controller-log.js'
import { type MLSCredentialIdentity, parseMLSCredentialIdentity } from './credential.js'
import {
  type ControllerHeadResolutionOptions,
  createControllerHeadCache,
  createRegistryControllerResolver,
  resolveControllerHead,
} from './embedded-resolver.js'
import { hasHolderEvidence } from './engine/authentication.js'
import { type LeafCredentialFacts, leafFacts } from './engine/incoming.js'
import { stateLeaf } from './engine/state-access.js'
import { treeView } from './engine/tree.js'
import { LeafBindingError, LeafLapsedError, RevokeProofError } from './errors.js'
import type { GroupHandle } from './group-handle.js'
import { engineStateFor } from './group-handle.js'
import { HISTORY_HORIZON, historySize, proofSize } from './history.js'
import type { VerifiedLedgerEntry } from './ledger.js'
import { attestedTreeTime, isLapsed } from './lifecycle.js'
import {
  cascadeOf,
  type EffectClaim,
  effectiveAttestingMembers,
  effectProofContext,
  memberRootStatus,
  type RemovedEffect,
} from './member-root.js'
import {
  type DeviceRegistry,
  type DeviceValue,
  denySetOf,
  type RevokedEffect,
  registryApply,
} from './registry.js'
import { isRemovedManager } from './removed-manager.js'
import type { YieldOptions } from './types.js'

export { controllerLogSize, HISTORY_HORIZON } from './history.js'

export type LifecycleProofEffects = {
  controller: string
  recordedLog: ControllerLog
  genFloor: number
  timeFloor: number
  revoked: Array<RevokedEffect>
  removed: Array<RemovedEffect>
  removeLeafIndices: Array<number>
}

type AuthenticatedProof = {
  recordedLog: ControllerLog
  genFloor: number
  resetRef?: { snapshot: number }
}

export type MergeLifecycleProofLogsParams = {
  controller: string
  first: ControllerLog
  second: ControllerLog
  options?: ControllerHeadResolutionOptions & CryptoOptions & YieldOptions
}

export async function mergeLifecycleProofLogs({
  controller,
  first,
  second,
  options,
}: MergeLifecycleProofLogsParams): Promise<ControllerLog> {
  options = {
    ...options,
    controllerHeadCache: options?.controllerHeadCache ?? createControllerHeadCache(),
  }
  try {
    const merged = await mergeLogs({
      foldScope: options?.controllerHeadCache,
      ...options,
      did: controller,
      left: first,
      right: second,
    })
    return { ...merged, chain: currentChainSegment(merged.chain) }
  } catch (cause) {
    if (!ControllerErrors.isDirect(cause, 'CONTROLLER_LOG_TOO_LARGE')) throw cause
    throw new RevokeProofError('too-large', { cause })
  }
}

export type LifecycleProofLogParams = {
  controller: string
  ingested: IngestedControllerLog
  proof: ControllerLog
  options?: ControllerHeadResolutionOptions & CryptoOptions & YieldOptions
}

export async function lifecycleProofLog({
  controller,
  ingested,
  proof,
  options,
}: LifecycleProofLogParams): Promise<ControllerLog> {
  return await mergeLifecycleProofLogs({
    controller,
    first: ingested.log,
    second: {
      chain: ingested.log.chain,
      events: proof.events.filter(({ event }) => event.e !== ingested.after.head.epoch),
    },
    options,
  })
}

export type AuthenticateLifecycleProofParams = {
  controllerID: string
  verified: VerifiedLedgerEntry<DeviceValue>
  registry: DeviceRegistry
  options?: ControllerHeadResolutionOptions & CryptoOptions & YieldOptions
}

export async function authenticateLifecycleProof({
  controllerID,
  verified,
  registry,
  options,
}: AuthenticateLifecycleProofParams): Promise<AuthenticatedProof> {
  options = {
    ...options,
    controllerHeadCache: options?.controllerHeadCache ?? createControllerHeadCache(),
  }
  const controller = normalizeDID(controllerID)
  const subject = normalizeDID(verified.entry.subject)
  const value = verified.entry.value
  const previous = registry.controllers.get(controller)
  const floor = previous?.genFloor ?? 0
  if (
    (value.controller != null && normalizeDID(value.controller) !== controller) ||
    subject !== controller
  )
    throw new RevokeProofError('wrong-controller')
  const proof = value.proof
  if (value.op === 'log' || value.op === 'seed') {
    if (!isControllerLog(proof)) throw new RevokeProofError('not-authority-signed')
    if (value.op === 'seed' ? previous?.recordedLog != null : previous?.recordedLog == null)
      throw new RevokeProofError('detached')
    const ingested = await ingestControllerLog({
      controller,
      recorded: previous?.recordedLog,
      proof,
      previous,
      ...options,
    })
    if (value.op === 'log') {
      if (
        ingested.introduced.length === 0 &&
        ingested.before?.states.at(-1)?.digest === ingested.after.states.at(-1)?.digest
      )
        throw new RevokeProofError('effects-mismatch')
      const delta = effectDelta({
        before: ingested.before?.head,
        after: ingested.after.head,
        states: ingested.after.states,
        removedMembers: previous?.removedMembers,
      })
      if (delta.generation) throw new RevokeProofError('needs-reset')
      if (delta.denied.length > 0 || delta.removed.length > 0)
        throw new RevokeProofError('effects-mismatch')
    }
    return { recordedLog: ingested.log, genFloor: Math.max(floor, ingested.after.head.gen) }
  }
  if (!isControllerLog(proof)) throw new RevokeProofError('no-rev')
  if (proof.chain.length > 0 && proof.chain.every(({ event }) => event.g < floor))
    throw new RevokeProofError('generation-floor')
  if (
    value.op === 'reset' &&
    proof.chain[0]?.event.t === 'icp' &&
    proof.chain.every(({ event }) => event.g <= floor)
  )
    throw new RevokeProofError('generation-floor')
  if (value.op === 'revoke' && proof.chain.some(({ event }) => event.g > (previous?.genFloor ?? 0)))
    throw new RevokeProofError('needs-reset')
  const ingested = await ingestControllerLog({
    controller,
    recorded: previous?.recordedLog,
    proof,
    previous,
    ...options,
  })
  if (ingested.after.head.saturated) throw new RevokeProofError('too-large')
  const delta = effectDelta({
    before: ingested.before?.head,
    after: ingested.after.head,
    states: ingested.after.states,
    removedMembers: previous?.removedMembers,
  })
  if (value.op === 'reset') {
    if (!delta.generation || ingested.after.head.gen <= floor)
      throw new RevokeProofError('generation-floor')
  } else if (delta.generation) throw new RevokeProofError('needs-reset')
  const proofLog = await lifecycleProofLog({ controller, ingested, proof, options })
  const context = await effectProofContext({
    controller,
    log: proofLog,
    removedMembers: previous?.removedMembers,
    options,
  })
  const expected = await context.claimsFor(previous?.recordedLog, floor)
  if (value.effects == null || (value.effects.length === 0 && value.op !== 'reset'))
    throw new RevokeProofError('no-rev')
  const target = (claim: EffectClaim) =>
    claim.kind === 'deny'
      ? `deny:${normalizeDID(claim.did)}`
      : `remove:${normalizeDID(claim.member.did)}:${claim.member.add}`
  if (
    value.effects.length !== expected.length ||
    expected.some((claim, index) => {
      const declared = value.effects?.[index]
      return declared == null || target(claim) !== target(declared)
    })
  )
    throw new RevokeProofError('effects-mismatch')
  for (const claim of value.effects) {
    if (value.op !== 'reset' && 'snapshot' in claim.ref) throw new RevokeProofError('no-rev')
    await context.effectOf(claim, floor)
  }
  const resetIndex =
    value.op === 'reset'
      ? ingested.log.chain.findIndex(
          ({ event }, index, chain) => index > 0 && event.g > (chain[index - 1]?.event.g ?? 0),
        )
      : -1
  return {
    recordedLog: ingested.log,
    genFloor: Math.max(floor, ingested.after.head.gen),
    ...(resetIndex < 0 ? {} : { resetRef: { snapshot: resetIndex } }),
  }
}

export type IsEvidencedChildParams = {
  tokens?: TokenLookup
  group: GroupHandle
  leaf: LeafCredentialFacts
  denied?: ReadonlySet<string>
}

export function isEvidencedChild({
  group,
  leaf,
  denied = denySetOf(group.registry),
  tokens = group.tokenLookup(),
}: IsEvidencedChildParams): boolean {
  const controller = group.anchor.controller
  if (controller == null || leaf.identity == null) return false
  let parsed: MLSCredentialIdentity
  try {
    parsed = parseMLSCredentialIdentity(leaf.identity)
  } catch {
    return false
  }
  if (parsed.controller == null || normalizeDID(parsed.controller.id) !== normalizeDID(controller))
    return false
  return hasHolderEvidence({
    tokens,
    parsed,
    signaturePublicKey: leaf.signaturePublicKey,
    denied,
    trustedGrantLifetime: group.anchor.trustedGrantLifetime ?? 2_592_000,
  })
}

export function isExemptMember(group: GroupHandle, leafIndex: number): boolean {
  const leaf = stateLeaf(engineStateFor(group), leafIndex)
  return leaf != null && isEvidencedChild({ group, leaf: leafFacts(leaf) })
}

function effectsMatch(
  declared: Array<RevokedEffect> | undefined,
  derived: Array<RevokedEffect>,
): boolean {
  if (declared?.length !== derived.length) return false
  return derived.every((effect, index) => {
    const held = declared[index]
    if (held == null || normalizeDID(held.did) !== effect.did) return false
    const cascadedFrom = held.cascadedFrom == null ? undefined : normalizeDID(held.cascadedFrom)
    return cascadedFrom === effect.cascadedFrom
  })
}

export type LifecycleProofEffectsParams = {
  tokens?: TokenLookup
  group: GroupHandle
  verified: VerifiedLedgerEntry<DeviceValue>
  registry?: DeviceRegistry
  policy?: YieldOptions & ControllerHeadResolutionOptions
}

export async function lifecycleProofEffects({
  group,
  verified,
  registry = group.registry,
  policy,
  tokens = group.tokenLookup(),
}: LifecycleProofEffectsParams): Promise<LifecycleProofEffects> {
  const controllerID = group.anchor.controller
  if (controllerID == null) throw new RevokeProofError('wrong-controller')
  const controller = normalizeDID(controllerID)
  const options = {
    controllerHeadCache: policy?.controllerHeadCache ?? createControllerHeadCache(),
    resolveControllerChain: group.resolveControllerChain,
    crypto: group.crypto,
    yield: policy?.yield,
    tokens,
  }
  const subject = normalizeDID(verified.entry.subject)
  const value = verified.entry.value
  const issuerController = group.bindingOfDID(verified.issuer)?.controller
  if (
    verified.entry.groupID !== group.groupID ||
    issuerController == null ||
    normalizeDID(issuerController) !== controller
  ) {
    throw new RevokeProofError('wrong-controller')
  }
  const previous = registry.controllers.get(controller)
  if (await isRemovedManager({ registry, controller, did: verified.issuer, ...options }))
    throw new RevokeProofError('effects-mismatch')
  const leaves: Array<{ did: string; leafIndex: number; generation?: number }> = []
  for (const member of group.listMembers()) {
    const binding = group.bindingOfDID(member.id)
    const folded =
      binding?.head == null
        ? undefined
        : await foldChain({
            did: controller,
            chain: await resolveControllerHead({
              ...options,
              registry,
              controllerID: binding.controller ?? controller,
              head: binding.head,
            }),
            options,
          })
    leaves.push({
      did: normalizeDID(member.id),
      leafIndex: member.leafIndex,
      generation: folded?.ok ? folded.states.at(-1)?.gen : undefined,
    })
  }
  const timeFloor = previous?.timeFloor ?? 0
  if (value.op === 'clock') {
    if (subject !== controller) throw new RevokeProofError('wrong-controller')
    if (value.time == null || !Number.isFinite(value.time))
      throw new RevokeProofError('effects-mismatch')
    if (value.attest === true) {
      const folded =
        previous?.recordedLog == null
          ? undefined
          : await foldControllerLog({ did: controller, log: previous.recordedLog, options })
      const eligible = effectiveAttestingMembers({
        head: folded?.ok ? folded.head : undefined,
        projection: previous,
        time: value.time,
      }).some(
        ([, member]) =>
          normalizeDID(member.did) === normalizeDID(verified.issuer) &&
          (value.time as number) > (previous?.attestations.get(member.key) ?? 0),
      )
      if (!eligible) throw new RevokeProofError('effects-mismatch')
    } else if (
      value.time <= timeFloor ||
      value.time >
        Math.max(
          await attestedTreeTime({
            tree: treeView(engineStateFor(group)),
            registry: group.registry,
            controllerID: controller,
            ...options,
          }),
          await attestedTreeTime({
            tree: treeView(engineStateFor(group)),
            registry,
            controllerID: controller,
            ...options,
          }),
        )
    ) {
      throw new RevokeProofError('effects-mismatch')
    }
    return {
      controller,
      recordedLog: previous?.recordedLog ?? { chain: [], events: [] },
      genFloor: previous?.genFloor ?? 0,
      timeFloor: value.attest === true ? timeFloor : value.time,
      revoked: [],
      removed: [],
      removeLeafIndices: [],
    }
  }
  const authenticated = await authenticateLifecycleProof({
    controllerID: controller,
    verified,
    registry,
    options,
  })
  if (value.op === 'log') {
    const index = group.findMemberLeafIndex(verified.issuer)
    const leaf = index == null ? undefined : stateLeaf(engineStateFor(group), index)
    if (leaf == null) throw new RevokeProofError('wrong-controller')
    if (denySetOf(registry).has(normalizeDID(verified.issuer)))
      throw new LeafBindingError('denied-id')
    if (await isLapsed({ group, leaf, registry, options })) throw new LeafLapsedError('lapsed')
    const before = historySize({
      tree: treeView(engineStateFor(group)),
      entries: group.ledger.map(({ verified }) => verified),
    })
    if (before + proofSize(value.proof) > HISTORY_HORIZON) throw new RevokeProofError('too-large')
    return {
      controller,
      ...authenticated,
      timeFloor,
      revoked: [],
      removed: [],
      removeLeafIndices: [],
    }
  }
  if (value.op !== 'revoke' && value.op !== 'reset') throw new RevokeProofError('no-rev')
  const candidate = await registryApply({
    tokens,
    verified: { ...verified, entry: { ...verified.entry, value: { ...value, revoked: [] } } },
    state: registry,
    controllerID: controller,
    options,
  })
  for (const digest of value.survivors ?? []) {
    const raw = resolveToken({ digest, lookup: tokens })
    const { payload } = readCapability(raw)
    assertControllerGrant(payload, controller)
    if (payload.capDigest != null || payload.mbr == null)
      throw new LeafBindingError('issuer-mismatch')
    if (await isRemovedManager({ registry: candidate, controller, did: payload.aud, ...options }))
      throw new LeafBindingError('member-removed')
    assertCapabilityLifetime(payload, group.anchor.trustedGrantLifetime ?? 2_592_000)
    const leaf = group.bindingOfDID(payload.aud)
    const key = capabilityKey(payload).publicKey
    if (
      leaf?.controller !== controller ||
      key.length !== leaf.leafKey.length ||
      key.some((byte, index) => byte !== leaf.leafKey[index])
    )
      throw new LeafBindingError('confirmation-invalid')
    const status = await memberRootStatus({
      registry: candidate,
      controller,
      root: {
        kind: 'member',
        did: payload.iss,
        add: payload.mbr.add,
        gen: payload.mbr.g,
      },
      ...options,
    })
    if (status.status !== 'effective')
      throw new LeafBindingError(
        status.status === 'removed' ? 'member-removed' : 'member-unavailable',
      )
    const resolver = createRegistryControllerResolver({
      controllerID: controller,
      prefix: candidate.controllers.get(controller)?.recordedLog?.chain ?? [],
      registry: candidate,
      controllerHeadCache: options.controllerHeadCache,
      crypto: group.crypto,
      yield: options.yield,
    }).frozen()
    const token = await verifyToken({
      keyPurpose: 'authority',
      ...options,
      token: raw,
      methods: [resolver],
      historic: true,
      atTime: payload.iat,
      allowUnsigned: false,
    })
    assertCapabilityToken(token)
    await checkCapability({
      ...options,
      permission: { act: MLS_LEAF_ACT, res: MLS_LEAF_RES },
      payload: payload,
      atTime: payload.iat,
      methods: [resolver],
      maxDepth: 1,
      maxMemberGrantLifetime: group.anchor.trustedGrantLifetime ?? 2_592_000,
    })
  }
  const resetRef = authenticated.resetRef
  if (value.op === 'reset' && resetRef == null) throw new RevokeProofError('no-rev')
  const resetDIDs = new Set(
    value.op === 'reset'
      ? leaves
          .filter((leaf) => leaf.generation != null && leaf.generation < authenticated.genFloor)
          .map(({ did }) => did)
      : [],
  )
  const claims: Array<EffectClaim> =
    resetRef == null
      ? [...(value.effects ?? [])]
      : [
          ...[...resetDIDs].map((did): EffectClaim => ({ kind: 'deny', did, ref: resetRef })),
          ...(value.effects ?? []).filter(
            (claim) => claim.kind !== 'deny' || !resetDIDs.has(normalizeDID(claim.did)),
          ),
        ]
  const cascade = await cascadeOf({
    leaves: group.listMembers().flatMap((member) => {
      const binding = group.bindingOfDID(member.id)
      if (binding?.controller == null || binding.head == null) return []
      return [
        {
          did: member.id,
          leafIndex: member.leafIndex,
          binding: { ...binding, id: binding.controller, head: binding.head },
          leafKey: binding.leafKey,
        },
      ]
    }),
    claims,
    before: registry,
    after: candidate,
    controller,
    ...options,
  })
  if (value.op === 'reset')
    cascade.revoked = cascade.revoked.filter(
      ({ did, cascadedFrom }) => resetDIDs.has(did) || cascadedFrom != null,
    )
  const before = historySize({
    tree: treeView(engineStateFor(group)),
    entries: group.ledger.map(({ verified }) => verified),
  })
  const after = before + proofSize(value.proof)
  if (after > HISTORY_HORIZON && after > before) throw new RevokeProofError('too-large')
  return {
    controller,
    ...authenticated,
    timeFloor,
    ...cascade,
  }
}

export type VerifyLifecycleProofParams = {
  tokens?: TokenLookup
  group: GroupHandle
  verified: VerifiedLedgerEntry<DeviceValue>
  registry?: DeviceRegistry
  policy?: YieldOptions & ControllerHeadResolutionOptions
}

export async function verifyLifecycleProof({
  group,
  verified,
  registry = group.registry,
  policy,
  tokens = group.tokenLookup(),
}: VerifyLifecycleProofParams): Promise<LifecycleProofEffects> {
  const effects = await lifecycleProofEffects({ tokens, group, verified, registry, policy })
  const value = verified.entry.value
  if (
    (value.op === 'revoke' || value.op === 'reset') &&
    (!effectsMatch(value.revoked, effects.revoked) || !effectsMatch(value.removed, effects.removed))
  )
    throw new RevokeProofError('effects-mismatch')
  return effects
}
