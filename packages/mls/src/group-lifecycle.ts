import {
  type ControllerLog,
  didFromInception,
  digestOf,
  encodeKey,
  type InceptionEvent,
  pruneLog,
} from '@kokuin/controller'
import type { CryptoOptions } from '@kokuin/token'
import {
  createSigningIdentityForDID,
  type DIDString,
  decodePeer4,
  normalizeDID,
  type SigningIdentity,
} from '@kokuin/token'
import {
  type ClientState,
  type DefaultProposal,
  defaultProposalTypes,
  encode,
  isDefaultProposal,
  mlsMessageEncoder,
  nodeTypes,
} from 'ts-mls'

import { cloneData } from './clone.js'
import { effectDelta, ingestControllerLog } from './controller-ingest.js'
import { closureOf, foldControllerLog, isDetachedFoldReason } from './controller-log.js'
import { type ControllerBinding, parseMLSCredentialIdentity } from './credential.js'
import { foldEnvelope } from './envelope-fold.js'
import { LeafBindingError, RevokeProofError, type RevokeProofReason } from './errors.js'
import { commitWithEntries } from './group-commit.js'
import { assertBindingAuthorTime } from './group-credential.js'
import type { DeviceWriteResult } from './group-device.js'
import { deriveGroup, type GroupHandle, mutexFor } from './group-handle.js'
import { HISTORY_HORIZON, historySize } from './history.js'
import {
  ledgerEntryDigest,
  signLedgerEntry,
  type VerifiedLedgerEntry,
  verifyLedgerEntry,
} from './ledger.js'
import { attestedTreeTime, isLapsed, leafAt, treeTime, validateEntry } from './lifecycle.js'
import {
  authenticateLifecycleProof,
  lifecycleProofEffects,
  lifecycleProofLog,
  mergeLifecycleProofLogs,
  verifyLifecycleProof,
} from './lifecycle-proof.js'
import {
  claimsFor,
  type EffectClaim,
  effectiveAttestingMembers,
  effectiveAuthorityOf,
} from './member-root.js'
import {
  DEVICE_ENTRY_TYPE,
  type DeviceRegistry,
  type DeviceValue,
  isResetOnly,
  recordedLogOf,
} from './registry.js'
import type { YieldOptions } from './types.js'

export type CommitResult = DeviceWriteResult

export type ControllerLogDeltaParams = YieldOptions & {
  group: GroupHandle
  log: ControllerLog
}

export async function controllerLogDelta({
  group,
  log,
  ...policy
}: ControllerLogDeltaParams): Promise<ControllerLog | null> {
  const controller = group.anchor.controller
  if (controller == null) throw new RevokeProofError('wrong-controller')
  const options = { crypto: group.crypto, yield: policy.yield }
  const recorded = recordedLogOf({ registry: group.registry, controller })
  if (recorded == null) throw new RevokeProofError('detached')
  const first = log.chain[0]?.event
  if (first == null) throw new RevokeProofError('no-rev')
  if (
    (first.t === 'icp' &&
      normalizeDID(didFromInception(first as InceptionEvent)) !== normalizeDID(controller)) ||
    log.chain.some(
      ({ event }) =>
        event.t !== 'icp' &&
        (event.i == null || normalizeDID(event.i) !== normalizeDID(controller)),
    )
  )
    throw new RevokeProofError('wrong-controller')
  const folded = await foldControllerLog(controller, log, options)
  if (!folded.ok)
    throw new RevokeProofError(
      isDetachedFoldReason(folded.reason) ? 'detached' : 'not-authority-signed',
    )
  const pruned = await pruneLog({ ...options, did: controller, input: log })
  const incoming = await ingestControllerLog({
    controller,
    recorded: undefined,
    proof: pruned,
    ...options,
  })
  const previous = await ingestControllerLog({
    controller,
    recorded: undefined,
    proof: recorded,
    ...options,
  })
  const reset = incoming.after.head.gen > previous.after.head.gen
  const merged = incoming.log
  const common = reset ? 1 : Math.min(recorded.chain.length, merged.chain.length)
  for (let index = 0; index < common; index++) {
    const prior = recorded.chain[index]
    const next = merged.chain[index]
    if (prior == null || next == null || digestOf(prior.event) !== digestOf(next.event))
      throw new RevokeProofError('detached')
  }
  const seen = new Set(recorded.events.map(({ event }) => digestOf(event)))
  const delta = {
    chain: reset ? merged.chain : merged.chain.slice(recorded.chain.length),
    events: merged.events.filter(({ event }) => !seen.has(digestOf(event))),
  }
  if (delta.chain.length === 0 && delta.events.length === 0) return null
  await ingestControllerLog({ controller, recorded, proof: delta, ...options })
  return delta
}

