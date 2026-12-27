import { normalizeDID } from '@kokuin/token'
import { sha256 } from '@noble/hashes/sha2.js'
import type { Now } from '@sozai/runtime'

import { advanceTokenSet, citedTokenDigests, tokenSetOf } from './capability-tokens.js'
import { assertCreatorManagedMembers } from './creator-managed-join.js'
import type { ControllerBinding, MemberCredential } from './credential.js'
import { createControllerHeadCache } from './embedded-resolver.js'
import { joinEngineExternal, joinEngineWelcome } from './engine/join.js'
import type { TreeView } from './engine/tree.js'
import { decodeControlEnvelope, encodeControlEnvelope } from './envelope.js'
import { LeafBindingError } from './errors.js'
import { resolveMLSContext } from './group-context.js'
import { assertBindingAuthorTime } from './group-credential.js'
import {
  assertCreatorManagedChange,
  buildCommitPolicyContext,
  createGroupHandle,
  engineStateFor,
  type GroupHandle,
} from './group-handle.js'
import { treeBindings } from './group-tokens.js'
import { assertHeadMatches, computeHead, readLedgerHead } from './head.js'
import type { MLSIdentity } from './identity.js'
import { ledgerEntryDigest, verifyLedgerEntry } from './ledger.js'
import { validateWelcomeTree } from './lifecycle.js'
import type { DeviceRegistry } from './registry.js'
import { ROLE_ENTRY_TYPE } from './roster.js'
import type { GroupOptions, Invite, KeyPackageBundle, YieldOptions } from './types.js'

export type ProcessWelcomeResult = {
  group: GroupHandle
  credential: MemberCredential
}

export type ProcessWelcomeParams = YieldOptions & {
  identity: MLSIdentity
  invite: Invite
  welcome: Uint8Array
  keyPackageBundle: KeyPackageBundle
  options?: GroupOptions
}

export async function processWelcome(params: ProcessWelcomeParams): Promise<ProcessWelcomeResult> {
  const controllerHeadCache = createControllerHeadCache()
  const { identity, invite, welcome, keyPackageBundle, options } = params
  const context = await resolveMLSContext(options)

  if (normalizeDID(invite.recipientDID) !== normalizeDID(identity.id)) {
    throw new Error('processWelcome: the invite recipient is not this identity')
  }

  const { state, capabilityTokens } = await joinEngineWelcome({
    context,
    welcome,
    keyPackageBundle,
    invite,
    options,
    yield: params.yield,
  })

  const credential: MemberCredential = {
    id: identity.id,
    groupID: invite.groupID,
  }

  const group = await createGroupHandle({
    controllerHeadCache,
    resolveControllerChain: options?.resolveControllerChain,
    crypto: options?.crypto,
    yield: params.yield,
    state,
    recoveryReceipts: [],
    capabilityTokens: tokenSetOf(capabilityTokens),
    credential,
    context,
    commitPolicy: options?.commitPolicy,
    resolveLedgerEntries: options?.resolveLedgerEntries,
    resolveCarriedTokens: options?.resolveCarriedTokens,
    onLedgerEntries: options?.onLedgerEntries,
  })
  const authenticated = readLedgerHead(group)
  if (authenticated == null) {
    throw new Error('processWelcome: the group has no ledger head extension')
  }
  assertHeadMatches({
    expected: authenticated.head,
    actual: computeHead({
      groupID: invite.groupID,
      entryIDs: invite.ledgerEntries.map(ledgerEntryDigest),
    }),
  })

  if (group.anchor.controller == null) {
    let namesSelf = false
    for (const token of invite.ledgerEntries) {
      const verified = await verifyLedgerEntry({
        token,
        crypto: options?.crypto,
        yield: params.yield,
      })
      if (
        verified?.entry.type === ROLE_ENTRY_TYPE &&
        verified.entry.groupID === invite.groupID &&
        normalizeDID(verified.entry.subject) === normalizeDID(identity.id)
      )
        namesSelf = true
    }
    if (!namesSelf)
      throw new Error('processWelcome: the invite carries no role entry naming this identity')
  }
  await group.applyLedgerEntries(invite.ledgerEntries, { ...params, controllerHeadCache })
  assertCreatorManagedMembers({
    anchor: group.anchor,
    groupID: group.groupID,
    ownDID: identity.id,
    members: group.listMembers(),
    roster: group.roster,
    removed: group.removedDIDs,
    ledgerComplete: true,
  })
  await validateWelcomeTree(group, {
    controllerHeadCache,
    registry: group.registry,
    stage: 'full',
    mode: 'rejudge',
    yield: params.yield,
  })

  advanceTokenSet({
    held: new Map(),
    carried: tokenSetOf(capabilityTokens),
    cited: citedTokenDigests({ leaves: treeBindings(group.members()), ledger: [...group.ledger] }),
  })
  return { group, credential }
}

export type ProcessWelcomeOnceParams = ProcessWelcomeParams & {
  joined: Iterable<string>
}

export async function processWelcomeOnce(
  params: ProcessWelcomeOnceParams,
): Promise<ProcessWelcomeResult | null> {
  const { joined, ...welcomeParams } = params
  const held = new Set(joined)
  const result = await processWelcome(welcomeParams)
  if (held.has(result.group.groupID)) {
    return null
  }
  return result
}

