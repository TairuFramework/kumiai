import { decodeKey, digestOf } from '@kokuin/controller'
import { type CryptoOptions, normalizeDID } from '@kokuin/token'
import { equalBytes } from '@sozai/bytes'
import type { Now } from '@sozai/runtime'

import { bindingLimitsOf, LEDGER_HEAD_EXTENSION_TYPE } from './anchor.js'
import {
  assertCapabilityLifetime,
  capabilityKey,
  MAX_LEAF_LIFETIME,
  MAX_TRUSTED_GRANT_LIFETIME,
  readCapability,
} from './capability.js'
import { resolveToken, type TokenLookup, tokenSetOf } from './capability-tokens.js'
import { foldChain } from './controller-log.js'
import {
  type ControllerBinding,
  type ControllerHeadRef,
  parseMLSCredentialIdentity,
} from './credential.js'
import {
  type ControllerHeadResolutionOptions,
  createControllerHeadCache,
  prefixRelation,
  resolveControllerHead,
} from './embedded-resolver.js'
import {
  assertDirectGrant,
  checkHolderEvidence,
  type DeferredMember,
  type JudgingContext,
} from './engine/authentication.js'
import {
  type IncomingFacts,
  type LeafCredentialFacts,
  leafFacts,
  type ProposalFacts,
} from './engine/incoming.js'
import { credentialEqual, leafFromTree as leafAt } from './engine/lifecycle.js'
import type { EngineState } from './engine/state.js'
import {
  candidateIdentity,
  type OwnedLeaf,
  type OwnedTree,
  ownedTreeView,
  replacedTreeView,
  stateLeaf,
  stateLeafTree,
  stateLeaves,
  stateRemoved,
} from './engine/state-access.js'
import { type TreeView, treeView } from './engine/tree.js'
import { LeafBindingError, LeafLapsedError, LeaveEntryError, RevokeProofError } from './errors.js'
import { assertBindingAuthorTime } from './group-credential.js'
import { engineStateFor, type GroupHandle, registryAt } from './group-handle.js'
import { decodeLedgerHead } from './head.js'
import { HISTORY_HORIZON, historySize } from './history.js'
import { HUB_ENTRY_TYPE } from './hub-entry.js'
import { assertHubEntrySignersRetained } from './hub-entry-signers.js'
import type { MLSIdentity } from './identity.js'
import { leavingOf, missingLeaveClosures } from './leaving.js'
import type { VerifiedLedgerEntry } from './ledger.js'
import { isEvidencedChild, verifyLifecycleProof } from './lifecycle-proof.js'
import {
  effectiveAttestingMembers,
  effectiveAuthorityOf,
  memberRootStatus,
  memberRootsOf,
  projectionFold,
} from './member-root.js'
import {
  type CommitPolicyContext,
  changesHubController,
  evaluateGroupContextExtensions,
  isAdminLeaf,
} from './policy.js'
import {
  DEVICE_ENTRY_TYPE,
  type DeviceRegistry,
  type DeviceValue,
  denySetOf,
  mayReadmitResetDevice,
  registryApply,
} from './registry.js'
import { isRemovedManager } from './removed-manager.js'
import { assertNewerBinding, bindingIssuedAt, stalePairedAdd } from './stale-leaf.js'
import type { GroupExtension, YieldOptions } from './types.js'

export { leafAt } from './engine/lifecycle.js'

const commitRejectionReasons = ['binding', 'lapse', 'floor', 'policy', 'invalid'] as const
export type CommitRejectionReason = (typeof commitRejectionReasons)[number]

export function isCommitRejectionReason(value: unknown): value is CommitRejectionReason {
  return commitRejectionReasons.some((reason) => reason === value)
}

export function rejectionReason(error: unknown): CommitRejectionReason {
  if (error instanceof LeafLapsedError) return 'lapse'
  if (error instanceof LeafBindingError) {
    if (error.detail === 'generation-floor') return 'floor'
    return ['denied-id', 'identity-change'].includes(error.detail) ? 'invalid' : 'binding'
  }
  if (
    error instanceof RevokeProofError &&
    ['generation-floor', 'time-regression'].includes(error.detail)
  )
    return 'floor'
  return 'invalid'
}

function identity(leaf: LeafCredentialFacts) {
  if (leaf.identity == null) throw new LeafBindingError('identity-change')
  return parseMLSCredentialIdentity(leaf.identity)
}

function sameLeaf(a: LeafCredentialFacts, b: LeafCredentialFacts): boolean {
  return (
    a.identity != null &&
    b.identity != null &&
    equalBytes(a.identity, b.identity) &&
    equalBytes(a.signaturePublicKey, b.signaturePublicKey)
  )
}

export type AttestedTreeTimeParams = {
  tokens: TokenLookup
  tree: TreeView
  registry: DeviceRegistry
  controllerID: string
} & ControllerHeadResolutionOptions &
  CryptoOptions &
  YieldOptions

export async function attestedTreeTime({
  tree,
  registry,
  controllerID,
  ...options
}: AttestedTreeTimeParams): Promise<number> {
  const tokens = options.tokens
  const controller = normalizeDID(controllerID)
  const projection = registry.controllers.get(controller)
  const folded = await projectionFold({ controller, projection, options })
  const head = folded?.ok && !folded.head.saturated ? folded.head : undefined
  const effective = new Map(effectiveAttestingMembers({ head, projection }))
  const attestations = new Map<string, number>()
  for (const member of effective.values())
    attestations.set(member.key, projection?.attestations.get(member.key) ?? 0)
  let rootTime = 0
  for (const leaf of tree.leaves()) {
    const parsed = parseMLSCredentialIdentity(leaf.identity)
    const binding = parsed.controller
    if (
      binding?.capabilityDigest == null ||
      binding.member != null ||
      normalizeDID(binding.id) !== controller
    )
      continue
    if (await isRemovedManager({ registry, controller, did: parsed.id, ...options })) continue
    const payload = readCapability(
      resolveToken({ digest: binding.capabilityDigest, lookup: tokens }),
    ).payload
    const parent =
      payload.capDigest == null
        ? undefined
        : resolveToken({ digest: payload.capDigest, lookup: tokens })
    const attested = parent == null ? payload : readCapability(parent).payload
    if (attested.mbr == null) {
      if (normalizeDID(attested.iss) === controller) rootTime = Math.max(rootTime, attested.iat)
      continue
    }
    const member = effective.get(attested.mbr.add)
    if (
      member == null ||
      attested.mbr.g !== head?.gen ||
      normalizeDID(member.did) !== normalizeDID(attested.iss)
    )
      continue
    attestations.set(member.key, Math.max(attestations.get(member.key) ?? 0, attested.iat))
  }
  const times = [...attestations.values()].sort((a, b) => b - a)
  const quorum = times.length === 1 ? times[0] : times[1]
  return Math.max(projection?.timeFloor ?? 0, rootTime, quorum ?? 0)
}

