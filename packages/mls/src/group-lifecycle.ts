import { capabilityDigest } from '@kokuin/capability'
import {
  type ControllerLog,
  didFromInception,
  digestOf,
  type InceptionEvent,
  isDetachedFoldReason,
  pruneLog,
} from '@kokuin/controller'
import { type CryptoOptions, normalizeDID } from '@kokuin/token'
import type { SignedHubStatement } from '@kumiai/hub-chain'
import { toB64U } from '@sozai/codec'
import { CodedError } from '@sozai/error'
import type { Now } from '@sozai/runtime'

import { type TokenLookup, tokenSetOf } from './capability-tokens.js'
import { effectDelta, ingestControllerLog } from './controller-ingest.js'
import { closureOf, foldControllerLog } from './controller-log.js'
import type { ControllerBinding } from './credential.js'
import {
  type ControllerHeadResolutionOptions,
  createControllerHeadCache,
} from './embedded-resolver.js'
import {
  type EngineProposal,
  pendingSelfRemovals,
  removeProposal,
  restoreRenewalHistory,
} from './engine/commit.js'
import { renewalTree } from './engine/lifecycle.js'
import type { EngineState } from './engine/state.js'
import { hasPendingProposals, stateLeaf } from './engine/state-access.js'
import { type TreeView, treeView } from './engine/tree.js'
import { foldEnvelope } from './envelope-fold.js'
import { MLSErrors } from './error-registry.js'
import { LeafBindingError, RevokeProofError, type RevokeProofReason } from './errors.js'
import { commitWithEntries } from './group-commit.js'
import { assertBindingAuthorTime } from './group-credential.js'
import type { DeviceWriteResult } from './group-device.js'
import { deriveGroup, engineStateFor, type GroupHandle, mutexFor } from './group-handle.js'
import { HISTORY_HORIZON, historySize } from './history.js'
import { type AuthorityIdentity, assertGroupAuthority } from './identity.js'
import { assertLeaveHistory, leavingOf } from './leaving.js'
import {
  ledgerEntryDigest,
  signLedgerEntry,
  type VerifiedLedgerEntry,
  verifyLedgerEntry,
} from './ledger.js'
import { attestedTreeTime, isLapsed, treeTime, validateEntry } from './lifecycle.js'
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

export type ControllerLogDeltaParams = ControllerHeadResolutionOptions &
  YieldOptions & {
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
  const options = {
    controllerHeadCache: policy.controllerHeadCache ?? createControllerHeadCache(),
    resolveControllerChain: group.resolveControllerChain,
    crypto: group.crypto,
    yield: policy.yield,
  }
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
  const folded = await foldControllerLog({ did: controller, log, options })
  if (!folded.ok)
    throw new RevokeProofError(
      isDetachedFoldReason(folded.reason) ? 'detached' : 'not-authority-signed',
    )
  const pruned = await pruneLog({
    ...options,
    foldScope: options.controllerHeadCache,
    did: controller,
    input: log,
  })
  const [incomingResult, previousResult] = await Promise.allSettled([
    ingestControllerLog({ controller, recorded: undefined, proof: pruned, ...options }),
    ingestControllerLog({ controller, recorded: undefined, proof: recorded, ...options }),
  ])
  if (incomingResult.status === 'rejected') throw incomingResult.reason
  if (previousResult.status === 'rejected') throw previousResult.reason
  const incoming = incomingResult.value
  const previous = previousResult.value
  const reset = incoming.after.head.gen > previous.after.head.gen
  const priorSegment = previous.log.chain
  const nextSegment = incoming.log.chain
  const common = reset ? 1 : Math.min(priorSegment.length, nextSegment.length)
  for (let index = 0; index < common; index++) {
    const prior = priorSegment[index]
    const next = nextSegment[index]
    if (prior == null || next == null || digestOf(prior.event) !== digestOf(next.event))
      throw new RevokeProofError('detached')
  }
  const seen = new Set(recorded.events.map(({ event }) => digestOf(event)))
  const delta = {
    chain: reset ? nextSegment : nextSegment.slice(priorSegment.length),
    events: incoming.log.events.filter(({ event }) => !seen.has(digestOf(event))),
  }
  if (delta.chain.length === 0 && delta.events.length === 0) return null
  await ingestControllerLog({ controller, recorded, proof: delta, ...options })
  return delta
}