export type JoinGroupExternalParamsBeforeBindingParams = {
  pending: GroupHandle
  source: GroupHandle
}

export type JoinGroupExternalParams = YieldOptions & {
  now: Now
  identity: MLSIdentity
  groupInfo: Uint8Array
  credential: MemberCredential
  resync: true
  ledgerEntries?: Array<string>
  controller?: ControllerBinding
  options?: GroupOptions
  authenticatedData?: Uint8Array
  /** @internal */
  beforeBinding?: (params: JoinGroupExternalParamsBeforeBindingParams) => Promise<void>
}

export type JoinGroupExternalResult = {
  carriedTokens: Array<string>
  commitMessage: Uint8Array
  group: GroupHandle
  /** @internal */
  sourceTree: TreeView
  sourceRegistry: DeviceRegistry
}

export async function joinGroupExternal(
  params: JoinGroupExternalParams,
): Promise<JoinGroupExternalResult> {
  const controllerHeadCache = createControllerHeadCache()
  const { identity, credential, options, controller, ledgerEntries } = params

  if (normalizeDID(identity.id) !== normalizeDID(credential.id)) {
    throw new Error(
      `joinGroupExternal: identity.id (${identity.id}) must match credential.id (${credential.id}) for resync`,
    )
  }

  const env =
    params.authenticatedData == null
      ? { ok: true as const, envelope: { v: 1 as const } }
      : decodeControlEnvelope(params.authenticatedData)
  if (!env.ok) throw new LeafBindingError('capability-invalid')
  const joined = await joinEngineExternal({
    ...params,
    controllerHeadCache,
    authenticatedData: encodeControlEnvelope({
      ...env.envelope,
      tokens: options?.capabilityTokens ?? [],
    }),
  })
  const { state: newState, context, anchor, commitMessage, capabilityTokens } = joined

  const group = await createGroupHandle({
    controllerHeadCache,
    resolveControllerChain: options?.resolveControllerChain,
    crypto: options?.crypto,
    yield: params.yield,
    state: newState,
    recoveryReceipts: [sha256(commitMessage)],
    joinReceipt: sha256(commitMessage),
    capabilityTokens: tokenSetOf([...capabilityTokens, ...(options?.capabilityTokens ?? [])]),
    credential,
    context,
    commitPolicy: options?.commitPolicy,
    resolveLedgerEntries: options?.resolveLedgerEntries,
    resolveCarriedTokens: options?.resolveCarriedTokens,
    onLedgerEntries: options?.onLedgerEntries,
  })

  const { sourceState, facts, prepareGate } = joined.prepareSource()
  const before = await createGroupHandle({
    controllerHeadCache,
    resolveControllerChain: options?.resolveControllerChain,
    crypto: options?.crypto,
    yield: params.yield,
    state: sourceState,
    recoveryReceipts: [],
    capabilityTokens: tokenSetOf(capabilityTokens),
    credential,
    context: await resolveMLSContext(options, anchor),
  })
  if (ledgerEntries != null) {
    await before.bootstrapLedgerWithPending({
      controllerHeadCache,
      tokens: ledgerEntries,
      yield: params.yield,
      pending: group,
    })
  } else {
    assertCreatorManagedMembers({
      anchor,
      groupID: before.groupID,
      ownDID: identity.id,
      members: before.listMembers(),
      roster: before.roster,
      removed: before.removedDIDs,
      ledgerComplete: false,
    })
  }
  advanceTokenSet({
    held: new Map(),
    carried: tokenSetOf(capabilityTokens),
    cited: citedTokenDigests({
      leaves: treeBindings(before.members()),
      ledger: [...before.ledger],
    }),
  })
  await params.beforeBinding?.({ pending: group, source: before })
  if (anchor.controller != null && controller == null)
    throw new LeafBindingError('floating-refused')
  assertBindingAuthorTime({
    tokens: group.tokenLookup(),
    controller: controller,
    nowSeconds: Math.floor(params.now() / 1000),
  })
  const policyContext = buildCommitPolicyContext(before, {
    baseRoster: before.roster,
    candidateRoster: before.roster,
    entryIDs: [],
    enactedDeviceEntries: [],
    enactedRemovals: [],
    externalCommitDID: identity.id,
  })
  const gate = await prepareGate({
    controllerHeadCache,
    tokens: { held: before.capabilityTokens, carried: tokenSetOf(options?.capabilityTokens ?? []) },
    yield: params.yield,
    group: before,
    entries: [],
    candidateRegistry: before.registry,
    context: policyContext,
  })
  const incoming = facts(engineStateFor(before))
  await gate.check(incoming)
  assertCreatorManagedChange(incoming, policyContext)
  await gate.postApply(newState)
  await validateWelcomeTree(group, {
    controllerHeadCache,
    registry: group.registry,
    stage: 'full',
    mode: 'rejudge',
    yield: params.yield,
  })
  if (ledgerEntries == null) await group.applyLedgerEntries([], { ...params, controllerHeadCache })
  return {
    carriedTokens: [],
    commitMessage,
    group,
    sourceTree: before.members(),
    sourceRegistry: before.registry,
  }
}