export type TreeTimeParams = {
  group: Pick<GroupHandle, 'members' | 'anchor' | 'registry' | 'tokenLookup'> &
    CryptoOptions &
    ControllerHeadResolutionOptions
  controllerID: string
  registry?: DeviceRegistry
  options?: YieldOptions & ControllerHeadResolutionOptions & { tokens?: TokenLookup }
}

export async function treeTime({
  group,
  controllerID,
  registry = group.registry,
  options,
}: TreeTimeParams): Promise<number> {
  return await attestedTreeTime({
    tokens: options?.tokens ?? group.tokenLookup(),
    tree: group.members(),
    registry: group.anchor.controller == null ? { ...registry, controllers: new Map() } : registry,
    controllerID,
    controllerHeadCache: options?.controllerHeadCache,
    resolveControllerChain: group.resolveControllerChain,
    crypto: group.crypto,
    yield: options?.yield,
  })
}

export type IsLapsedParams = {
  group: Pick<GroupHandle, 'members' | 'anchor' | 'registry' | 'tokenLookup'> &
    CryptoOptions &
    ControllerHeadResolutionOptions
  leaf: OwnedLeaf
  registry?: DeviceRegistry
  options?: YieldOptions & ControllerHeadResolutionOptions & { tokens?: TokenLookup }
}

export async function isLapsed({
  group,
  leaf,
  registry = group.registry,
  options,
}: IsLapsedParams): Promise<boolean> {
  options = {
    ...options,
    controllerHeadCache: options?.controllerHeadCache ?? createControllerHeadCache(),
  }
  const controller = group.anchor.controller
  if (controller == null) return false
  const binding = identity(leafFacts(leaf)).controller
  const expiry =
    binding == null
      ? undefined
      : await leafExpiry({
          tokens: options?.tokens ?? group.tokenLookup(),
          binding,
          registry,
          controller,
          controllerHeadCache: options?.controllerHeadCache,
          resolveControllerChain: group.resolveControllerChain,
          crypto: group.crypto,
          yield: options?.yield,
        })
  return (
    expiry != null &&
    expiry < (await treeTime({ group, controllerID: controller, registry, options }))
  )
}

export type LeafExpiryParams = {
  tokens: TokenLookup
  binding: ControllerBinding
  registry: DeviceRegistry
  controller: string
} & ControllerHeadResolutionOptions &
  CryptoOptions &
  YieldOptions

export async function leafExpiry({
  binding,
  registry,
  controller,
  ...options
}: LeafExpiryParams): Promise<number | undefined> {
  options.controllerHeadCache ??= createControllerHeadCache()
  const tokens = options.tokens
  const did = normalizeDID(controller)
  const projection = registry.controllers.get(did)
  if (binding.member == null) {
    if (binding.capabilityDigest == null) throw new LeafBindingError('controller-mismatch')
    const { payload } = readCapability(
      resolveToken({ digest: binding.capabilityDigest, lookup: tokens }),
    )
    const authority = await effectiveAuthorityOf({
      leaf: { did: payload.aud, binding, leafKey: capabilityKey(payload).publicKey },
      registry,
      controller,
      ...options,
    })
    return 'root' in authority && authority.expiry != null
      ? Math.min(payload.exp, authority.expiry)
      : payload.exp
  }
  if (normalizeDID(binding.id) !== did) return undefined
  const log = projection?.recordedLog
  if (
    log == null ||
    prefixRelation({
      recorded: log,
      prefix: await resolveControllerHead({
        ...options,
        registry,
        controllerID: binding.id,
        head: binding.head,
      }),
    }) !== 'contained'
  )
    return undefined
  const folded = await projectionFold({ controller: did, projection, options })
  if (!folded?.ok) return undefined
  const member = folded.head.members.get(binding.member.add)
  const memberDID = member?.did ?? projection?.removedMembers.get(binding.member.add)?.did
  if (memberDID == null) return undefined
  const survivor = projection?.survivorGrants.get(normalizeDID(memberDID))
  const leafKey =
    member == null
      ? survivor == null
        ? undefined
        : capabilityKey(readCapability(survivor).payload).publicKey
      : decodeKey(member.key).publicKey
  if (leafKey != null) {
    const authority = await effectiveAuthorityOf({
      leaf: { did: memberDID, binding, leafKey },
      registry,
      controller,
      ...options,
    })
    if ('root' in authority && authority.expiry != null) return authority.expiry
  }
  const status = await memberRootStatus({
    registry,
    controller: did,
    root: {
      kind: 'member',
      did: memberDID,
      add: binding.member.add,
      gen: binding.member.g,
    },
    ...options,
  })
  return status.status === 'effective' ? status.lease : undefined
}

type ReplacesRevokedIssuerParams = {
  tokens: TokenLookup
  group: GroupHandle
  binding: ControllerBinding
  old: ControllerBinding
}

function replacesRevokedIssuer({
  tokens,
  group,
  binding,
  old,
}: ReplacesRevokedIssuerParams): boolean {
  const controller = group.anchor.controller
  if (controller == null || normalizeDID(binding.id) !== normalizeDID(controller)) return false
  if (binding.member != null || old.member != null || old.capabilityDigest == null) return false
  if (binding.capabilityDigest == null) throw new LeafBindingError('controller-mismatch')
  if (
    readCapability(resolveToken({ digest: binding.capabilityDigest, lookup: tokens })).payload
      .capDigest !== undefined
  )
    return false
  const current = readCapability(
    resolveToken({ digest: old.capabilityDigest, lookup: tokens }),
  ).payload
  return (
    current.capDigest !== undefined &&
    group.registry.devices.get(normalizeDID(current.iss))?.status === 'revoked'
  )
}