export type PublishControllerLogParams = YieldOptions & {
  group: GroupHandle
  log: ControllerLog
}

export async function publishControllerLog({
  group,
  log,
  ...options
}: PublishControllerLogParams): Promise<DeviceWriteResult | null> {
  return mutexFor(group).run(async () => {
    const delta = await controllerLogDelta({ yield: options.yield, group, log })
    if (delta == null) return null
    const controller = group.anchor.controller
    if (controller == null) throw new RevokeProofError('wrong-controller')
    const ingested = await ingestControllerLog({
      controller,
      recorded: recordedLogOf({ registry: group.registry, controller }),
      proof: delta,
      previous: group.registry.controllers.get(normalizeDID(controller)),
      crypto: group.crypto,
      yield: options.yield,
    })
    const effects = effectDelta({ before: ingested.before?.head, after: ingested.after.head })
    if (effects.generation || effects.denied.length > 0 || effects.removed.length > 0)
      throw new RevokeProofError('effects-mismatch')
    const token = await signLedgerEntry({
      yield: options.yield,
      identity: ownIdentity(group),
      entry: {
        type: DEVICE_ENTRY_TYPE,
        groupID: group.groupID,
        subject: controller,
        value: { op: 'log', proof: delta },
      },
    })
    return buildResult({ group, proposals: [], tokens: [token], ...options })
  })
}

/**
 * Author a by-reference Remove for this handle's own leaf at its current epoch.
 * Once a member processes a pending self-removal, application encrypt throws until
 * a commit lands. Callers should commit pending self-removals promptly.
 */
export async function proposeSelfRemoval(
  group: GroupHandle,
  options?: YieldOptions,
): Promise<{ frame: Uint8Array; epoch: bigint }> {
  return group.proposeSelfRemoval(options)
}

/**
 * Commit other members' pending self-removals without absorbing other pending proposals.
 * Returns null when only the committer's own self-removal (or none) is pending.
 * Once a member processes a pending self-removal, application encrypt throws until
 * a commit lands. Callers should commit pending self-removals promptly.
 */
export async function commitSelfRemovals(
  group: GroupHandle,
  options?: YieldOptions,
): Promise<CommitResult | null> {
  return mutexFor(group).run(async () => {
    const pendingProposals = Object.fromEntries(
      Object.entries(group.state.unappliedProposals).filter(
        ([, { proposal, senderLeafIndex }]) =>
          isDefaultProposal(proposal) &&
          proposal.proposalType === defaultProposalTypes.remove &&
          proposal.remove.removed === senderLeafIndex &&
          senderLeafIndex !== group.state.privatePath.leafIndex,
      ),
    )
    if (Object.keys(pendingProposals).length === 0) return null
    const tokens: Array<string> = []
    const result = await commitWithEntries({
      yield: options?.yield,
      group,
      extraProposals: [],
      pendingProposals,
      enacted: tokens,
      requireAdmin: false,
    })
    const newGroup = await deriveGroup(group, result.newState, options)
    await newGroup.applyLedgerEntries(result.enacted, options)
    return {
      commitMessage: encode(mlsMessageEncoder, result.commit),
      newGroup,
      epoch: newGroup.epoch,
    }
  })
}

export type RevokeBuildResult =
  | { status: 'built'; effects: Array<EffectClaim>; result: DeviceWriteResult }
  | { status: 'already-revoked' }
  | { status: 'self-affected'; subject: string }
  | { status: 'not-provable'; reason: RevokeProofReason }

