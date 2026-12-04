import { normalizeDID, type OwnIdentity } from '@kokuin/token'
import type { Now } from '@sozai/runtime'

import type { ControllerBinding, MemberCredential } from './credential.js'
import { joinEngineExternal, joinEngineWelcome } from './engine/join.js'
import type { TreeView } from './engine/tree.js'
import { LeafBindingError } from './errors.js'
import { resolveMlsContext } from './group-context.js'
import { assertBindingAuthorTime } from './group-credential.js'
import {
  buildCommitPolicyContext,
  createGroupHandle,
  engineStateFor,
  type GroupHandle,
} from './group-handle.js'
import { assertHeadMatches, computeHead, readLedgerHead } from './head.js'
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
  identity: OwnIdentity
  invite: Invite
  /** Framed MLSMessage(Welcome) bytes. */
  welcome: Uint8Array
  keyPackageBundle: KeyPackageBundle
  options?: GroupOptions
}

/**
 * Process a Welcome message to join a group.
 */
export async function processWelcome(params: ProcessWelcomeParams): Promise<ProcessWelcomeResult> {
  const { identity, invite, welcome, keyPackageBundle, options } = params
  const context = await resolveMlsContext(options)

  if (normalizeDID(invite.recipientDID) !== normalizeDID(identity.id)) {
    throw new Error('processWelcome: the invite recipient is not this identity')
  }

  const { state } = await joinEngineWelcome({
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
    crypto: options?.crypto,
    yield: params.yield,
    state,
    credential,
    context,
    commitPolicy: options?.commitPolicy,
    resolveLedgerEntries: options?.resolveLedgerEntries,
    onLedgerEntries: options?.onLedgerEntries,
  })
  // The head authenticated in the joined GroupContext is the fold from genesis over the
  // group's entries, in order. Recompute it over the inviter's supplied entries: an
  // omitted, reordered, or truncated list cannot reproduce it. Checked before folding,
  // so an incomplete ledger never reaches the roster.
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

  // Fold the invite's entries: the roster is seeded from the anchor and the fold grants
  // authority only to an admin-so-far, so a member-signed entry cannot promote anyone
  // even though applyLedgerEntries itself is the permissive primitive.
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
  await group.applyLedgerEntries(invite.ledgerEntries, params)
  await validateWelcomeTree(group, {
    registry: group.registry,
    stage: 'full',
    mode: 'rejudge',
    yield: params.yield,
  })

  return { group, credential }
}

export type ProcessWelcomeOnceParams = ProcessWelcomeParams & {
  /** The group ids this member already holds a handle for. */
  joined: Iterable<string>
}

/**
 * Join from a Welcome, unless this member already joined that group — then return
 * `null` and keep the existing handle.
 *
 * A Welcome is delivered AT LEAST ONCE by design (a sender re-delivers on a crash
 * between journaling its commit and delivering, or it would strand an invitee never
 * told it was added), so the receiver must absorb the repeat. {@link processWelcome}
 * does NOT — it is a pure function with no registry of joined groups, so a repeat
 * succeeds silently and hands back a second handle frozen at the join epoch.
 * **Adopting that handle rolls the member back: every member added since is gone from
 * its roster, it can no longer read traffic, and nothing raises an error.** This
 * function exists to remove that hazard.
 *
 * The check cannot be hoisted above `processWelcome`: a Welcome's group id is
 * encrypted to the joiner's key, so there is nothing to check until the handle exists.
 * So this joins, compares the resulting group id against `joined`, and drops the stale
 * handle (a local falling out of scope — nothing zeroizes its key material) rather than
 * returning it. Dedup keys on the group id alone; a Welcome for an id absent from
 * `joined` is an ordinary first join.
 */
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

// ---------------------------------------------------------------------------
// External rejoin (RFC 9420 §11.2.1 — stale device self-recovery)
// ---------------------------------------------------------------------------

export type JoinGroupExternalParamsBeforeBindingParams = {
  pending: GroupHandle
  source: GroupHandle
}

