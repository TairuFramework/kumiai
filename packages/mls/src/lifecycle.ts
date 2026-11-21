import { decodeKey } from '@kokuin/controller'
import type { CryptoOptions } from '@kokuin/token'
import { normalizeDID, type OwnIdentity } from '@kokuin/token'
import { toB64 } from '@sozai/codec'
import {
  type ClientState,
  defaultCredentialTypes,
  defaultProposalTypes,
  type GroupContextExtension,
  type IncomingMessageCallback,
  isDefaultCredential,
  isDefaultProposal,
  type LeafNode,
  leafNodeSources,
  nodeTypes,
  type ProposalWithSender,
  type RatchetTree,
} from 'ts-mls'

import { type GroupAnchor, LEDGER_HEAD_EXTENSION_TYPE } from './anchor.js'
import { checkHolderEvidence, type JudgingContext, verifyLeafCredential } from './authentication.js'
import {
  assertCapabilityLifetime,
  capabilityKey,
  MAX_LEAF_LIFETIME,
  MAX_TRUSTED_GRANT_LIFETIME,
  readCapability,
} from './capability.js'
import { foldChain } from './controller-log.js'
import {
  type ControllerBinding,
  type GroupMember,
  parseMLSCredentialIdentity,
} from './credential.js'
import { prefixRelation } from './embedded-resolver.js'
import { LeafBindingError, LeafLapsedError, RevokeProofError } from './errors.js'
import { assertBindingAuthorTime, makeMLSCredential } from './group-credential.js'
import { type GroupHandle, registryAt } from './group-handle.js'
import { decodeLedgerHead } from './head.js'
import { HISTORY_HORIZON, historySize } from './history.js'
import type { VerifiedLedgerEntry } from './ledger.js'
import { isEvidencedChild, verifyLifecycleProof } from './lifecycle-proof.js'
import {
  effectiveAttestingMembers,
  effectiveAuthorityOf,
  memberRootStatus,
  memberRootsOf,
  projectionFold,
} from './member-root.js'
import { type CommitPolicyContext, evaluateGroupContextExtensions } from './policy.js'
import {
  beaconOf,
  DEVICE_ENTRY_TYPE,
  type DeviceRegistry,
  type DeviceValue,
  denySetOf,
  mayReadmitResetDevice,
  registryApply,
} from './registry.js'
import { assertNewerBinding, bindingIssuedAt, stalePairedAdd } from './stale-leaf.js'
import type { YieldOptions } from './types.js'

export type CommitRejectionReason = 'binding' | 'lapse' | 'floor' | 'policy' | 'invalid'

export function rejectionReason(error: unknown): CommitRejectionReason {
  if (error instanceof LeafLapsedError) return 'lapse'
  if (error instanceof LeafBindingError) {
    if (error.reason === 'generation-floor') return 'floor'
    return ['denied-id', 'identity-change'].includes(error.reason) ? 'invalid' : 'binding'
  }
  if (
    error instanceof RevokeProofError &&
    ['generation-floor', 'time-regression'].includes(error.reason)
  )
    return 'floor'
  return 'invalid'
}

function identity(leaf: LeafNode) {
  if (
    !isDefaultCredential(leaf.credential) ||
    leaf.credential.credentialType !== defaultCredentialTypes.basic
  ) {
    throw new LeafBindingError('identity-change')
  }
  return parseMLSCredentialIdentity(leaf.credential.identity)
}

export function leafAt(tree: ClientState['ratchetTree'], index: number): LeafNode | undefined {
  const node = tree[index * 2]
  return node?.nodeType === nodeTypes.leaf ? node.leaf : undefined
}

export type AttestedTreeTimeParams = {
  tree: ClientState['ratchetTree']
  registry: DeviceRegistry
  controllerID: string
} & CryptoOptions &
  YieldOptions