function ownIdentity(group: GroupHandle): SigningIdentity {
  const leaf = leafAt(group.state.ratchetTree, group.state.privatePath.leafIndex)
  if (leaf == null || !('identity' in leaf.credential))
    throw new LeafBindingError('identity-change')
  const parsed = parseMLSCredentialIdentity(leaf.credential.identity)
  const identity = createSigningIdentityForDID({
    id: (parsed.longForm ?? parsed.id) as DIDString,
    privateKey: group.state.signaturePrivateKey,
    crypto: group.crypto,
  })
  if (parsed.longForm == null) return identity
  const { doc } = decodePeer4({ longForm: parsed.longForm })
  const key = encodeKey({ publicKey: identity.publicKey, alg: 'EdDSA' })
  const method = doc.verificationMethod.find(
    (candidate) =>
      candidate.publicKeyMultibase === key && doc.authentication?.includes(candidate.id),
  )
  if (method == null) throw new LeafBindingError('identity-change')
  return {
    ...identity,
    signToken: ({ payload, ...options }) =>
      identity.signToken({ payload, ...options, header: { ...options.header, kid: method.id } }),
  }
}

export type PreservationClockParams = YieldOptions & {
  group: GroupHandle
  candidateTree: ClientState['ratchetTree']
  candidateRegistry: DeviceRegistry
}

export async function preservationClock({
  group,
  candidateTree,
  candidateRegistry,
  ...options
}: PreservationClockParams): Promise<Array<string>> {
  const controller = group.anchor.controller
  if (controller == null) return []
  const before = await treeTime(group, controller, group.registry, { yield: options.yield })
  if (
    (await attestedTreeTime({
      tree: candidateTree,
      registry: candidateRegistry,
      controllerID: controller,
      crypto: group.crypto,
      yield: options.yield,
    })) >= before
  )
    return []
  return [
    await signLedgerEntry({
      yield: options.yield,
      identity: ownIdentity(group),
      entry: {
        type: DEVICE_ENTRY_TYPE,
        groupID: group.groupID,
        subject: controller,
        value: { op: 'clock', time: before },
      },
    }),
  ]
}

export type AttestTreeTimeParams = YieldOptions & {
  group: GroupHandle
  time?: number
}

export async function attestTreeTime({
  group,
  time = Date.now() / 1000,
  ...options
}: AttestTreeTimeParams): Promise<DeviceWriteResult | null> {
  return mutexFor(group).run(async () => {
    const controller = group.anchor.controller
    if (controller == null) return null
    const projection = group.registry.controllers.get(normalizeDID(controller))
    if (projection?.recordedLog == null) return null
    const folded = await foldControllerLog(controller, projection.recordedLog, {
      crypto: group.crypto,
      yield: options.yield,
    })
    if (!folded.ok || folded.head.saturated) return null
    const members = effectiveAttestingMembers(folded.head, projection, time).filter(
      ([, member]) => normalizeDID(member.did) === normalizeDID(group.credential.id),
    )
    if (members.length === 0) return null
    if (members.every(([, member]) => time <= (projection.attestations.get(member.key) ?? 0)))
      return null
    const token = await signLedgerEntry({
      yield: options.yield,
      identity: ownIdentity(group),
      entry: {
        type: DEVICE_ENTRY_TYPE,
        groupID: group.groupID,
        subject: controller,
        value: { op: 'clock', time, attest: true },
      },
    })
    return buildResult({ group, proposals: [], tokens: [token], ...options })
  })
}

type BuildResultParams = YieldOptions & {
  group: GroupHandle
  proposals: Array<DefaultProposal>
  tokens: Array<string>
  /** Replacement state for a renewal, whose own leaf differs from the live tree. */
  commitState?: ClientState
}

async function buildResult(params: BuildResultParams): Promise<DeviceWriteResult> {
  const { group, proposals, tokens, commitState } = params
  const result = await commitWithEntries({
    yield: params.yield,
    group,
    extraProposals: proposals,
    pendingProposals: {},
    enacted: tokens,
    requireAdmin: false,
    commitState,
  })
  // MLS captured the replacement tree as historical data when building a renewal.
  const historical = result.newState.historicalReceiverData.get(group.epoch)
  if (historical != null && commitState != null) historical.ratchetTree = group.state.ratchetTree
  const newGroup = await deriveGroup(group, result.newState, params)
  await newGroup.applyLedgerEntries(result.enacted, params)
  return {
    commitMessage: encode(mlsMessageEncoder, result.commit),
    newGroup,
    epoch: newGroup.epoch,
  }
}