type AssertSuccessorParams = {
  tokens: TokenLookup
  group: GroupHandle
  leaf: LeafCredentialFacts
  previous: LeafCredentialFacts
}

function assertSuccessor({ tokens, group, leaf, previous }: AssertSuccessorParams): void {
  const next = identity(leaf)
  const old = identity(previous)
  const binding = next.controller
  if (
    next.id !== old.id ||
    next.longForm !== old.longForm ||
    !equalBytes(leaf.signaturePublicKey, previous.signaturePublicKey) ||
    (old.controller != null && (binding == null || binding.id !== old.controller.id))
  )
    throw new LeafBindingError('identity-change')
  if (
    binding != null &&
    old.controller != null &&
    bindingIssuedAt(binding, tokens) < bindingIssuedAt(old.controller, tokens) &&
    !replacesRevokedIssuer({ tokens, group, binding, old: old.controller })
  )
    throw new LeafBindingError('renewal-order')
}

type CheckBindingParams = {
  group: GroupHandle
  leaf: LeafCredentialFacts
  previous?: LeafCredentialFacts
  welcome?: boolean
  judging?: JudgingContext
}

async function checkBinding({
  group,
  leaf,
  previous,
  welcome = false,
  judging = { registry: group.registry, stage: 'full', mode: 'admit' },
}: CheckBindingParams): Promise<void> {
  const tokens = judging.tokens ?? group.tokenLookup()
  const parsed = identity(leaf)
  const binding = parsed.controller
  const controller = group.anchor.controller
  if (controller != null && binding == null) throw new LeafBindingError('floating-refused')
  if (
    controller != null &&
    binding != null &&
    normalizeDID(binding.id) !== normalizeDID(controller)
  )
    throw new LeafBindingError('controller-mismatch')
  if (
    controller == null &&
    binding != null &&
    memberRootsOf({ tokens, binding, leafDID: parsed.id }).some(
      ({ root }) => root.kind === 'member',
    )
  )
    throw new LeafBindingError('controller-mismatch')
  const registry = judging.registry
  const full = judging.stage === 'full'
  if (
    full &&
    registry != null &&
    controller != null &&
    (await isRemovedManager({
      registry,
      controller,
      did: parsed.id,
      crypto: group.crypto,
      yield: judging.yield,
    }))
  )
    throw new LeafBindingError('member-removed')
  const denied = full && registry != null ? denySetOf(registry) : new Set<string>()
  if (
    denied.has(normalizeDID(parsed.id)) &&
    !(await mayReadmitResetDevice({
      registry: registry ?? group.registry,
      parsed,
      options: {
        controllerHeadCache: judging.controllerHeadCache,
        resolveControllerChain: group.resolveControllerChain,
        crypto: group.crypto,
        yield: judging.yield,
      },
    }))
  )
    throw new LeafBindingError('denied-id')
  const record = full ? registry?.devices.get(normalizeDID(parsed.id)) : undefined
  if (record != null && (binding == null || normalizeDID(binding.id) !== record.controller))
    throw new LeafBindingError('controller-mismatch')
  if (previous != null) assertSuccessor({ tokens, group, leaf, previous })
  if (binding == null) return
  const limits = bindingLimitsOf(group.anchor)
  if (limits.directGrantsOnly) assertDirectGrant({ binding, tokens })
  const trustedGrantLifetime = limits.trustedGrantLifetime ?? MAX_TRUSTED_GRANT_LIFETIME
  checkHolderEvidence({
    tokens,
    parsed,
    signaturePublicKey: leaf.signaturePublicKey,
    trustedGrantLifetime,
  })
  if (binding.member == null) {
    if (binding.capabilityDigest == null) throw new LeafBindingError('controller-mismatch')
    const payload = readCapability(
      resolveToken({ digest: binding.capabilityDigest, lookup: tokens }),
    ).payload
    assertCapabilityLifetime(payload, limits.leafLifetime ?? MAX_LEAF_LIFETIME)
    const parent =
      payload.capDigest == null
        ? undefined
        : resolveToken({ digest: payload.capDigest, lookup: tokens })
    if (parent != null)
      assertCapabilityLifetime(readCapability(parent).payload, trustedGrantLifetime)
    if (
      payload.capDigest != null &&
      denied.has(normalizeDID(payload.iss)) &&
      !((welcome || judging.mode === 'retain') && isEvidencedChild({ group, leaf, denied, tokens }))
    )
      throw new LeafBindingError('denied-issuer')
  }
  const folded = await foldChain({
    did: binding.id,
    chain: await resolveControllerHead({
      crypto: group.crypto,
      resolveControllerChain: group.resolveControllerChain,
      registry,
      controllerID: binding.id,
      head: binding.head,
      controllerHeadCache: judging.controllerHeadCache,
      yield: judging.yield,
    }),
    options: {
      crypto: group.crypto,
      yield: judging.yield,
      controllerHeadCache: judging.controllerHeadCache,
    },
  })
  if (!folded.ok) throw new LeafBindingError('controller-mismatch')
  if (
    full &&
    controller != null &&
    (folded.states.at(-1)?.gen ?? 0) <
      (registry?.controllers.get(normalizeDID(controller))?.genFloor ?? 0)
  )
    throw new LeafBindingError('generation-floor')
}

type CheckAdmissionExpiryParams = {
  group: GroupHandle
  leaf: LeafCredentialFacts
  registry?: DeviceRegistry
  options?: YieldOptions & ControllerHeadResolutionOptions & { tokens?: TokenLookup }
}