export type JoinGroupExternalParams = YieldOptions & {
  /** Clock for the author-time check of the replacement binding, read once. */
  now: Now
  identity: OwnIdentity
  /** Framed MLSMessage(GroupInfo) bytes from exportGroupInfo. */
  groupInfo: Uint8Array
  /** Caller's cached credential (from prior processWelcome). Reused as-is,
   *  not re-validated. */
  credential: MemberCredential
  /** Stale-recovery only: atomically removes prior leaf for same identity. */
  resync: true
  /** Authenticated recovery reply ledger, checked against the source GroupContext. */
  ledgerEntries?: Array<string>
  controller?: ControllerBinding
  options?: GroupOptions
  authenticatedData?: Uint8Array
  /** @internal Judge the attestation before any replacement-binding checks. */
  beforeBinding?: (params: JoinGroupExternalParamsBeforeBindingParams) => Promise<void>
}

export type JoinGroupExternalResult = {
  /** Framed MLSMessage(PublicMessage) bytes. Broadcast to existing members. */
  commitMessage: Uint8Array
  /** New GroupHandle at post-commit epoch. */
  group: GroupHandle
  /** @internal Inputs from the source admission gate, without operational source secrets. */
  sourceTree: TreeView
  sourceRegistry: DeviceRegistry
}

/**
 * Core callers holding known state must call assertRetainsKnownEffects in beforeBinding.
 * mls-rpc installs this check before binding and rechecks at adoption.
 */
export async function joinGroupExternal(
  params: JoinGroupExternalParams,
): Promise<JoinGroupExternalResult> {
  const { identity, credential, options, controller, ledgerEntries } = params

  // Resync replaces the caller's own prior leaf, so the rejoining identity must match
  // the presented credential. A friendly precheck, not the security boundary: on a
  // mismatch ts-mls rejects the external commit downstream anyway. Eviction
  // completeness rests on ts-mls requiring a matching prior leaf in the resynced tree,
  // which a removed member no longer has.
  if (normalizeDID(identity.id) !== normalizeDID(credential.id)) {
    throw new Error(
      `joinGroupExternal: identity.id (${identity.id}) must match credential.id (${credential.id}) for resync`,
    )
  }

  const joined = await joinEngineExternal(params)
  const { state: newState, context, anchor, commitMessage } = joined

  const group = await createGroupHandle({
    crypto: options?.crypto,
    yield: params.yield,
    state: newState,
    credential,
    context,
    commitPolicy: options?.commitPolicy,
    resolveLedgerEntries: options?.resolveLedgerEntries,
    onLedgerEntries: options?.onLedgerEntries,
  })

  const { sourceState, facts, prepareGate } = joined.prepareSource()
  const before = await createGroupHandle({
    crypto: options?.crypto,
    yield: params.yield,
    state: sourceState,
    credential,
    context: await resolveMlsContext(options, anchor),
  })
  if (ledgerEntries != null) {
    await before.bootstrapLedger({ tokens: ledgerEntries, yield: params.yield })
    await group.bootstrapLedger({ tokens: ledgerEntries, yield: params.yield })
  }
  await params.beforeBinding?.({ pending: group, source: before })
  if (anchor.controller != null && controller == null)
    throw new LeafBindingError('floating-refused')
  assertBindingAuthorTime({
    controller: controller,
    nowSeconds: Math.floor(params.now() / 1000),
  })
  const gate = await prepareGate({
    yield: params.yield,
    group: before,
    entries: [],
    candidateRegistry: before.registry,
    context: buildCommitPolicyContext(before, {
      baseRoster: before.roster,
      candidateRoster: before.roster,
      entryIDs: [],
      enactedDeviceEntries: [],
    }),
  })
  await gate.check(facts(engineStateFor(before)))
  await gate.postApply(newState)
  await validateWelcomeTree(group, {
    registry: group.registry,
    stage: 'full',
    mode: 'rejudge',
    yield: params.yield,
  })
  return {
    commitMessage,
    group,
    sourceTree: before.members(),
    sourceRegistry: before.registry,
  }
}