export type RenewLeafParams = YieldOptions & {
  group: GroupHandle
  binding: ControllerBinding
  controllerLog?: ControllerLog
}

export async function renewLeaf({
  group,
  binding,
  ...options
}: RenewLeafParams): Promise<DeviceWriteResult> {
  return mutexFor(group).run(async () => {
    assertBindingAuthorTime(binding)
    const index = group.state.privatePath.leafIndex * 2
    const tree = group.state.ratchetTree.slice()
    const original = tree[index]
    if (original?.nodeType !== nodeTypes.leaf || !('identity' in original.leaf.credential))
      throw new LeafBindingError('identity-change')
    const own = cloneData(original)
    if (!('identity' in own.leaf.credential)) throw new LeafBindingError('identity-change')
    const parsed = parseMLSCredentialIdentity(own.leaf.credential.identity)
    own.leaf.credential.identity = new TextEncoder().encode(
      JSON.stringify({ v: 1, ...parsed, controller: binding }),
    )
    tree[index] = own
    const tokens: Array<string> = []
    let candidate = group.registry
    if (options?.controllerLog != null) {
      const delta = await controllerLogDelta({
        yield: options.yield,
        group,
        log: options.controllerLog,
      })
      if (delta != null) {
        const token = await signLedgerEntry({
          yield: options.yield,
          identity: ownIdentity(group),
          entry: {
            type: DEVICE_ENTRY_TYPE,
            groupID: group.groupID,
            subject: binding.id,
            value: { op: 'log', proof: delta },
          },
        })
        const verified = await verifyLedgerEntry({
          token,
          crypto: group.crypto,
          yield: options.yield,
        })
        if (verified == null) throw new Error('Invalid authored log entry')
        const folded = await foldEnvelope({
          crypto: group.crypto,
          yield: options.yield,
          baseRoster: group.roster,
          baseRegistry: group.registry,
          entries: [{ verified, entryID: ledgerEntryDigest(token) }],
          groupID: group.groupID,
          context:
            group.anchor.controller == null
              ? undefined
              : {
                  controllerID: group.anchor.controller,
                  memberController: (did) => group.bindingOfDID(did)?.controller,
                },
        })
        if (!folded.ok) throw folded.error ?? new Error(folded.reason)
        candidate = folded.registry
        tokens.push(token)
      }
    }
    await validateEntry(group, own.leaf, original.leaf, {
      yield: options.yield,
      registry: candidate,
      stage: 'full',
      mode: 'admit',
    })
    if (group.anchor.controller != null) {
      const entries = group.ledger.map(({ verified }) => verified)
      const before = historySize({ tree: group.state.ratchetTree, entries })
      const after = historySize({ tree, entries })
      if (after > HISTORY_HORIZON && after > before) throw new LeafBindingError('history-horizon')
    }
    return buildResult({
      group,
      proposals: [],
      tokens,
      commitState: { ...group.state, ratchetTree: tree },
      yield: options.yield,
    })
  })
}

export type RemoveLapsedLeavesResult = {
  removed: Array<string>
  /** Absent when no leaf had lapsed. */
  result?: DeviceWriteResult
}

export async function removeLapsedLeaves(
  group: GroupHandle,
  options?: YieldOptions,
): Promise<RemoveLapsedLeavesResult> {
  return mutexFor(group).run(async () => {
    const removed: Array<string> = []
    const proposals: Array<DefaultProposal> = []
    for (const member of group.listMembers()) {
      const leaf = leafAt(group.state.ratchetTree, member.leafIndex)
      if (leaf == null || !(await isLapsed(group, leaf, group.registry, options))) continue
      removed.push(member.id)
      proposals.push({
        proposalType: defaultProposalTypes.remove,
        remove: { removed: member.leafIndex },
      })
    }
    if (removed.length === 0) return { removed }
    const tokens: Array<string> = []
    return { removed, result: await buildResult({ group, proposals, tokens, ...options }) }
  })
}