async function checkAdmissionExpiry({
  group,
  leaf,
  registry = group.registry,
  options,
}: CheckAdmissionExpiryParams): Promise<void> {
  const binding = identity(leaf).controller
  if (binding == null) return
  const expiry = await leafExpiry({
    tokens: options?.tokens ?? group.tokenLookup(),
    binding,
    registry,
    controller: binding.id,
    controllerHeadCache: options?.controllerHeadCache,
    resolveControllerChain: group.resolveControllerChain,
    crypto: group.crypto,
    yield: options?.yield,
  })
  if (expiry == null) throw new LeafBindingError('member-unavailable')
  if (expiry <= (await treeTime({ group, controllerID: binding.id, registry, options })))
    throw new LeafLapsedError('lapsed')
}

type CheckEntryParams = {
  group: GroupHandle
  leaf: LeafCredentialFacts
  previous?: LeafCredentialFacts
  judging?: JudgingContext
}

async function checkEntry({
  group,
  leaf,
  previous,
  judging = { registry: group.registry, stage: 'full', mode: 'admit' },
}: CheckEntryParams): Promise<void> {
  await checkBinding({ group, leaf, previous, welcome: false, judging })
  if (judging.mode === 'admit')
    await checkAdmissionExpiry({ group, leaf, registry: judging.registry, options: judging })
}

type ValidateBoundLeafParams = {
  group: GroupHandle
  leaf: OwnedLeaf
  previous?: OwnedLeaf
  welcome?: boolean
  judging?: JudgingContext
}

async function validateBoundLeaf({
  group,
  leaf,
  previous,
  welcome = false,
  judging = { registry: group.registry, stage: 'full', mode: 'admit' },
}: ValidateBoundLeafParams): Promise<void> {
  const tokens = judging.tokens ?? group.tokenLookup()
  const limits = bindingLimitsOf(group.anchor)
  await checkBinding({
    group,
    leaf: leafFacts(leaf),
    previous: previous == null ? undefined : leafFacts(previous),
    welcome,
    judging,
  })
  await leaf.verify({
    tokens: () => tokens,
    resolveControllerChain: group.resolveControllerChain,
    crypto: group.crypto,
    yield: judging.yield,
    controllerHeadCache: judging.controllerHeadCache,
    judging: () => ({
      ...judging,
      registry: group.anchor.controller == null ? undefined : judging.registry,
    }),
    deviceDenySet: () => (judging.registry == null ? new Set() : denySetOf(judging.registry)),
    mayKeepDeniedIssuer: () =>
      (welcome || judging.mode === 'retain') && group.anchor.controller != null,
    leafLifetime: () => limits.leafLifetime,
    trustedGrantLifetime: () => limits.trustedGrantLifetime,
    directGrantsOnly: () => limits.directGrantsOnly,
  })
}

export type ValidateEntryParams = {
  group: GroupHandle
  leaf: OwnedLeaf
  previous?: OwnedLeaf
  judging?: JudgingContext
}

export async function validateEntry({
  group,
  leaf,
  previous,
  judging = { registry: group.registry, stage: 'full', mode: 'admit' },
}: ValidateEntryParams): Promise<void> {
  judging = {
    ...judging,
    controllerHeadCache: judging.controllerHeadCache ?? createControllerHeadCache(),
  }
  await validateBoundLeaf({ group, leaf, previous, welcome: false, judging })
  const leaseDeferred =
    judging.deferredMembers?.has('primary') === true &&
    identity(leafFacts(leaf)).controller?.member != null
  if (judging.mode === 'admit' && !leaseDeferred)
    await checkAdmissionExpiry({
      group,
      leaf: leafFacts(leaf),
      registry: judging.registry,
      options: judging,
    })
}

export function isUnchangedCredential(
  previous: LeafCredentialFacts,
  leaf: LeafCredentialFacts,
): boolean {
  return (
    credentialEqual(previous, leaf) &&
    equalBytes(previous.signaturePublicKey, leaf.signaturePublicKey)
  )
}

export type IsUnchangedLeafParams = {
  tree: OwnedTree
  index: number
  leaf: LeafCredentialFacts
}

export function isUnchangedLeaf({ tree, index, leaf }: IsUnchangedLeafParams): boolean {
  const held = leafAt(tree, index)
  return held != null && isUnchangedCredential(held, leaf)
}

type SurvivorOrigin = { kind: 'commit'; before: OwnedTree } | { kind: 'welcome' }

type CheckSurvivorsParams = {
  tokens?: TokenLookup
  group: GroupHandle
  tree: TreeView
  registry: DeviceRegistry
  origin: SurvivorOrigin
  policy?: YieldOptions & ControllerHeadResolutionOptions
}

async function checkSurvivors({
  group,
  tree,
  registry,
  origin,
  policy,
  tokens = group.tokenLookup(),
}: CheckSurvivorsParams): Promise<void> {
  const denied = denySetOf(registry)
  const controller = group.anchor.controller
  const { directGrantsOnly } = bindingLimitsOf(group.anchor)
  const options = {
    controllerHeadCache: policy?.controllerHeadCache ?? createControllerHeadCache(),
    resolveControllerChain: group.resolveControllerChain,
    crypto: group.crypto,
    yield: policy?.yield,
    tokens,
  }
  for (const member of tree.leaves()) {
    const leaf = member
    const old = origin.kind === 'commit' ? leafAt(origin.before, member.leafIndex) : undefined
    const unchanged = old != null && sameLeaf(leafFacts(old), leaf)
    const parsed = identity(leaf)
    if (
      denied.has(normalizeDID(parsed.id)) &&
      !(await mayReadmitResetDevice({ registry, parsed, options }))
    )
      throw new LeafBindingError('denied-id')
    if (parsed.controller == null) {
      if (controller != null) throw new LeafBindingError('floating-refused')
      continue
    }
    const binding = parsed.controller
    const payload =
      binding.member != null || binding.capabilityDigest == null
        ? undefined
        : readCapability(resolveToken({ digest: binding.capabilityDigest, lookup: tokens })).payload
    if (directGrantsOnly) assertDirectGrant({ binding, tokens })
    if (
      payload?.capDigest != null &&
      denied.has(normalizeDID(payload.iss)) &&
      !(
        (origin.kind === 'welcome' || unchanged) &&
        isEvidencedChild({ group, leaf, denied, tokens })
      )
    )
      throw new LeafBindingError('denied-issuer')
    if (controller != null) {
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
      if (normalizeDID(binding.id) !== normalizeDID(controller) || !folded.ok)
        throw new LeafBindingError('controller-mismatch')
      if (
        (folded.states.at(-1)?.gen ?? 0) <
        (registry.controllers.get(normalizeDID(controller))?.genFloor ?? 0)
      )
        throw new LeafBindingError('generation-floor')
      const authority = await effectiveAuthorityOf({
        leaf: { did: parsed.id, binding, leafKey: leaf.signaturePublicKey },
        registry,
        controller,
        ...options,
      })
      if ('status' in authority && authority.status === 'removed')
        throw new LeafBindingError('member-removed')
    }
  }
}