export type PublishControllerLogParams = YieldOptions & {
  group: GroupHandle
  identity: AuthorityIdentity
  log: ControllerLog
}

export async function publishControllerLog({
  group,
  identity,
  log,
  ...options
}: PublishControllerLogParams): Promise<DeviceWriteResult | null> {
  assertGroupAuthority({ identity, memberDID: group.credential.id })
  const controllerHeadCache = createControllerHeadCache()
  return mutexFor(group).run(async () => {
    const delta = await controllerLogDelta({
      controllerHeadCache,
      yield: options.yield,
      group,
      log,
    })
    if (delta == null) return null
    const controller = group.anchor.controller
    if (controller == null) throw new RevokeProofError('wrong-controller')
    const ingested = await ingestControllerLog({
      controller,
      recorded: recordedLogOf({ registry: group.registry, controller }),
      proof: delta,
      controllerHeadCache,
      previous: group.registry.controllers.get(normalizeDID(controller)),
      crypto: group.crypto,
      yield: options.yield,
    })
    const effects = effectDelta({
      before: ingested.before?.head,
      after: ingested.after.head,
      states: ingested.after.states,
      removedMembers: group.registry.controllers.get(normalizeDID(controller))?.removedMembers,
    })
    if (effects.generation || effects.denied.length > 0 || effects.removed.length > 0)
      throw new RevokeProofError('effects-mismatch')
    const token = await signLedgerEntry({
      yield: options.yield,
      identity,
      entry: {
        type: DEVICE_ENTRY_TYPE,
        groupID: group.groupID,
        subject: controller,
        value: { op: 'log', proof: delta },
      },
    })
    return buildResult({
      identity,
      controllerHeadCache,
      group,
      proposals: [],
      tokens: [token],
      ...options,
    })
  })
}

export async function proposeSelfRemoval(
  group: GroupHandle,
  options: YieldOptions & { persist: (handle: GroupHandle) => Promise<void> | void },
): Promise<{ frame: Uint8Array; epoch: bigint }> {
  return group.proposeSelfRemoval(options)
}

export type CommitSelfRemovalsParams = YieldOptions & {
  group: GroupHandle
  identity: AuthorityIdentity
}