export async function attestedTreeTime({
  tree,
  registry,
  controllerID,
  ...options
}: AttestedTreeTimeParams): Promise<number> {
  const controller = normalizeDID(controllerID)
  const projection = registry.controllers.get(controller)
  const folded = await projectionFold(controller, projection, options)
  const head = folded?.ok && !folded.head.saturated ? folded.head : undefined
  const effective = new Map(effectiveAttestingMembers(head, projection))
  const attestations = new Map<string, number>()
  for (const member of effective.values())
    attestations.set(member.key, projection?.attestations.get(member.key) ?? 0)
  let rootTime = 0
  for (const node of tree) {
    if (node?.nodeType !== nodeTypes.leaf) continue
    const binding = identity(node.leaf).controller
    if (
      binding?.capability == null ||
      binding.member != null ||
      normalizeDID(binding.id) !== controller
    )
      continue
    const payload = readCapability(binding.capability).payload
    const parent = Array.isArray(payload.cap) ? payload.cap[0] : payload.cap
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

type PublicMembershipInputs = CryptoOptions &
  YieldOptions & {
    tree: ClientState['ratchetTree']
    anchor: GroupAnchor
    registry: DeviceRegistry
  }

async function publicTreeTime(
  params: PublicMembershipInputs,
  controllerID: string,
): Promise<number> {
  return attestedTreeTime({
    tree: params.tree,
    registry:
      params.anchor.controller == null
        ? { ...params.registry, controllers: new Map() }
        : params.registry,
    controllerID,
    yield: params.yield,
    crypto: params.crypto,
  })
}

async function publicLeafLapsed(params: PublicMembershipInputs, leaf: LeafNode): Promise<boolean> {
  const controller = params.anchor.controller
  if (controller == null) return false
  const binding = identity(leaf).controller
  const expiry =
    binding == null
      ? undefined
      : await leafExpiry({
          binding,
          registry: params.registry,
          controller,
          yield: params.yield,
          crypto: params.crypto,
        })
  return expiry != null && expiry < (await publicTreeTime(params, controller))
}

export async function treeTime(
  group: PublicLifecycleGroup,
  controllerID: string,
  registry: DeviceRegistry = group.registry,
  options?: YieldOptions,
): Promise<number> {
  return await attestedTreeTime({
    tree: group.state.ratchetTree,
    registry: group.anchor.controller == null ? { ...registry, controllers: new Map() } : registry,
    controllerID,
    crypto: group.crypto,
    yield: options?.yield,
  })
}

export async function isLapsed(
  group: PublicLifecycleGroup,
  leaf: LeafNode,
  registry: DeviceRegistry = group.registry,
  options?: YieldOptions,
): Promise<boolean> {
  const controller = group.anchor.controller
  if (controller == null) return false
  const binding = identity(leaf).controller
  const expiry =
    binding == null
      ? undefined
      : await leafExpiry({
          binding,
          registry,
          controller,
          crypto: group.crypto,
          yield: options?.yield,
        })
  return expiry != null && expiry < (await treeTime(group, controller, registry, options))
}

export type LeafExpiryParams = {
  binding: ControllerBinding
  registry: DeviceRegistry
  controller: string
} & CryptoOptions &
  YieldOptions

export async function leafExpiry({
  binding,
  registry,
  controller,
  ...options
}: LeafExpiryParams): Promise<number | undefined> {
  const did = normalizeDID(controller)
  const projection = registry.controllers.get(did)
  if (binding.member == null) {
    if (binding.capability == null) throw new LeafBindingError('controller-mismatch')
    const { payload } = readCapability(binding.capability)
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
  if (log == null || prefixRelation({ recorded: log, prefix: binding.prefix }) !== 'contained')
    return undefined
  const folded = await projectionFold(did, projection, options)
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

/** @internal The handle and public projection share credential parsing and leaf order. */
export function* publicMembers(
  params: Pick<PublicMembershipInputs, 'tree' | 'registry'>,
): Generator<GroupMember> {
  for (const [index, node] of params.tree.entries()) {
    if (node?.nodeType !== nodeTypes.leaf || !('identity' in node.leaf.credential)) continue
    let parsed: ReturnType<typeof parseMLSCredentialIdentity>
    try {
      parsed = parseMLSCredentialIdentity(node.leaf.credential.identity)
    } catch {
      continue
    }
    const controller = parsed.controller?.id
    const beacon =
      controller == null
        ? undefined
        : beaconOf({ registry: params.registry, controllerDID: controller })
    const admission =
      node.leaf.leafNodeSource === leafNodeSources.key_package
        ? toB64(node.leaf.hpkePublicKey)
        : undefined
    yield {
      leafIndex: index / 2,
      id: parsed.id,
      longForm: parsed.longForm ?? parsed.id,
      ...(controller ? { controller } : {}),
      ...(beacon ? { controllerBeacon: beacon } : {}),
      ...(admission != null ? { admission } : {}),
    }
  }
}

export type PublicRuntimeFacts = { members: Array<string>; ownPresent: boolean; lapsed: boolean }

/** Pure projection of validated public inputs; it performs no authentication or host callbacks. */
export async function publicMembershipFacts(
  params: PublicMembershipInputs & { ownerDID: string },
): Promise<PublicRuntimeFacts> {
  const members = [...publicMembers(params)]
  const own = members.find((member) => normalizeDID(member.id) === normalizeDID(params.ownerDID))
  const leaf = own == null ? undefined : leafAt(params.tree, own.leafIndex)
  return {
    members: members.map((member) => normalizeDID(member.id)),
    ownPresent: own != null,
    lapsed: leaf != null && (await publicLeafLapsed(params, leaf)),
  }
}

type PublicLifecycleGroup = Pick<GroupHandle, 'anchor' | 'registry'> &
  CryptoOptions & {
    state: Pick<ClientState, 'ratchetTree'>
  }

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, index) => byte === b[index])
}

function credentialEqual(
  a: Pick<LeafNode, 'credential'>,
  b: Pick<LeafNode, 'credential'>,
): boolean {
  return (
    isDefaultCredential(a.credential) &&
    isDefaultCredential(b.credential) &&
    a.credential.credentialType === defaultCredentialTypes.basic &&
    b.credential.credentialType === defaultCredentialTypes.basic &&
    bytesEqual(a.credential.identity, b.credential.identity)
  )
}

/**
 * Whether a direct capability from the anchor's controller replaces a leaf whose issuer the group
 * recorded revoked. Such a replacement only trades a revoked issuer's credential for the
 * controller's own, so it need not be newer.
 */
function replacesRevokedIssuer(
  group: PublicLifecycleGroup,
  binding: ControllerBinding,
  old: ControllerBinding,
): boolean {
  const controller = group.anchor.controller
  if (controller == null || normalizeDID(binding.id) !== normalizeDID(controller)) return false
  if (binding.member != null || old.member != null || old.capability == null) return false
  if (binding.capability == null) throw new LeafBindingError('controller-mismatch')
  if (readCapability(binding.capability).payload.cap !== undefined) return false
  const current = readCapability(old.capability).payload
  return (
    current.cap !== undefined &&
    group.registry.devices.get(normalizeDID(current.iss))?.status === 'revoked'
  )
}

async function checkBinding(
  group: PublicLifecycleGroup,
  leaf: LeafNode,
  previous?: LeafNode,
  /** The leaf arrives in a Welcome tree rather than as an entry. */
  welcome = false,
  judging: JudgingContext = { registry: group.registry, stage: 'full', mode: 'admit' },
): Promise<void> {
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
    memberRootsOf({ binding, leafDID: parsed.id }).some(({ root }) => root.kind === 'member')
  )
    throw new LeafBindingError('controller-mismatch')
  const registry = judging.registry
  const full = judging.stage === 'full'
  const denied = full && registry != null ? denySetOf(registry) : new Set<string>()
  if (
    denied.has(normalizeDID(parsed.id)) &&
    !(await mayReadmitResetDevice(registry ?? group.registry, parsed, {
      crypto: group.crypto,
      yield: judging.yield,
    }))
  )
    throw new LeafBindingError('denied-id')
  const record = full ? registry?.devices.get(normalizeDID(parsed.id)) : undefined
  if (record != null && (binding == null || normalizeDID(binding.id) !== record.controller))
    throw new LeafBindingError('controller-mismatch')
  if (previous != null) {
    const old = identity(previous)
    if (
      parsed.id !== old.id ||
      parsed.longForm !== old.longForm ||
      !bytesEqual(leaf.signaturePublicKey, previous.signaturePublicKey) ||
      (old.controller != null && (binding == null || binding.id !== old.controller.id))
    )
      throw new LeafBindingError('identity-change')
    if (
      binding != null &&
      old.controller != null &&
      bindingIssuedAt(binding) < bindingIssuedAt(old.controller) &&
      !replacesRevokedIssuer(group, binding, old.controller)
    )
      throw new LeafBindingError('renewal-order')
  }
  if (binding == null) return
  checkHolderEvidence(
    parsed,
    leaf.signaturePublicKey,
    controller == null
      ? MAX_TRUSTED_GRANT_LIFETIME
      : (group.anchor.trustedGrantLifetime ?? 2_592_000),
  )
  if (binding.member == null) {
    if (binding.capability == null) throw new LeafBindingError('controller-mismatch')
    const payload = readCapability(binding.capability).payload
    assertCapabilityLifetime(
      payload,
      controller == null ? MAX_LEAF_LIFETIME : (group.anchor.leafLifetime ?? 86_400),
    )
    const parent = Array.isArray(payload.cap) ? payload.cap[0] : payload.cap
    if (parent != null)
      assertCapabilityLifetime(
        readCapability(parent).payload,
        controller == null
          ? MAX_TRUSTED_GRANT_LIFETIME
          : (group.anchor.trustedGrantLifetime ?? 2_592_000),
      )
    if (
      payload.cap != null &&
      denied.has(normalizeDID(payload.iss)) &&
      !((welcome || judging.mode === 'retain') && isEvidencedChild(group, leaf, denied))
    )
      throw new LeafBindingError('denied-issuer')
  }
  const folded = await foldChain(binding.id, binding.prefix, {
    crypto: group.crypto,
    yield: judging.yield,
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

async function checkAdmissionExpiry(
  group: PublicLifecycleGroup,
  leaf: LeafNode,
  registry: DeviceRegistry = group.registry,
  options?: YieldOptions,
): Promise<void> {
  const binding = identity(leaf).controller
  if (binding == null) return
  const expiry = await leafExpiry({
    binding,
    registry,
    controller: binding.id,
    crypto: group.crypto,
    yield: options?.yield,
  })
  if (expiry == null) throw new LeafBindingError('member-unavailable')
  if (expiry <= (await treeTime(group, binding.id, registry, options)))
    throw new LeafLapsedError('lapsed')
}

async function checkEntry(
  group: PublicLifecycleGroup,
  leaf: LeafNode,
  previous?: LeafNode,
  judging: JudgingContext = { registry: group.registry, stage: 'full', mode: 'admit' },
): Promise<void> {
  await checkBinding(group, leaf, previous, false, judging)
  if (judging.mode === 'admit') await checkAdmissionExpiry(group, leaf, judging.registry, judging)
}

async function validateBoundLeaf(
  group: PublicLifecycleGroup,
  leaf: LeafNode,
  previous?: LeafNode,
  welcome = false,
  judging: JudgingContext = { registry: group.registry, stage: 'full', mode: 'admit' },
): Promise<void> {
  await checkBinding(group, leaf, previous, welcome, judging)
  await verifyLeafCredential(leaf.credential, leaf.signaturePublicKey, {
    crypto: group.crypto,
    yield: judging.yield,
    judging: () => ({
      ...judging,
      registry: group.anchor.controller == null ? undefined : judging.registry,
    }),
    deviceDenySet: () => (judging.registry == null ? new Set() : denySetOf(judging.registry)),
    mayKeepDeniedIssuer: () =>
      (welcome || judging.mode === 'retain') && group.anchor.controller != null,
    leafLifetime: () =>
      group.anchor.controller == null ? undefined : (group.anchor.leafLifetime ?? 86_400),
    trustedGrantLifetime: () =>
      group.anchor.controller == null
        ? undefined
        : (group.anchor.trustedGrantLifetime ?? 2_592_000),
  })
}

export async function validateEntry(
  group: PublicLifecycleGroup,
  leaf: LeafNode,
  previous?: LeafNode,
  judging: JudgingContext = { registry: group.registry, stage: 'full', mode: 'admit' },
): Promise<void> {
  await validateBoundLeaf(group, leaf, previous, false, judging)
  if (judging.mode === 'admit') await checkAdmissionExpiry(group, leaf, judging.registry, judging)
}

/** The same credential and key a tree already holds at that leaf index. */
export function isUnchangedLeaf(
  tree: ClientState['ratchetTree'],
  index: number,
  leaf: Pick<LeafNode, 'credential' | 'signaturePublicKey'>,
): boolean {
  const held = leafAt(tree, index)
  return (
    held != null &&
    credentialEqual(held, leaf) &&
    bytesEqual(held.signaturePublicKey, leaf.signaturePublicKey)
  )
}

/**
 * Survivors of a commit are judged against the tree before it: an evidenced child keeps a denied
 * issuer only with the credential it already held there. A Welcome joiner has no earlier tree, so
 * it keeps any evidenced child the tree it received holds.
 */
type SurvivorOrigin = { kind: 'commit'; before: ClientState['ratchetTree'] } | { kind: 'welcome' }

async function checkSurvivors(
  group: PublicLifecycleGroup,
  tree: ClientState['ratchetTree'],
  registry: DeviceRegistry,
  origin: SurvivorOrigin,
  policy?: YieldOptions,
): Promise<void> {
  const denied = denySetOf(registry)
  const controller = group.anchor.controller
  const options = { crypto: group.crypto, yield: policy?.yield }
  for (const [position, node] of tree.entries()) {
    if (node?.nodeType !== nodeTypes.leaf) continue
    const parsed = identity(node.leaf)
    if (
      denied.has(normalizeDID(parsed.id)) &&
      !(await mayReadmitResetDevice(registry, parsed, options))
    )
      throw new LeafBindingError('denied-id')
    if (parsed.controller == null) {
      if (controller != null) throw new LeafBindingError('floating-refused')
      continue
    }
    const binding = parsed.controller
    const payload =
      binding.member != null || binding.capability == null
        ? undefined
        : readCapability(binding.capability).payload
    if (
      payload?.cap != null &&
      denied.has(normalizeDID(payload.iss)) &&
      !(
        (origin.kind === 'welcome' ||
          (position % 2 === 0 && isUnchangedLeaf(origin.before, position / 2, node.leaf))) &&
        isEvidencedChild(group, node.leaf, denied)
      )
    )
      throw new LeafBindingError('denied-issuer')
    if (controller != null) {
      const folded = await foldChain(binding.id, binding.prefix, options)
      if (normalizeDID(binding.id) !== normalizeDID(controller) || !folded.ok)
        throw new LeafBindingError('controller-mismatch')
      if (
        (folded.states.at(-1)?.gen ?? 0) <
        (registry.controllers.get(normalizeDID(controller))?.genFloor ?? 0)
      )
        throw new LeafBindingError('generation-floor')
      const authority = await effectiveAuthorityOf({
        leaf: { did: parsed.id, binding, leafKey: node.leaf.signaturePublicKey },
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
  judging: JudgingContext = { registry: group.registry, stage: 'full', mode: 'rejudge' },
): Promise<void> {
  await validatePublicWelcomeTree(group, group.state.privatePath.leafIndex, judging)
}

export async function validatePublicWelcomeTree(
  group: PublicLifecycleGroup,
  ownIndex?: number,
  judging: JudgingContext = { registry: group.registry, stage: 'full', mode: 'rejudge' },
): Promise<void> {
  for (const [index, node] of group.state.ratchetTree.entries()) {
    if (node?.nodeType !== nodeTypes.leaf) continue
    await validateBoundLeaf(group, node.leaf, undefined, true, judging)
    if (judging.stage === 'full' && ownIndex !== undefined && index === ownIndex * 2)
      await checkAdmissionExpiry(group, node.leaf, judging.registry, judging)
  }
  if (judging.stage === 'full')
    await checkSurvivors(
      group,
      group.state.ratchetTree,
      judging.registry ?? group.registry,
      {
        kind: 'welcome',
      },
      judging,
    )
}

export type IncomingMessage = Parameters<IncomingMessageCallback>[0]

export type PrepareLifecycleGateParams = YieldOptions & {
  group: GroupHandle
  entries: Array<VerifiedLedgerEntry>
  candidateRegistry: DeviceRegistry
  context: CommitPolicyContext
  externalLeaf?: LeafNode
}

export type LifecycleGate = {
  check: (incoming: IncomingMessage) => Promise<void>
  postApply: (state: ClientState) => Promise<void>
}

/** The callback judges proposals; survivors check the path before any state is installed. */
export async function prepareLifecycleGate(
  params: PrepareLifecycleGateParams,
): Promise<LifecycleGate> {
  const { group, entries, candidateRegistry, context, externalLeaf } = params
  const controller = group.anchor.controller
  const options = { crypto: group.crypto, yield: params.yield }
  if (controller == null) {
    for (const { entry, issuer } of entries) {
      if (entry.type !== DEVICE_ENTRY_TYPE) continue
      const capability = (entry.value as DeviceValue).capability
      const binding = group.bindingOfDID(issuer)
      if (
        capability != null &&
        binding?.controller != null &&
        readCapability(capability).payload.exp <
          (await treeTime(group, binding.controller, candidateRegistry, params))
      )
        throw new LeafLapsedError('lapsed')
    }
  }
  const before = group.state.ratchetTree
  const ledger = group.ledger.map(({ verified }) => verified)
  const afterLedger = [...ledger, ...entries]
  const beforeSize = controller == null ? 0 : historySize({ tree: before, entries: ledger })
  const beforeTime =
    controller == null ? 0 : await treeTime(group, controller, group.registry, params)
  const lapsed = new Set<number>()
  if (controller != null) {
    for (let index = 0; index * 2 < before.length; index++) {
      const leaf = leafAt(before, index)
      const binding = leaf == null ? undefined : identity(leaf).controller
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
  // A proof commit enacts its proof and at most one clock, nothing else.
  const proofCarriesOtherEntries =
    proofs.length > 0 && entries.length !== proofs.length + clocks.length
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
      const effects = await verifyLifecycleProof(group, verified, registry, options)
      registry = await registryApply(verified, registry, controller, options)
      if (['revoke', 'reset'].includes(opOf(entry)))
        for (const index of effects.removeLeafIndices) expectedRemoves.add(index)
    }
  }
  const judging = (index: number | undefined, leaf: LeafNode): JudgingContext => ({
    registry: candidateRegistry,
    stage: 'full',
    mode: index != null && isUnchangedLeaf(before, index, leaf) ? 'retain' : 'admit',
    yield: params.yield,
  })
  if (externalLeaf != null)
    await validateEntry(group, externalLeaf, undefined, judging(undefined, externalLeaf))
  let incomingCommit: Extract<IncomingMessage, { kind: 'commit' }> | undefined

  function checkSize(tree: ClientState['ratchetTree']): void {
    if (controller == null) return
    const size = historySize({ tree, entries: afterLedger })
    if (size > HISTORY_HORIZON && size > beforeSize) throw new LeafBindingError('history-horizon')
  }
  async function checkTime(tree: RatchetTree): Promise<void> {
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
  function checkRegistryAdds(proposals: Array<ProposalWithSender>): void {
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
      for (const { proposal } of proposals) {
        if (!isDefaultProposal(proposal) || proposal.proposalType !== defaultProposalTypes.add)
          continue
        const parsed = identity(proposal.add.keyPackage.leafNode)
        if (
          normalizeDID(parsed.id) === subject &&
          (parsed.controller == null ||
            normalizeDID(parsed.controller.id) !== normalizeDID(value.controller as string))
        )
          throw new LeafBindingError('controller-mismatch')
      }
    }
  }
  const check = async (incoming: IncomingMessage): Promise<void> => {
    const proposals = incoming.kind === 'commit' ? incoming.proposals : [incoming.proposal]
    if (incoming.kind === 'commit') incomingCommit = incoming
    checkRegistryAdds(proposals)
    const external = proposals.some(
      ({ proposal }) => proposal.proposalType === defaultProposalTypes.external_init,
    )
    const removes = proposals.filter(
      ({ proposal }) =>
        isDefaultProposal(proposal) && proposal.proposalType === defaultProposalTypes.remove,
    )
    if (external) {
      if (
        incoming.kind !== 'commit' ||
        externalLeaf == null ||
        proposals.length !== 2 ||
        removes.length !== 1
      )
        throw new Error('Invalid external replacement')
      const remove = removes[0]?.proposal
      if (
        remove == null ||
        !isDefaultProposal(remove) ||
        remove.proposalType !== defaultProposalTypes.remove
      )
        throw new Error('Missing replacement target')
      const old = leafAt(before, remove.remove.removed)
      if (old == null) throw new LeafBindingError('identity-change')
      await checkEntry(group, externalLeaf, old, judging(remove.remove.removed, externalLeaf))
      const tree = before.slice()
      tree[remove.remove.removed * 2] = { nodeType: nodeTypes.leaf, leaf: externalLeaf }
      await checkTime(tree)
      checkSize(tree)
      return
    }
    if (controller != null && proofs.length > 0) {
      const actual = removes.map(({ proposal }) =>
        isDefaultProposal(proposal) && proposal.proposalType === defaultProposalTypes.remove
          ? proposal.remove.removed
          : -1,
      )
      if (
        actual.length !== expectedRemoves.size ||
        new Set(actual).size !== expectedRemoves.size ||
        actual.some((index) => !expectedRemoves.has(index))
      )
        throw new RevokeProofError('removes-mismatch')
      if (
        incoming.kind !== 'commit' ||
        incoming.senderLeafIndex == null ||
        expectedRemoves.has(incoming.senderLeafIndex)
      )
        throw new RevokeProofError('effects-mismatch')
    }
    const tree = before.slice()
    for (const { proposal, senderLeafIndex: proposalSender } of proposals) {
      if (!isDefaultProposal(proposal)) {
        if (controller != null) throw new Error('Unsupported lifecycle proposal')
        continue
      }
      const sender =
        proposalSender ?? (incoming.kind === 'commit' ? incoming.senderLeafIndex : undefined)
      if (
        controller != null &&
        proofs.length > 0 &&
        proposal.proposalType !== defaultProposalTypes.remove &&
        proposal.proposalType !== defaultProposalTypes.group_context_extensions
      )
        throw new RevokeProofError('effects-mismatch')
      switch (proposal.proposalType) {
        case defaultProposalTypes.add: {
          await checkEntry(
            group,
            proposal.add.keyPackage.leafNode,
            undefined,
            judging(undefined, proposal.add.keyPackage.leafNode),
          )
          const parsed = identity(proposal.add.keyPackage.leafNode)
          const record = candidateRegistry.devices.get(normalizeDID(parsed.id))
          if (
            record != null &&
            (parsed.controller == null || normalizeDID(parsed.controller.id) !== record.controller)
          )
            throw new LeafBindingError('controller-mismatch')
          tree.push({ nodeType: nodeTypes.leaf, leaf: proposal.add.keyPackage.leafNode })
          break
        }
        case defaultProposalTypes.update: {
          const old = sender == null ? undefined : leafAt(before, sender)
          if (old == null || sender == null) throw new LeafBindingError('identity-change')
          await checkEntry(
            group,
            proposal.update.leafNode,
            old,
            judging(sender, proposal.update.leafNode),
          )
          tree[sender * 2] = { nodeType: nodeTypes.leaf, leaf: proposal.update.leafNode }
          break
        }
        case defaultProposalTypes.remove: {
          const target = proposal.remove.removed
          const old = leafAt(before, target)
          // A self-removal proposal is honoured only when another member commits it.
          const selfRemoval =
            proposalSender === target &&
            (incoming.kind === 'proposal' || incoming.senderLeafIndex !== target)
          const authorised = proofs.length > 0 || lapsed.has(target) || selfRemoval
          // Admitting a fresh key package may replace its DID's one stale leaf in the same commit.
          const replacement =
            controller == null ||
            authorised ||
            old == null ||
            incoming.kind !== 'commit' ||
            incoming.senderLeafIndex == null
              ? undefined
              : stalePairedAdd({
                  before,
                  target,
                  proposals,
                  committer: incoming.senderLeafIndex,
                  denied: [denySetOf(group.registry), denySetOf(candidateRegistry)],
                })
          if (replacement != null && old != null) {
            await checkEntry(group, replacement, old, judging(target, replacement))
            assertNewerBinding(replacement, old)
          }
          if (controller != null && (old == null || !(authorised || replacement != null)))
            throw new Error('Unauthorised Remove')
          tree[target * 2] = undefined
          break
        }
        case defaultProposalTypes.group_context_extensions:
          if (
            evaluateGroupContextExtensions(proposal.groupContextExtensions.extensions, context) ===
            'reject'
          )
            throw new Error('Invalid extensions')
          break
        default:
          if (controller != null) throw new Error('Unsupported lifecycle proposal')
      }
    }
    if (
      incoming.kind === 'commit' &&
      context.commitEnactsEntries &&
      !proposals.some(
        ({ proposal }) => proposal.proposalType === defaultProposalTypes.group_context_extensions,
      )
    )
      throw new Error('Missing head move')
    if (controller != null && incoming.kind === 'commit' && incoming.senderLeafIndex != null) {
      const sender = leafAt(before, incoming.senderLeafIndex)
      // A lapsed sender may only commit clock entries and the head move they need.
      const changesMoreThanHead = proposals.some(
        ({ proposal }) => proposal.proposalType !== defaultProposalTypes.group_context_extensions,
      )
      const enactsNonClock = entries.some(
        (verified) => verified.entry.type !== DEVICE_ENTRY_TYPE || opOf(verified) !== 'clock',
      )
      if (
        sender != null &&
        lapsed.has(incoming.senderLeafIndex) &&
        (changesMoreThanHead || enactsNonClock)
      )
        throw new LeafLapsedError('lapsed')
    }
    if (incoming.kind === 'commit') await checkTime(tree)
    checkSize(tree)
    await checkSurvivors(group, tree, candidateRegistry, { kind: 'commit', before }, params)
  }
  const postApply = async (state: ClientState): Promise<void> => {
    if (incomingCommit == null || state.groupActiveState.kind === 'removedFromGroup') return
    const external = incomingCommit.senderLeafIndex == null
    const senderIndex = incomingCommit.senderLeafIndex
    const hasRemoves = incomingCommit.proposals.some(
      ({ proposal }) => proposal.proposalType === defaultProposalTypes.remove,
    )
    if (!external && senderIndex != null) {
      const next = leafAt(state.ratchetTree, senderIndex)
      const old = leafAt(before, senderIndex)
      if (
        next != null &&
        old != null &&
        (!credentialEqual(next, old) ||
          !bytesEqual(next.signaturePublicKey, old.signaturePublicKey))
      ) {
        if (controller != null && (hasRemoves || proofs.length > 0))
          throw new LeafBindingError('identity-change')
        await validateEntry(group, next, old, judging(senderIndex, next))
      }
    }
    if (controller != null && senderIndex != null) {
      const old = leafAt(before, senderIndex)
      const next = leafAt(state.ratchetTree, senderIndex)
      const binding = next == null ? undefined : identity(next).controller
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
          expiry < (await treeTime(group, controller, candidateRegistry, params)))
      )
        throw new LeafLapsedError('lapsed')
    }
    await checkTime(state.ratchetTree)
    checkSize(state.ratchetTree)
    await checkSurvivors(
      group,
      state.ratchetTree,
      candidateRegistry,
      { kind: 'commit', before },
      params,
    )
  }
  return { check, postApply }
}

export type AssertSenderNotLapsedParams = YieldOptions & {
  group: GroupHandle
  tree: ClientState['ratchetTree']
  leafIndex: number | null | undefined
  extensions: Array<GroupContextExtension>
}

/** Historical messages use the tree and registry authenticated in their own epoch. */
export async function assertSenderNotLapsed(params: AssertSenderNotLapsedParams): Promise<void> {
  const { group, tree, leafIndex, extensions } = params
  const controller = group.anchor.controller
  if (controller == null || leafIndex == null) return
  const leaf = leafAt(tree, leafIndex)
  if (leaf == null) return
  const data = extensions.find(
    (extension) => extension.extensionType === LEDGER_HEAD_EXTENSION_TYPE,
  )?.extensionData
  const expected = data instanceof Uint8Array ? decodeLedgerHead(data) : null
  if (expected == null) throw new Error('Missing epoch ledger head')
  const registry = await registryAt({ group, head: expected.head, yield: params.yield })
  const options = { crypto: group.crypto, yield: params.yield }
  const binding = identity(leaf).controller
  const expiry =
    binding == null ? undefined : await leafExpiry({ binding, registry, controller, ...options })
  if (
    expiry != null &&
    expiry < (await attestedTreeTime({ tree, registry, controllerID: controller, ...options }))
  )
    throw new LeafLapsedError('lapsed')
}

export type AssertRecoveryBindingParams = YieldOptions & {
  group: PublicLifecycleGroup & Pick<GroupHandle, 'ledger'>
  identity: OwnIdentity
  controller?: ControllerBinding
}

/** @internal Check a replacement against the complete external admission predicates. */
export async function assertRecoveryBinding(params: AssertRecoveryBindingParams): Promise<void> {
  const { group, identity: ownIdentity, controller } = params
  assertBindingAuthorTime(controller)
  if (group.anchor.controller != null && controller == null)
    throw new LeafBindingError('floating-refused')
  const position = group.state.ratchetTree.findIndex(
    (node) =>
      node?.nodeType === nodeTypes.leaf &&
      normalizeDID(identity(node.leaf).id) === normalizeDID(ownIdentity.id),
  )
  const index = position / 2
  const old = position < 0 ? undefined : leafAt(group.state.ratchetTree, index)
  if (old == null) throw new LeafBindingError('identity-change')
  const leaf = {
    ...old,
    signaturePublicKey: ownIdentity.publicKey,
    credential: makeMLSCredential({ identity: ownIdentity, controller }),
  }
  await validateEntry(group, leaf, old, {
    registry: group.registry,
    stage: 'full',
    mode: 'admit',
    yield: params.yield,
  })
  const tree = group.state.ratchetTree.slice()
  tree[index * 2] = { nodeType: nodeTypes.leaf, leaf }
  const controllerID = group.anchor.controller
  if (controllerID == null) return
  if (
    (await attestedTreeTime({
      tree,
      registry: group.registry,
      controllerID,
      crypto: group.crypto,
      yield: params.yield,
    })) < (await treeTime(group, controllerID, group.registry, params))
  )
    throw new RevokeProofError('effects-mismatch')
  const ledger = group.ledger.map(({ verified }) => verified)
  const size = historySize({ tree, entries: ledger })
  if (
    size > HISTORY_HORIZON &&
    size > historySize({ tree: group.state.ratchetTree, entries: ledger })
  )
    throw new LeafBindingError('history-horizon')
}