export async function validateWelcomeTree(
  group: GroupHandle,
  context: JudgingContext = { registry: group.registry, stage: 'full', mode: 'rejudge' },
): Promise<void> {
  const judging = {
    ...context,
    controllerHeadCache: context.controllerHeadCache ?? createControllerHeadCache(),
  }
  const tokens = group.tokenLookup()
  const validateWithSingleOperationResolver = async ({
    leafIndex,
    leaf,
  }: {
    leafIndex: number
    leaf: OwnedLeaf
  }) => {
    const own = leafIndex === group.ownLeafIndex
    await validateBoundLeaf({
      group,
      leaf,
      welcome: !own,
      judging: own ? { ...judging, mode: 'admit' } : judging,
    })
    if (judging.stage === 'full' && own)
      await checkAdmissionExpiry({
        group,
        leaf: leafFacts(leaf),
        registry: judging.registry,
        options: judging,
      })
  }
  const leaves = stateLeaves(engineStateFor(group))
  for (const leaf of leaves) await validateWithSingleOperationResolver(leaf)
  if (judging.stage === 'full')
    await checkSurvivors({
      tokens,
      group,
      tree: treeView(engineStateFor(group)),
      registry: judging.registry ?? group.registry,
      origin: {
        kind: 'welcome',
      },
      policy: judging,
    })
}

export type PrepareLifecycleGateParams = ControllerHeadResolutionOptions &
  YieldOptions & {
    tokens?: TokenLookup
    group: GroupHandle
    entries: Array<VerifiedLedgerEntry>
    entryIDs?: Array<string>
    candidateRegistry: DeviceRegistry
    context: CommitPolicyContext
    externalLeaf?: OwnedLeaf
  }

export type LifecycleGate = {
  check: (incoming: IncomingFacts) => Promise<void>
  postApply: (state: EngineState) => Promise<void>
}