function alreadyApplied(group: GroupHandle, claims: ReadonlyArray<EffectClaim>): boolean {
  return (
    claims.length > 0 &&
    claims.every((claim) => {
      if (claim.kind === 'remove')
        return (
          group.registry.controllers
            .get(normalizeDID(group.anchor.controller as string))
            ?.removedMembers.has(claim.member.add) === true
        )
      const did = normalizeDID(claim.did)
      const record = group.registry.devices.get(did)
      return (
        record?.status === 'revoked' &&
        !isResetOnly(record) &&
        group.findMemberLeafIndex(did) == null
      )
    })
  )
}

export type RemovalEvidence = { controller: string; epoch: string; closure: ControllerLog }

export type RemovalEvidenceParams = {
  controller: string
  log: ControllerLog
  rmv: string
} & CryptoOptions

export async function removalEvidence({
  controller,
  log,
  rmv,
  ...options
}: RemovalEvidenceParams): Promise<RemovalEvidence | undefined> {
  const signed = log.events.find(({ event }) => digestOf(event) === rmv)
  if (signed?.event.t !== 'rmv') return undefined
  const closure = await closureOf(controller, log, [rmv], options)
  if (closure == null) return undefined
  return { controller: normalizeDID(controller), epoch: signed.event.e, closure }
}

export type SurvivorTargetsParams = YieldOptions & {
  group: GroupHandle
  add: string
}

export async function survivorTargets({
  group,
  add,
  ...options
}: SurvivorTargetsParams): Promise<Array<{ did: string; leafKey: Uint8Array }>> {
  const controller = group.anchor.controller
  if (controller == null) return []
  const descendants: Array<{ did: string; leafKey: Uint8Array }> = []
  for (const { id } of group.listMembers()) {
    const binding = group.bindingOfDID(id)
    if (binding?.controller !== normalizeDID(controller) || binding.prefix == null) continue
    const authority = await effectiveAuthorityOf({
      leaf: {
        did: id,
        binding: { ...binding, id: binding.controller, prefix: binding.prefix },
        leafKey: binding.leafKey,
      },
      registry: group.registry,
      controller,
      crypto: group.crypto,
      yield: options.yield,
    })
    if ('root' in authority && authority.root.kind === 'member' && authority.root.add === add)
      descendants.push({ did: id, leafKey: binding.leafKey.slice() })
  }
  return descendants
}

export type RevokeProofInput =
  | {
      log: ControllerLog
      deny?: Array<string>
      remove?: Array<{ did: string; add: string }>
      survivors?: Array<string>
      evidence?: Array<RemovalEvidence>
    }
  | { reset: true; log: ControllerLog }

export type RevokeWithProofParams = YieldOptions & { group: GroupHandle } & RevokeProofInput