export async function commitSelfRemovals({
  group,
  identity,
  ...options
}: CommitSelfRemovalsParams): Promise<CommitResult | null> {
  assertGroupAuthority({ identity, memberDID: group.credential.id })
  const operationOptions = { ...options, controllerHeadCache: createControllerHeadCache() }
  return mutexFor(group).run(async () => {
    const pendingState = pendingSelfRemovals(engineStateFor(group))
    if (!hasPendingProposals(pendingState)) return null
    const tokens: Array<string> = []
    const result = await commitWithEntries({
      identity,
      controllerHeadCache: operationOptions.controllerHeadCache,
      yield: options?.yield,
      group,
      proposals: [],
      pendingState,
      enacted: tokens,
      requireAdmin: false,
    })
    const newGroup = await deriveGroup({ group, state: result.state, options: operationOptions })
    await newGroup.applyLedgerEntries(result.enacted, operationOptions)
    return {
      carriedTokens: result.carriedTokens,
      commitMessage: result.commit,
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

export type PreservationClockParams = ControllerHeadResolutionOptions &
  YieldOptions & {
    tokens?: TokenLookup
    group: GroupHandle
    identity: AuthorityIdentity
    candidateTree: TreeView
    candidateRegistry: DeviceRegistry
  }

export async function preservationClock({
  group,
  identity,
  candidateTree,
  candidateRegistry,
  tokens = group.tokenLookup(),
  ...options
}: PreservationClockParams): Promise<Array<string>> {
  assertGroupAuthority({ identity, memberDID: group.credential.id })
  const controller = group.anchor.controller
  if (controller == null) return []
  const [current, candidate] = await Promise.allSettled([
    treeTime({
      group,
      controllerID: controller,
      registry: group.registry,
      options: { yield: options.yield, controllerHeadCache: options.controllerHeadCache },
    }),
    attestedTreeTime({
      tokens,
      tree: candidateTree,
      registry: candidateRegistry,
      controllerID: controller,
      controllerHeadCache: options.controllerHeadCache,
      resolveControllerChain: group.resolveControllerChain,
      crypto: group.crypto,
      yield: options.yield,
    }),
  ])
  if (current.status === 'rejected') throw current.reason
  if (candidate.status === 'rejected') throw candidate.reason
  const before = current.value
  if (candidate.value >= before) return []
  return [
    await signLedgerEntry({
      yield: options.yield,
      identity,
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
  identity: AuthorityIdentity
  now: Now
}

export async function attestTreeTime({
  group,
  identity,
  now,
  ...options
}: AttestTreeTimeParams): Promise<DeviceWriteResult | null> {
  assertGroupAuthority({ identity, memberDID: group.credential.id })
  const time = now() / 1000
  const controllerHeadCache = createControllerHeadCache()
  return mutexFor(group).run(async () => {
    const controller = group.anchor.controller
    if (controller == null) return null
    const projection = group.registry.controllers.get(normalizeDID(controller))
    if (projection?.recordedLog == null) return null
    const folded = await foldControllerLog({
      did: controller,
      log: projection.recordedLog,
      options: {
        controllerHeadCache,
        crypto: group.crypto,
        yield: options.yield,
      },
    })
    if (!folded.ok || folded.head.saturated) return null
    const members = effectiveAttestingMembers({ head: folded.head, projection, time }).filter(
      ([, member]) => normalizeDID(member.did) === normalizeDID(group.credential.id),
    )
    if (members.length === 0) return null
    if (members.every(([, member]) => time <= (projection.attestations.get(member.key) ?? 0)))
      return null
    const token = await signLedgerEntry({
      yield: options.yield,
      identity,
      entry: {
        type: DEVICE_ENTRY_TYPE,
        groupID: group.groupID,
        subject: controller,
        value: { op: 'clock', time, attest: true },
      },
    })
    return buildResult({
      identity,
      controllerHeadCache,
      group,
      proposals: [],
      tokens: [token],
      ...options,
    })
  })
}

type BuildResultParams = YieldOptions &
  ControllerHeadResolutionOptions & {
    group: GroupHandle
    identity: AuthorityIdentity
    proposals: Array<EngineProposal>
    tokens: Array<string>
    hubHandover?: SignedHubStatement
    requireAdmin?: boolean
    commitState?: EngineState
    capabilityTokens?: Array<string>
  }

async function buildResult(params: BuildResultParams): Promise<DeviceWriteResult> {
  const { group, identity, proposals, tokens, commitState } = params
  const operationOptions = {
    ...params,
    controllerHeadCache: params.controllerHeadCache ?? createControllerHeadCache(),
  }
  const result = await commitWithEntries({
    identity,
    controllerHeadCache: operationOptions.controllerHeadCache,
    yield: params.yield,
    group,
    proposals: proposals,
    enacted: tokens,
    requireAdmin: params.requireAdmin ?? false,
    hubHandover: params.hubHandover,
    commitState,
    capabilityTokens: params.capabilityTokens,
  })
  restoreRenewalHistory({
    state: result.state,
    previous: engineStateFor(group),
    renewed: commitState,
  })
  const newGroup = await deriveGroup({
    group,
    state: result.state,
    options: operationOptions,
    capabilityTokens: result.capabilityTokens,
  })
  await newGroup.applyLedgerEntries(result.enacted, operationOptions)
  return {
    carriedTokens: result.carriedTokens,
    commitMessage: result.commit,
    newGroup,
    epoch: newGroup.epoch,
  }
}

export type RenewLeafParams = YieldOptions & {
  now: Now
  group: GroupHandle
  identity: AuthorityIdentity
  binding: ControllerBinding
  capabilityTokens: Array<string>
  controllerLog?: ControllerLog
}

export async function renewLeaf({
  now,
  group,
  identity,
  binding,
  ...options
}: RenewLeafParams): Promise<DeviceWriteResult> {
  assertGroupAuthority({ identity, memberDID: group.credential.id })
  const controllerHeadCache = createControllerHeadCache()

  return mutexFor(group).run(async () => {
    assertBindingAuthorTime({
      tokens: { held: group.capabilityTokens, carried: tokenSetOf(options.capabilityTokens) },
      controller: binding,
      nowSeconds: Math.floor(now() / 1000),
    })
    const { state: renewed, original, own } = renewalTree(engineStateFor(group), binding)
    const tokens: Array<string> = []
    let candidate = group.registry
    if (options?.controllerLog != null) {
      const delta = await controllerLogDelta({
        controllerHeadCache,
        yield: options.yield,
        group,
        log: options.controllerLog,
      })
      if (delta != null) {
        const token = await signLedgerEntry({
          yield: options.yield,
          identity,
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
          controllerHeadCache,
          tokens: { held: group.capabilityTokens, carried: tokenSetOf(options.capabilityTokens) },
          crypto: group.crypto,
          yield: options.yield,
          anchor: group.anchor,
          baseRoster: group.roster,
          baseRegistry: group.registry,
          baseHub: group.hub,
          baseRemoved: group.removedDIDs,
          baseEntryIDs: new Set(group.ledger.map(({ entryID }) => entryID)),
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
    await validateEntry({
      group,
      leaf: own,
      previous: original,
      judging: {
        controllerHeadCache,
        tokens: { held: group.capabilityTokens, carried: tokenSetOf(options.capabilityTokens) },
        yield: options.yield,
        registry: candidate,
        stage: 'full',
        mode: 'admit',
      },
    })
    if (group.anchor.controller != null) {
      const entries = group.ledger.map(({ verified }) => verified)
      const before = historySize({ tree: treeView(engineStateFor(group)), entries })
      const after = historySize({
        tree: treeView(renewed),
        entries,
      })
      if (after > HISTORY_HORIZON && after > before) throw new LeafBindingError('history-horizon')
    }
    return buildResult({
      identity,
      controllerHeadCache,
      group,
      proposals: [],
      tokens,
      capabilityTokens: options.capabilityTokens,
      commitState: renewed,
      yield: options.yield,
    })
  })
}

export type RemoveLapsedLeavesResult = {
  removed: Array<string>
  result?: DeviceWriteResult
}

export type RemoveLapsedLeavesParams = YieldOptions & {
  group: GroupHandle
  identity: AuthorityIdentity
  hubHandover?: SignedHubStatement
  dids?: Array<string>
}

export async function removeLapsedLeaves({
  group,
  identity,
  dids,
  ...options
}: RemoveLapsedLeavesParams): Promise<RemoveLapsedLeavesResult> {
  const selected = dids == null ? undefined : new Set(dids.map(normalizeDID))
  assertGroupAuthority({ identity, memberDID: group.credential.id })
  const operationOptions = { ...options, controllerHeadCache: createControllerHeadCache() }
  return mutexFor(group).run(async () => {
    const removed: Array<string> = []
    const proposals: Array<EngineProposal> = []
    for (const member of group.listMembers()) {
      if (
        member.leafIndex === group.ownLeafIndex ||
        (selected != null && !selected.has(normalizeDID(member.id)))
      )
        continue
      const leaf = stateLeaf(engineStateFor(group), member.leafIndex)
      if (
        leaf == null ||
        !(await isLapsed({ group, leaf, registry: group.registry, options: operationOptions }))
      )
        continue
      removed.push(member.id)
      proposals.push(removeProposal(member.leafIndex))
    }
    if (removed.length === 0) return { removed }
    const tokens: Array<string> = []
    return {
      removed,
      result: await buildResult({
        identity,
        group,
        proposals,
        tokens,
        ...operationOptions,
        requireAdmin: true,
      }),
    }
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
  const closure = await closureOf({ did: controller, log, targets: [rmv], options })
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
  const controllerHeadCache = createControllerHeadCache()
  const controller = group.anchor.controller
  if (controller == null) return []
  const descendants: Array<{ did: string; leafKey: Uint8Array }> = []
  for (const { id } of group.listMembers()) {
    const binding = group.bindingOfDID(id)
    if (binding?.controller !== normalizeDID(controller) || binding.head == null) continue
    const authority = await effectiveAuthorityOf({
      tokens: group.tokenLookup(),
      leaf: {
        did: id,
        binding: { ...binding, id: binding.controller, head: binding.head },
        leafKey: binding.leafKey,
      },
      registry: group.registry,
      controllerHeadCache,
      controller,
      resolveControllerChain: group.resolveControllerChain,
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
      hubHandover?: SignedHubStatement
      deny?: Array<string>
      remove?: Array<{ did: string; add: string }>
      survivors?: Array<string>
      evidence?: Array<RemovalEvidence>
    }
  | { reset: true; log: ControllerLog; hubHandover?: SignedHubStatement }

export type RevokeWithProofParams = YieldOptions & {
  group: GroupHandle
  identity: AuthorityIdentity
} & RevokeProofInput

export async function revokeWithProof({
  group,
  identity,
  ...params
}: RevokeWithProofParams): Promise<RevokeBuildResult> {
  assertGroupAuthority({ identity, memberDID: group.credential.id })
  const controllerHeadCache = createControllerHeadCache()
  return mutexFor(group).run(async () => {
    try {
      const controller = group.anchor.controller
      if (controller == null) throw new RevokeProofError('wrong-controller')
      const options = {
        controllerHeadCache,
        resolveControllerChain: group.resolveControllerChain,
        crypto: group.crypto,
        yield: params.yield,
      }
      const reset = 'reset' in params
      const requested = reset ? [] : (params.deny ?? []).map(normalizeDID)
      const removals = reset
        ? []
        : (params.remove ?? []).map(({ did, add }) => ({ did: normalizeDID(did), add }))
      if (params.log.chain.length === 0) throw new RevokeProofError('no-rev')
      const projection = group.registry.controllers.get(normalizeDID(controller))
      if (params.log.chain.every(({ event }) => event.g < (projection?.genFloor ?? 0)))
        throw new RevokeProofError('generation-floor')
      let proof = await controllerLogDelta({
        controllerHeadCache,
        yield: params.yield,
        group,
        log: params.log,
      })
      if (!reset && params.evidence != null) {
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
        const supplied = await mergeLifecycleProofLogs({
          controller,
          first: { chain: params.log.chain, events: proof?.events ?? [] },
          second: {
            chain: params.log.chain,
            events: evidence.flatMap(({ closure }) => closure.events),
          },
          options,
        })
        proof = { chain: proof?.chain ?? [], events: supplied.events }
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
      const effects =
        proof == null || ingested == null
          ? []
          : await claimsFor({
              controller,
              recorded: projection?.recordedLog,
              removedMembers: projection?.removedMembers,
              merged: await lifecycleProofLog({ controller, ingested, proof, options }),
              genFloor: projection?.genFloor ?? 0,
              ...options,
            })
      let requestedClaims: Array<EffectClaim> = []
      if (!reset) {
        requestedClaims = [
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
      }
      const claims = [...effects, ...requestedClaims]
      if (
        !reset &&
        (requested.some(
          (did) =>
            !claims.some((claim) => claim.kind === 'deny' && normalizeDID(claim.did) === did),
        ) ||
          removals.some(
            (member) =>
              !claims.some(
                (claim) =>
                  claim.kind === 'remove' &&
                  claim.member.add === member.add &&
                  normalizeDID(claim.member.did) === member.did,
              ),
          ))
      )
        throw new RevokeProofError('no-rev')
      if (!reset && effects.length === 0 && alreadyApplied(group, requestedClaims))
        return { status: 'already-revoked' }
      if (proof == null || ingested == null) throw new RevokeProofError('no-rev')
      const value: DeviceValue = {
        op: reset ? 'reset' : 'revoke',
        proof,
        effects,
        revoked: [],
        removed: [],
        ...(!reset && params.survivors != null
          ? { survivors: params.survivors.map(capabilityDigest) }
          : {}),
      }
      const verified: VerifiedLedgerEntry<DeviceValue> = {
        issuer: group.credential.id,
        entry: { type: DEVICE_ENTRY_TYPE, groupID: group.groupID, subject: controller, value },
      }
      await authenticateLifecycleProof({
        controllerID: controller,
        verified,
        registry: group.registry,
        options,
      })
      const lookup = {
        held: group.capabilityTokens,
        carried: tokenSetOf('survivors' in params ? (params.survivors ?? []) : []),
      }
      const derived = await lifecycleProofEffects({
        tokens: lookup,
        group,
        verified,
        registry: group.registry,
        policy: { ...params, controllerHeadCache },
      })
      value.revoked = derived.revoked
      value.removed = derived.removed
      if (derived.removeLeafIndices.includes(group.ownLeafIndex))
        return { status: 'self-affected', subject: group.credential.id }
      await verifyLifecycleProof({
        tokens: lookup,
        group,
        verified,
        registry: group.registry,
        policy: { ...params, controllerHeadCache },
      })
      const proposals: Array<EngineProposal> = derived.removeLeafIndices.map(removeProposal)
      const tokens = [
        await signLedgerEntry({
          yield: params.yield,
          identity,
          entry: verified.entry,
        }),
      ]
      return {
        status: 'built',
        effects,
        result: await buildResult({
          identity,
          controllerHeadCache,
          group,
          proposals,
          tokens,
          hubHandover: params.hubHandover,
          requireAdmin: true,
          capabilityTokens: 'survivors' in params ? params.survivors : [],
          yield: params.yield,
        }),
      }
    } catch (error) {
      if (error instanceof RevokeProofError) return { status: 'not-provable', reason: error.detail }
      if (error instanceof LeafBindingError && error.detail === 'history-horizon')
        return { status: 'not-provable', reason: 'too-large' }
      throw error
    }
  })
}

export type RequestLeaveParams = YieldOptions & { group: GroupHandle; identity: AuthorityIdentity }

export async function requestLeave({
  group,
  identity,
  ...options
}: RequestLeaveParams): Promise<DeviceWriteResult | null> {
  assertGroupAuthority({ identity, memberDID: group.credential.id })
  return mutexFor(group).run(async () => {
    const head = assertLeaveHistory(group)
    const did = normalizeDID(group.credential.id)
    if (group.listMembers().length === 1)
      throw new CodedError(MLSErrors.params('LAST_MEMBER_CANNOT_LEAVE'))
    if ([...group.registry.leaves.values()].some((record) => record.did === did && !record.closed))
      return null
    const token = await signLedgerEntry({
      identity,
      yield: options.yield,
      entry: {
        type: DEVICE_ENTRY_TYPE,
        groupID: group.groupID,
        subject: did,
        value: { op: 'leave' },
        ord: toB64U(head.head),
      },
    })
    return buildResult({ group, identity, proposals: [], tokens: [token], ...options })
  })
}

export type RemoveLeavingLeavesParams = YieldOptions & {
  group: GroupHandle
  identity: AuthorityIdentity
}
export type RemoveLeavingLeavesResult = { removed: Array<string>; result?: DeviceWriteResult }

export async function removeLeavingLeaves({
  group,
  identity,
  ...options
}: RemoveLeavingLeavesParams): Promise<RemoveLeavingLeavesResult> {
  assertGroupAuthority({ identity, memberDID: group.credential.id })
  return mutexFor(group).run(async () => {
    assertLeaveHistory(group)
    const removed = leavingOf({ registry: group.registry, members: group.listMembers() }).filter(
      (did) => did !== normalizeDID(group.credential.id),
    )
    if (removed.length === 0) return { removed }
    const proposals = group
      .listMembers()
      .filter(({ id }) => removed.includes(normalizeDID(id)))
      .map(({ leafIndex }) => removeProposal(leafIndex))
    return {
      removed,
      result: await buildResult({ group, identity, proposals, tokens: [], ...options }),
    }
  })
}