export async function prepareLifecycleGate(
  params: PrepareLifecycleGateParams,
): Promise<LifecycleGate> {
  const { group, entries, candidateRegistry, context, externalLeaf } = params
  const controller = group.anchor.controller
  const tokens = params.tokens ?? group.tokenLookup()
  const options = {
    controllerHeadCache: params.controllerHeadCache ?? createControllerHeadCache(),
    resolveControllerChain: group.resolveControllerChain,
    crypto: group.crypto,
    yield: params.yield,
    tokens,
  }
  if (controller == null) {
    for (const { entry, issuer } of entries) {
      if (entry.type !== DEVICE_ENTRY_TYPE) continue
      const capability = (entry.value as DeviceValue).capability
      const binding = group.bindingOfDID(issuer)
      if (
        capability != null &&
        binding?.controller != null &&
        readCapability(capability).payload.exp <
          (await treeTime({
            group,
            controllerID: binding.controller,
            registry: candidateRegistry,
            options,
          }))
      )
        throw new LeafLapsedError('lapsed')
    }
  }
  const before = stateLeafTree(engineStateFor(group))
  const ledger = group.ledger.map(({ verified }) => verified)
  const afterLedger = [...ledger, ...entries]
  const beforeSize =
    controller == null
      ? 0
      : historySize({
          tree: ownedTreeView(before),
          entries: ledger,
        })
  const beforeTime =
    controller == null
      ? 0
      : await treeTime({
          group,
          controllerID: controller,
          registry: group.registry,
          options,
        })
  const leaving = new Set(leavingOf({ registry: group.registry, members: group.listMembers() }))
  const leavingIndices = new Set(
    group
      .listMembers()
      .filter(({ id }) => leaving.has(normalizeDID(id)))
      .map(({ leafIndex }) => leafIndex),
  )
  const lapsed = new Set<number>()
  if (controller != null) {
    for (let index = 0; index < before.leaves.length; index++) {
      const leaf = leafAt(before, index)
      const binding = leaf == null ? undefined : identity(leafFacts(leaf)).controller
      const expiry =
        binding == null
          ? undefined
          : await leafExpiry({ binding, registry: group.registry, controller, ...options })
      if (expiry != null && expiry < beforeTime) lapsed.add(index)
    }
  }
  const opOf = ({ entry }: VerifiedLedgerEntry) => (entry.value as DeviceValue).op
  const lifecycleEntries = entries.filter(
    (verified) =>
      verified.entry.type === DEVICE_ENTRY_TYPE &&
      ['revoke', 'reset', 'clock', 'log', 'seed'].includes(opOf(verified)),
  )
  const logs = lifecycleEntries.filter((verified) => opOf(verified) === 'log')
  if (controller != null && lifecycleEntries.some((verified) => opOf(verified) === 'seed'))
    throw new RevokeProofError('detached')
  const proofs = lifecycleEntries.filter((verified) => ['revoke', 'reset'].includes(opOf(verified)))
  const clocks = lifecycleEntries.filter((verified) => opOf(verified) === 'clock')
  const proofCarriesOtherEntries =
    proofs.length > 0 &&
    entries.length !==
      proofs.length +
        clocks.length +
        entries.filter(
          ({ entry }) =>
            entry.type === HUB_ENTRY_TYPE ||
            (entry.type === DEVICE_ENTRY_TYPE && (entry.value as DeviceValue).op === 'left'),
        ).length
  if (
    controller != null &&
    (proofs.length > 1 ||
      logs.length > 1 ||
      clocks.length > 1 ||
      (logs.length > 0 && proofs.length > 0) ||
      proofCarriesOtherEntries)
  )
    throw new RevokeProofError('effects-mismatch')
  const expectedRemoves = new Set<number>()
  if (controller != null) {
    let registry = group.registry
    for (const entry of lifecycleEntries) {
      const verified = entry as VerifiedLedgerEntry<DeviceValue>
      const effects = await verifyLifecycleProof({
        tokens,
        group,
        verified,
        registry,
        policy: options,
      })
      registry = await registryApply({
        tokens,
        verified,
        state: registry,
        controllerID: controller,
        options,
      })
      if (['revoke', 'reset'].includes(opOf(entry)))
        for (const index of effects.removeLeafIndices) expectedRemoves.add(index)
    }
  }
  const judging = (index: number | undefined, leaf: LeafCredentialFacts): JudgingContext => {
    const held = index == null ? undefined : leafAt(before, index)
    return {
      tokens,
      registry: candidateRegistry,
      controllerHeadCache: options.controllerHeadCache,
      stage: 'full',
      mode: held != null && sameLeaf(leafFacts(held), leaf) ? 'retain' : 'admit',
      yield: params.yield,
    }
  }
  if (externalLeaf != null)
    await validateEntry({
      group,
      leaf: externalLeaf,
      judging: judging(undefined, leafFacts(externalLeaf)),
    })
  let incomingCommit: Extract<IncomingFacts, { kind: 'commit' }> | undefined

  function checkSize(tree: TreeView): void {
    if (controller == null) return
    const size = historySize({
      tree,
      entries: afterLedger,
    })
    if (size > HISTORY_HORIZON && size > beforeSize) throw new LeafBindingError('history-horizon')
  }
  async function checkTime(tree: TreeView): Promise<void> {
    if (controller == null) return
    if (
      (await attestedTreeTime({
        tree,
        registry: candidateRegistry,
        controllerID: controller,
        ...options,
      })) < beforeTime
    )
      throw new RevokeProofError('time-regression')
  }
  function checkRegistryAdds(proposals: Array<ProposalFacts>): void {
    for (const { entry } of entries) {
      if (entry.type !== DEVICE_ENTRY_TYPE) continue
      const value = entry.value as DeviceValue
      if (value.op !== 'register' && value.op !== 'add') continue
      const subject = normalizeDID(entry.subject)
      const held = group.registry.devices.get(subject)
      if (held != null && held.controller !== normalizeDID(value.controller as string))
        throw new LeafBindingError('controller-mismatch')
      const current = group.bindingOfDID(subject)
      if (current != null && current.controller !== normalizeDID(value.controller as string))
        throw new LeafBindingError('controller-mismatch')
      for (const proposal of proposals) {
        if (proposal.kind !== 'add') continue
        const parsed = identity(proposal.leaf)
        if (
          normalizeDID(parsed.id) === subject &&
          (parsed.controller == null ||
            normalizeDID(parsed.controller.id) !== normalizeDID(value.controller as string))
        )
          throw new LeafBindingError('controller-mismatch')
      }
    }
  }
  const check = async (incoming: IncomingFacts): Promise<void> => {
    if (
      incoming.kind === 'commit' &&
      missingLeaveClosures({
        group,
        change: incoming,
        entries: entries.map((verified, index) => ({
          verified,
          entryID: params.entryIDs?.[index] ?? '',
        })),
      }).length > 0
    )
      throw new LeaveEntryError('transition-mismatch')
    const proposals = incoming.kind === 'commit' ? incoming.proposals : [incoming.proposal]
    if (incoming.kind === 'commit') incomingCommit = incoming
    const committerIndex =
      incoming.kind === 'commit' && incoming.committer?.kind === 'member'
        ? incoming.committer.leafIndex
        : undefined
    if (
      proposals.some(
        (proposal) =>
          proposal.kind === 'groupContextExtensions' &&
          changesHubController({ current: context.currentExtensions, next: proposal.extensions }),
      ) &&
      (incoming.kind !== 'commit' ||
        committerIndex == null ||
        (controller == null && !isAdminLeaf(context, committerIndex)))
    ) {
      throw new Error('Unauthorised hub controller change')
    }
    checkRegistryAdds(proposals)
    const external = proposals.some((proposal) => proposal.kind === 'externalInit')
    const removes = proposals.filter((proposal) => proposal.kind === 'remove')
    if (external) {
      if (
        incoming.kind !== 'commit' ||
        externalLeaf == null ||
        proposals.length !== 2 ||
        removes.length !== 1
      )
        throw new Error('Invalid external replacement')
      const remove = removes[0]
      if (remove == null || remove.kind !== 'remove') throw new Error('Missing replacement target')
      const old = leafAt(before, remove.removed)
      if (old == null) throw new LeafBindingError('identity-change')
      await checkEntry({
        group,
        leaf: leafFacts(externalLeaf),
        previous: leafFacts(old),
        judging: judging(remove.removed, leafFacts(externalLeaf)),
      })
      const tree = replacedTreeView({ tree: before, index: remove.removed, leaf: externalLeaf })
      await checkTime(tree)
      checkSize(tree)
      return
    }
    if (controller != null && proofs.length > 0) {
      const actual = removes.map((proposal) => (proposal.kind === 'remove' ? proposal.removed : -1))
      if (
        actual.length !== expectedRemoves.size ||
        new Set(actual).size !== expectedRemoves.size ||
        actual.some((index) => !expectedRemoves.has(index))
      )
        throw new RevokeProofError('removes-mismatch')
      if (
        incoming.kind !== 'commit' ||
        committerIndex == null ||
        expectedRemoves.has(committerIndex)
      )
        throw new RevokeProofError('effects-mismatch')
    }
    for (const proposal of proposals) {
      const proposalSender =
        proposal.sender.kind === 'member' ? proposal.sender.leafIndex : undefined
      if (proposal.kind === 'other') {
        if (controller != null) throw new Error('Unsupported lifecycle proposal')
        continue
      }
      const sender = proposalSender ?? (incoming.kind === 'commit' ? committerIndex : undefined)
      if (
        controller != null &&
        proofs.length > 0 &&
        proposal.kind !== 'remove' &&
        proposal.kind !== 'groupContextExtensions'
      )
        throw new RevokeProofError('effects-mismatch')
      switch (proposal.kind) {
        case 'add': {
          await checkEntry({
            group,
            leaf: proposal.leaf,
            judging: judging(undefined, proposal.leaf),
          })
          const parsed = identity(proposal.leaf)
          const record = candidateRegistry.devices.get(normalizeDID(parsed.id))
          if (
            record != null &&
            (parsed.controller == null || normalizeDID(parsed.controller.id) !== record.controller)
          )
            throw new LeafBindingError('controller-mismatch')
          break
        }
        case 'update': {
          const old = proposal.predecessor
          if (old == null || sender == null) throw new LeafBindingError('identity-change')
          await checkEntry({
            group,
            leaf: proposal.leaf,
            previous: old,
            judging: judging(sender, proposal.leaf),
          })
          break
        }
        case 'remove': {
          const target = proposal.removed
          const old = leafAt(before, target)
          const selfRemoval =
            proposalSender === target && (incoming.kind === 'proposal' || committerIndex !== target)
          const authorised =
            proofs.length > 0 ||
            lapsed.has(target) ||
            selfRemoval ||
            (incoming.kind === 'commit' && leavingIndices.has(target))
          const replacement =
            controller == null ||
            authorised ||
            old == null ||
            incoming.kind !== 'commit' ||
            committerIndex == null
              ? undefined
              : stalePairedAdd({
                  before,
                  target,
                  proposals,
                  committer: committerIndex,
                  denied: [denySetOf(group.registry), denySetOf(candidateRegistry)],
                })
          if (replacement != null && old != null) {
            await checkEntry({
              group,
              leaf: replacement,
              previous: leafFacts(old),
              judging: judging(target, replacement),
            })
            assertNewerBinding(replacement, leafFacts(old), tokens)
          }
          if (controller != null && (old == null || !(authorised || replacement != null)))
            throw new Error('Unauthorised Remove')
          break
        }
        case 'groupContextExtensions':
          if (evaluateGroupContextExtensions(proposal.extensions, context) === 'reject')
            throw new Error('Invalid extensions')
          break
        default:
          if (controller != null) throw new Error('Unsupported lifecycle proposal')
      }
    }
    if (
      incoming.kind === 'commit' &&
      context.commitEnactsEntries &&
      !proposals.some((proposal) => proposal.kind === 'groupContextExtensions')
    )
      throw new Error('Missing head move')
    if (controller != null && incoming.kind === 'commit' && committerIndex != null) {
      const sender = leafAt(before, committerIndex)
      if (
        sender != null &&
        (await isRemovedManager({
          registry: group.registry,
          controller,
          did: identity(leafFacts(sender)).id,
          ...options,
        }))
      )
        throw new LeafBindingError('member-removed')
      const changesMoreThanHead = proposals.some(
        (proposal) =>
          proposal.kind !== 'groupContextExtensions' ||
          changesHubController({ current: context.currentExtensions, next: proposal.extensions }),
      )
      const enactsNonClock = entries.some(
        (verified) => verified.entry.type !== DEVICE_ENTRY_TYPE || opOf(verified) !== 'clock',
      )
      if (sender != null && lapsed.has(committerIndex) && (changesMoreThanHead || enactsNonClock))
        throw new LeafLapsedError('lapsed')
    }
    if (incoming.kind === 'commit') await checkTime(incoming.candidate)
    if (incoming.kind === 'commit')
      await assertHubEntrySignersRetained({
        group,
        registry: candidateRegistry,
        tree: incoming.candidate,
        entries,
        entryIDs: params.entryIDs ?? [],
        controllerHeadCache: options.controllerHeadCache,
        yield: params.yield,
      })
    checkSize(incoming.candidate)
    await checkSurvivors({
      tokens,
      group,
      tree: incoming.candidate,
      registry: candidateRegistry,
      origin: { kind: 'commit', before },
      policy: { ...params, controllerHeadCache: options.controllerHeadCache },
    })
  }
  const postApply = async (state: EngineState): Promise<void> => {
    if (incomingCommit == null || stateRemoved(state)) return
    const external =
      (incomingCommit.committer?.kind === 'member'
        ? incomingCommit.committer.leafIndex
        : undefined) == null
    const senderIndex =
      incomingCommit.committer?.kind === 'member' ? incomingCommit.committer.leafIndex : undefined
    const hasRemoves = incomingCommit.proposals.some((proposal) => proposal.kind === 'remove')
    if (!external && senderIndex != null) {
      const next = stateLeaf(state, senderIndex)
      const old = leafAt(before, senderIndex)
      if (
        next != null &&
        old != null &&
        (!credentialEqual(next, old) ||
          !equalBytes(next.signaturePublicKey, old.signaturePublicKey))
      ) {
        if (controller != null && (hasRemoves || proofs.length > 0))
          throw new LeafBindingError('identity-change')
        await validateEntry({
          group,
          leaf: next,
          previous: old,
          judging: judging(senderIndex, leafFacts(next)),
        })
      }
    }
    if (controller != null && senderIndex != null) {
      const old = leafAt(before, senderIndex)
      const next = stateLeaf(state, senderIndex)
      const binding = next == null ? undefined : identity(leafFacts(next)).controller
      const expiry =
        binding == null
          ? undefined
          : await leafExpiry({ binding, registry: candidateRegistry, controller, ...options })
      if (
        old != null &&
        lapsed.has(senderIndex) &&
        (next == null ||
          credentialEqual(old, next) ||
          expiry == null ||
          expiry <
            (await treeTime({
              group,
              controllerID: controller,
              registry: candidateRegistry,
              options,
            })))
      )
        throw new LeafLapsedError('lapsed')
    }
    await checkTime(treeView(state))
    checkSize(treeView(state))
    await checkSurvivors({
      tokens,
      group,
      tree: treeView(state),
      registry: candidateRegistry,
      origin: { kind: 'commit', before },
      policy: { ...params, controllerHeadCache: options.controllerHeadCache },
    })
  }
  return { check, postApply }
}