export async function revokeWithProof({
  group,
  ...params
}: RevokeWithProofParams): Promise<RevokeBuildResult> {
  return mutexFor(group).run(async () => {
    try {
      const controller = group.anchor.controller
      if (controller == null) throw new RevokeProofError('wrong-controller')
      const options = { crypto: group.crypto, yield: params.yield }
      const reset = 'reset' in params
      const requested = reset ? [] : (params.deny ?? []).map(normalizeDID)
      const removals = reset
        ? []
        : (params.remove ?? []).map(({ did, add }) => ({ did: normalizeDID(did), add }))
      if (!reset && requested.length === 0 && removals.length === 0)
        throw new RevokeProofError('no-rev')
      if (params.log.chain.length === 0) throw new RevokeProofError('no-rev')
      const projection = group.registry.controllers.get(normalizeDID(controller))
      if (params.log.chain.every(({ event }) => event.g < (projection?.genFloor ?? 0)))
        throw new RevokeProofError('generation-floor')
      let proof = await controllerLogDelta({ yield: params.yield, group, log: params.log })
      if (!reset && params.evidence != null && proof != null) {
        const evidence = params.evidence.filter(
          (held) =>
            normalizeDID(held.controller) === normalizeDID(controller) &&
            held.closure.events.some(
              ({ event }) =>
                event.t === 'rmv' &&
                event.e === held.epoch &&
                removals.some(({ add }) => event.add === add),
            ),
        )
        const supplied = await mergeLifecycleProofLogs(
          controller,
          { chain: params.log.chain, events: proof.events },
          { chain: params.log.chain, events: evidence.flatMap(({ closure }) => closure.events) },
          options,
        )
        proof = { ...proof, events: supplied.events }
      }
      const ingested =
        proof == null
          ? null
          : await ingestControllerLog({
              controller,
              recorded: projection?.recordedLog,
              proof,
              previous: projection,
              ...options,
            })
      if (!reset && ingested != null && ingested.after.head.gen !== ingested.before?.head.gen)
        throw new RevokeProofError('needs-reset')
      if (!reset) {
        const requestedClaims: Array<EffectClaim> = [
          ...(requested.length === 0 || projection?.recordedLog == null
            ? []
            : (
                await claimsFor({
                  controller,
                  recorded: undefined,
                  merged: projection.recordedLog,
                  genFloor: projection.genFloor,
                  ...options,
                })
              ).filter(
                (claim) => claim.kind === 'deny' && requested.includes(normalizeDID(claim.did)),
              )),
          ...removals.flatMap((member): Array<EffectClaim> => {
            const removed = projection?.removedMembers.get(member.add)
            return removed?.did === member.did
              ? [{ kind: 'remove', member, ref: removed.proofRef }]
              : []
          }),
        ]
        if (
          requestedClaims.length ===
            new Set(requested).size + new Set(removals.map(({ add }) => add)).size &&
          alreadyApplied(group, requestedClaims)
        )
          return { status: 'already-revoked' }
      }
      if (proof == null || ingested == null) throw new RevokeProofError('no-rev')
      const effects = await claimsFor({
        controller,
        recorded: projection?.recordedLog,
        merged: await lifecycleProofLog(controller, ingested, proof, options),
        genFloor: projection?.genFloor ?? 0,
        ...options,
      })
      if (
        !reset &&
        (requested.some(
          (did) =>
            !effects.some((claim) => claim.kind === 'deny' && normalizeDID(claim.did) === did),
        ) ||
          removals.some(
            (member) =>
              !effects.some(
                (claim) =>
                  claim.kind === 'remove' &&
                  claim.member.add === member.add &&
                  normalizeDID(claim.member.did) === member.did,
              ),
          ))
      )
        throw new RevokeProofError('no-rev')
      const value: DeviceValue = {
        op: reset ? 'reset' : 'revoke',
        proof,
        effects,
        revoked: [],
        removed: [],
        ...(!reset && params.survivors != null ? { survivors: [...params.survivors] } : {}),
      }
      const verified: VerifiedLedgerEntry<DeviceValue> = {
        issuer: group.credential.id,
        entry: { type: DEVICE_ENTRY_TYPE, groupID: group.groupID, subject: controller, value },
      }
      await authenticateLifecycleProof(controller, verified, group.registry, options)
      const derived = await lifecycleProofEffects(group, verified, group.registry, params)
      value.revoked = derived.revoked
      value.removed = derived.removed
      if (derived.removeLeafIndices.includes(group.state.privatePath.leafIndex))
        return { status: 'self-affected', subject: group.credential.id }
      await verifyLifecycleProof(group, verified, group.registry, params)
      const proposals: Array<DefaultProposal> = derived.removeLeafIndices.map((removed) => ({
        proposalType: defaultProposalTypes.remove,
        remove: { removed },
      }))
      const tokens = [
        await signLedgerEntry({
          yield: params.yield,
          identity: ownIdentity(group),
          entry: verified.entry,
        }),
      ]
      return {
        status: 'built',
        effects,
        result: await buildResult({ group, proposals, tokens, yield: params.yield }),
      }
    } catch (error) {
      if (error instanceof RevokeProofError) return { status: 'not-provable', reason: error.reason }
      if (error instanceof LeafBindingError && error.reason === 'history-horizon')
        return { status: 'not-provable', reason: 'too-large' }
      throw error
    }
  })
}