export type AssertSenderNotLapsedParams = YieldOptions &
  ControllerHeadResolutionOptions & {
    tokens?: TokenLookup
    group: GroupHandle
    tree: OwnedTree
    leafIndex: number | null | undefined
    extensions: Array<GroupExtension>
  }

export async function assertSenderNotLapsed(params: AssertSenderNotLapsedParams): Promise<void> {
  const { group, tree, leafIndex, extensions } = params
  const controller = group.anchor.controller
  if (controller == null || leafIndex == null) return
  const leaf = leafAt(tree, leafIndex)
  if (leaf == null) return
  const data = extensions.find((extension) => extension.type === LEDGER_HEAD_EXTENSION_TYPE)?.data
  const expected = data instanceof Uint8Array ? decodeLedgerHead(data) : null
  if (expected == null) throw new Error('Missing epoch ledger head')
  const registry = await registryAt({ group, head: expected.head, yield: params.yield })
  const tokens = params.tokens ?? group.tokenLookup()
  const options = {
    controllerHeadCache: params.controllerHeadCache ?? createControllerHeadCache(),
    resolveControllerChain: group.resolveControllerChain,
    crypto: group.crypto,
    yield: params.yield,
    tokens,
  }
  if (
    await isRemovedManager({ registry, controller, did: identity(leafFacts(leaf)).id, ...options })
  )
    throw new LeafBindingError('member-removed')
  const binding = identity(leafFacts(leaf)).controller
  const expiry =
    binding == null ? undefined : await leafExpiry({ binding, registry, controller, ...options })
  if (
    expiry != null &&
    expiry <
      (await attestedTreeTime({
        tree: ownedTreeView(tree),
        registry,
        controllerID: controller,
        ...options,
      }))
  )
    throw new LeafLapsedError('lapsed')
}

export type AssertRecoveryBindingParams = YieldOptions & {
  capabilityTokens?: Array<string>
  now: Now
  group: GroupHandle
  identity: MLSIdentity
  controller: ControllerBinding
  deferMissingMember?: boolean
}

/** @internal */
export async function assertRecoveryBinding(
  params: AssertRecoveryBindingParams,
): Promise<{ deferred: boolean }> {
  const deferredMembers = params.deferMissingMember === true ? new Set<DeferredMember>() : undefined
  const { group, identity: ownIdentity, controller } = params
  const controllerHeadCache = createControllerHeadCache()
  const tokens: TokenLookup = {
    held: group.tokenLookup().held,
    carried: tokenSetOf(params.capabilityTokens ?? []),
  }
  assertBindingAuthorTime({
    tokens,
    controller: controller,
    nowSeconds: Math.floor(params.now() / 1000),
  })
  const index = group.findMemberLeafIndex(normalizeDID(ownIdentity.id))
  const old = index == null ? undefined : stateLeaf(engineStateFor(group), index)
  if (old == null || index == null) throw new LeafBindingError('identity-change')
  const { leaf, preview } = candidateIdentity({
    state: engineStateFor(group),
    index,
    identity: ownIdentity,
    controller,
  })
  await validateEntry({
    group,
    leaf,
    previous: old,
    judging: {
      tokens,
      registry: group.registry,
      stage: 'full',
      mode: 'admit',
      yield: params.yield,
      controllerHeadCache,
      ...(deferredMembers == null ? {} : { deferredMembers }),
    },
  })
  const deferred = deferredMembers != null && deferredMembers.size > 0
  const tree = preview()
  const controllerID = group.anchor.controller
  if (controllerID == null) return { deferred }
  if (
    deferredMembers?.has('primary') !== true &&
    (await attestedTreeTime({
      tree: tree,
      tokens,
      registry: group.registry,
      controllerID,
      controllerHeadCache,
      resolveControllerChain: group.resolveControllerChain,
      crypto: group.crypto,
      yield: params.yield,
    })) <
      (await treeTime({
        group,
        controllerID,
        registry: group.registry,
        options: { tokens, yield: params.yield },
      }))
  )
    throw new RevokeProofError('effects-mismatch')
  const ledger = group.ledger.map(({ verified }) => verified)
  const size = historySize({
    tree: tree,
    entries: ledger,
  })
  if (
    size > HISTORY_HORIZON &&
    size > historySize({ tree: treeView(engineStateFor(group)), entries: ledger })
  )
    throw new LeafBindingError('history-horizon')
  return { deferred }
}

export type AssertSuccessorBindingParams = {
  capabilityTokens: Array<string>
  group: GroupHandle
  identity: MLSIdentity
  controller: ControllerBinding
}

/** @internal */
export function assertSuccessorBinding({
  capabilityTokens,
  group,
  identity: ownIdentity,
  controller,
}: AssertSuccessorBindingParams): void {
  const tokens: TokenLookup = {
    held: group.tokenLookup().held,
    carried: tokenSetOf(capabilityTokens),
  }
  const index = group.findMemberLeafIndex(normalizeDID(ownIdentity.id))
  if (index == null) throw new LeafBindingError('identity-change')
  const { old, leaf } = candidateIdentity({
    state: engineStateFor(group),
    index,
    identity: ownIdentity,
    controller,
  })
  assertSuccessor({ tokens, group, leaf: leafFacts(leaf), previous: leafFacts(old) })
}

export type RecordedController = { head: ControllerHeadRef | null; generation: number }

export async function recordedController(group: GroupHandle): Promise<RecordedController | null> {
  if (group.anchor.controller == null) return null
  const controller = normalizeDID(group.anchor.controller)
  const projection = group.registry.controllers.get(controller)
  const genFloor = projection?.genFloor ?? 0
  const last = projection?.recordedLog?.chain.at(-1)?.event
  const folded = await projectionFold({ controller, projection, options: { crypto: group.crypto } })
  if (last == null || !folded?.ok) return { head: null, generation: genFloor }
  return {
    head: { sequence: last.s, digest: digestOf(last) },
    generation: Math.max(folded.head.gen, genFloor),
  }
}
