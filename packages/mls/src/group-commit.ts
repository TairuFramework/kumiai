import type { ControllerLog } from '@kokuin/controller'
import { normalizeDID, type SigningIdentity } from '@kokuin/token'
import type { Now } from '@sozai/runtime'
import {
  type ClientState,
  createCommit,
  type DefaultProposal,
  defaultCredentialTypes,
  defaultProposalTypes,
  encode,
  type GroupContextExtension,
  isDefaultCredential,
  isDefaultProposal,
  type LeafIndex,
  mlsMessageEncoder,
  nodeTypes,
  type ProposalWithSender,
  type UnappliedProposals,
} from 'ts-mls'

import { LEDGER_HEAD_EXTENSION_TYPE } from './anchor.js'
import { batchAuthService } from './authentication.js'
import { parseMLSCredentialIdentity } from './credential.js'
import { verifyDeviceEntry } from './device-proof.js'
import { toEngineExtensions } from './engine/extensions.js'
import { incomingFacts, toIncomingChange } from './engine/incoming.js'
import { decodePublicPackage, type KeyPackageBytes } from './engine/key-package-codec.js'
import { assertNoPendingLeafProposals } from './engine/pending-proposals.js'
import { treeView } from './engine/tree.js'
import { encodeControlEnvelope } from './envelope.js'
import { foldEnvelope } from './envelope-fold.js'
import type { FoldInput } from './fold.js'
import { withJudging } from './group-context.js'
import { assertBindingAuthorTime } from './group-credential.js'
import {
  buildCommitPolicyContext,
  CommitRejectedError,
  deriveGroup,
  type GroupHandle,
  mutexFor,
} from './group-handle.js'
import { controllerLogDelta, preservationClock } from './group-lifecycle.js'
import { buildLedgerHeadExtension, extendHead, readLedgerHead } from './head.js'
import {
  ledgerEntryDigest,
  signLedgerEntry,
  type VerifiedLedgerEntry,
  verifyLedgerEntry,
} from './ledger.js'
import {
  isUnchangedCredential,
  prepareLifecycleGate,
  rejectionReason,
  validateEntry,
} from './lifecycle.js'
import { authority, controllerOf, DEVICE_ENTRY_TYPE, type DeviceValue } from './registry.js'
import { type GroupPermission, ROLE_ENTRY_TYPE } from './roster.js'
import { staleLeafIndex } from './stale-leaf.js'
import type { Invite, YieldOptions } from './types.js'

export type InviteRecipientMismatchErrorParams = {
  groupID: string
  expectedDID: string
  actualDID: string
}

/** The supplied key package names a different identity from the invite's recipient. */
export class InviteRecipientMismatchError extends Error {
  #groupID: string
  #expectedDID: string
  #actualDID: string

  constructor(params: InviteRecipientMismatchErrorParams) {
    super(
      `commitInvite: the key package presents ${params.actualDID}, but the invite names recipient ${params.expectedDID}`,
    )
    this.name = 'InviteRecipientMismatchError'
    this.#groupID = params.groupID
    this.#expectedDID = params.expectedDID
    this.#actualDID = params.actualDID
  }

  get groupID(): string {
    return this.#groupID
  }

  /** DID the invite names. */
  get expectedDID(): string {
    return this.#expectedDID
  }

  /** DID the supplied key package presents. */
  get actualDID(): string {
    return this.#actualDID
  }
}

export type CreateInviteParams = YieldOptions & {
  group: GroupHandle
  identity: SigningIdentity
  recipientDID: string
  controllerLog?: ControllerLog
} & (
    | { permission: GroupPermission; entries?: never }
    | { permission?: never; entries?: Array<string> }
  )

export type CreateInviteResult = {
  invite: Invite
}

// Completed builds refresh the handle, but retries must never enact a previous build's clock.
const INVITE_ENTRIES = new WeakMap<Invite, ReadonlyArray<string>>()

/** Create an invite without adding its recipient; commitInvite enacts the admission. */
export async function createInvite(params: CreateInviteParams): Promise<CreateInviteResult> {
  const { group, identity, recipientDID } = params
  let appended: Array<string>
  if (group.anchor.controller != null) {
    if (params.permission != null)
      throw new Error('createInvite: lifecycle invites have no permission')
    if (group.findMemberLeafIndex(identity.id) == null) {
      throw new Error('createInvite: the inviter must hold a leaf')
    }
    appended = [...(params.entries ?? [])]
    for (const token of appended) {
      const verified = await verifyLedgerEntry({ token, crypto: group.crypto, yield: params.yield })
      if (
        verified == null ||
        verified.entry.groupID !== group.groupID ||
        verified.entry.type.startsWith('kumiai.') ||
        normalizeDID(verified.issuer) !== normalizeDID(identity.id)
      )
        throw new Error('createInvite: entries must be consumer entries signed by the inviter')
    }
    if (params.controllerLog != null) {
      const delta = await controllerLogDelta({
        group,
        log: params.controllerLog,
        yield: params.yield,
      })
      if (delta != null)
        appended.unshift(
          await signLedgerEntry({
            yield: params.yield,
            identity,
            entry: {
              type: DEVICE_ENTRY_TYPE,
              groupID: group.groupID,
              subject: group.anchor.controller,
              value: { op: 'log', proof: delta },
            },
          }),
        )
    }
  } else {
    if (params.permission == null)
      throw new Error('createInvite: standard invites require permission')
    if (
      group.roster.roles.get(authority({ registry: group.registry, issuer: identity.id })) !==
      'admin'
    ) {
      throw new Error('createInvite: the inviter must be an admin in the group roster')
    }
    appended = [
      await signLedgerEntry({
        yield: params.yield,
        identity,
        entry: {
          type: ROLE_ENTRY_TYPE,
          groupID: group.groupID,
          subject: recipientDID,
          value: params.permission,
        },
      }),
    ]
  }
  const invite: Invite = {
    groupID: group.groupID,
    inviterID: identity.id,
    recipientDID,
    ledgerEntries: [...group.ledgerTokens, ...appended],
  }
  INVITE_ENTRIES.set(invite, [...invite.ledgerEntries])
  return { invite }
}

/**
 * The GroupContext extension list a commit installs when it enacts `entryIDs`: the
 * current list with only the ledger-head extension replaced by the head extended by
 * those ids, in envelope order. Every other extension — the anchor above all — is the
 * verbatim object from the current GroupContext, never a re-encode: the receiving
 * policy byte-compares the anchor.
 */
function extensionsWithHead(
  group: GroupHandle,
  entryIDs: Array<string>,
): Array<GroupContextExtension> {
  const current = readLedgerHead(group)
  if (current == null) {
    throw new Error('group has no ledger head extension; it cannot enact ledger entries')
  }
  const next = buildLedgerHeadExtension(extendHead({ head: current.head, entryIDs }))
  return toEngineExtensions(
    group.extensions().map((ext) => (ext.type === LEDGER_HEAD_EXTENSION_TYPE ? next : ext)),
  )
}

export function proposedTree(
  state: ClientState,
  proposals: Array<ProposalWithSender>,
): ClientState['ratchetTree'] {
  const tree = state.ratchetTree.slice()
  for (const { proposal, senderLeafIndex } of proposals) {
    if (!isDefaultProposal(proposal)) continue
    switch (proposal.proposalType) {
      case defaultProposalTypes.add:
        if (tree.length % 2 === 1) tree.push(undefined)
        tree.push({ nodeType: nodeTypes.leaf, leaf: proposal.add.keyPackage.leafNode })
        break
      case defaultProposalTypes.update:
        if (senderLeafIndex != null)
          tree[senderLeafIndex * 2] = { nodeType: nodeTypes.leaf, leaf: proposal.update.leafNode }
        break
      case defaultProposalTypes.remove:
        tree[proposal.remove.removed * 2] = undefined
        break
    }
  }
  return tree
}

export type CommitWithEntriesParams = YieldOptions & {
  group: GroupHandle
  extraProposals: Array<DefaultProposal>
  /** Pending proposals to commit by reference, retaining their authenticated senders. */
  pendingProposals?: UnappliedProposals
  enacted: Array<string>
  ratchetTreeExtension?: boolean
  /** Defaults to true; device and lifecycle entries carry their own authority. */
  requireAdmin?: boolean
  /** State to commit from instead of the live one, e.g. a tree with a renewed own leaf. */
  commitState?: ClientState
  /**
   * Clock for the author-time check of each added leaf's binding. Required when
   * `extraProposals` carry an Add; the check runs after the fold and gate, so a leaf
   * lapsed at tree time rejects as lapsed first.
   */
  now?: Now
}

/**
 * The one place a commit carrying control-ledger entries is built: `commitInvite`,
 * `removeMember`, and `commitLedgerEntries` all route through it, so envelope and
 * head never drift apart.
 *
 * `enacted` is exactly what this commit enacts, and only the caller can decide it:
 * entries are enacted by *position*, so one whose content the log already carries is
 * a legitimate re-enactment (e.g. a demotion back to a previously-held role) and must
 * not be filtered by content.
 *
 * The envelope names only what this commit enacts, never the whole history: replaying
 * history would re-judge every past entry against the present roster, and a grant by
 * a since-demoted admin would read as a non-admin's — freezing every group that ever
 * rotated admins.
 *
 * When `enacted` is non-empty the commit also carries a group-context-extensions
 * proposal advancing the head by exactly those ids, in envelope order. An empty list
 * moves no head and carries no envelope.
 */
export async function commitWithEntries(
  params: CommitWithEntriesParams,
): Promise<Awaited<ReturnType<typeof createCommit>> & { enacted: Array<string> }> {
  const { group, extraProposals } = params
  if (
    extraProposals.some((proposal) => proposal.proposalType === defaultProposalTypes.add) &&
    !params.ratchetTreeExtension
  ) {
    throw new Error('commitWithEntries: ratchet-tree extension is required for an Add')
  }
  assertNoPendingLeafProposals(group.state.unappliedProposals)
  assertNoPendingLeafProposals(params.commitState?.unappliedProposals ?? {})
  assertNoPendingLeafProposals(params.pendingProposals ?? {})
  const enacted = [...params.enacted]
  if (group.anchor.controller != null && group.findMemberLeafIndex(group.credential.id) == null) {
    throw new Error('the committer must hold a leaf')
  }
  const ratchetTreeExtension = params.ratchetTreeExtension ?? false
  const requireAdmin = params.requireAdmin ?? true
  // Same reason createInvite guards the inviter: a non-admin's commit is rejected by
  // every receiver, so fail here rather than emitting a commit nobody will apply.
  // Authority-aware: a device of an admin profile commits as that profile. Device-only commits
  // (register/add/revoke/label) are authorized by proofs, not a role, so they pass requireAdmin:false.
  if (
    requireAdmin &&
    group.anchor.controller == null &&
    group.roster.roles.get(authority({ registry: group.registry, issuer: group.credential.id })) !==
      'admin'
  ) {
    throw new Error('the committer must be an admin in the group roster')
  }

  // Fold the entries exactly as every receiver will; refuse to author a commit the
  // group would reject. Without this the write path fails *open*: the committer
  // advances its own log and head while every receiver rejects the commit, forking
  // itself off. Being an admin is not enough — an entry's own issuer must hold
  // authority at the position it lands, so a token signed by a since-demoted admin is
  // dead paper no matter who commits it.
  const inputs: Array<FoldInput> = []
  for (const token of enacted) {
    const verified = await verifyLedgerEntry({ token, crypto: group.crypto, yield: params.yield })
    if (verified == null) {
      throw new Error('cannot enact a ledger entry whose signature does not verify')
    }
    inputs.push({ verified, entryID: ledgerEntryDigest(token) })
  }
  const foldEntries = async () =>
    await foldEnvelope({
      crypto: group.crypto,
      yield: params.yield,
      baseRoster: group.roster,
      baseRegistry: group.registry,
      entries: inputs,
      groupID: group.groupID,
      context:
        group.anchor.controller == null
          ? undefined
          : {
              controllerID: group.anchor.controller,
              memberController: (did) => group.bindingOfDID(did)?.controller,
            },
    })
  let fold = await foldEntries()
  if (!fold.ok) {
    if (fold.error != null) throw fold.error
    throw new Error(`cannot enact ledger entry ${fold.entryID}: ${fold.reason}`)
  }

  const sourceState = params.commitState ?? group.state
  const tree = proposedTree(sourceState, [
    ...Object.values(params.pendingProposals ?? {}),
    ...extraProposals.map((proposal) => ({
      proposal,
      senderLeafIndex: sourceState.privatePath.leafIndex,
    })),
  ])
  const clocks = await preservationClock({
    yield: params.yield,
    group,
    candidateTree: treeView({ ...sourceState, ratchetTree: tree }),
    candidateRegistry: fold.registry,
  })
  for (const clock of clocks) {
    const verified = await verifyLedgerEntry({
      token: clock,
      crypto: group.crypto,
      yield: params.yield,
    })
    if (verified == null) throw new Error('Invalid preservation clock')
    enacted.push(clock)
    inputs.push({ verified, entryID: ledgerEntryDigest(clock) })
    fold = await foldEntries()
    if (!fold.ok) throw fold.error ?? new Error(fold.reason)
  }

  // Same reason as the fold guard above: verify device entries against THIS group's tree and
  // registry so the committer never authors a commit every receiver's own gate will reject.
  const proofCtx = {
    bindingOfDID: (d: string) => group.bindingOfDID(d),
    controllerOf: (d: string) => controllerOf({ registry: group.registry, deviceDID: d }),
  }
  for (const input of inputs) {
    if (input.verified.entry.type !== DEVICE_ENTRY_TYPE) continue
    if (
      group.anchor.controller != null &&
      (input.verified.entry.value as DeviceValue).op !== 'beacon'
    ) {
      continue
    }
    const ok = await verifyDeviceEntry(
      input.verified as VerifiedLedgerEntry<DeviceValue>,
      proofCtx,
      {
        crypto: group.crypto,
        yield: params.yield,
      },
    )
    if (!ok) {
      throw new Error(`cannot enact device entry ${input.entryID}: proof verification failed`)
    }
  }

  const entryIDs = enacted.map(ledgerEntryDigest)

  const enactedDeviceEntries = inputs
    .filter((i) => i.verified.entry.type === DEVICE_ENTRY_TYPE)
    .map((i) => ({
      subject: normalizeDID(i.verified.entry.subject),
      op: (i.verified.entry.value as DeviceValue).op,
    }))
  const gateContext = buildCommitPolicyContext(group, {
    baseRoster: group.roster,
    candidateRoster: fold.roster,
    entryIDs,
    enactedDeviceEntries,
  })
  const commitState = {
    ...(params.commitState ?? group.state),
    unappliedProposals: params.pendingProposals ?? {},
  }

  const proposals = [...extraProposals]
  if (entryIDs.length > 0) {
    proposals.push({
      proposalType: defaultProposalTypes.group_context_extensions,
      groupContextExtensions: { extensions: extensionsWithHead(group, entryIDs) },
    })
  }

  const gate = await prepareLifecycleGate({
    yield: params.yield,
    group,
    entries: inputs.map(({ verified }) => verified),
    candidateRegistry: fold.registry,
    context: gateContext,
  })
  const incoming = {
    kind: 'commit' as const,
    senderLeafIndex: group.state.privatePath.leafIndex as LeafIndex,
    proposals: [
      ...Object.values(commitState.unappliedProposals),
      ...proposals.map((proposal) => ({
        proposal,
        senderLeafIndex: group.state.privatePath.leafIndex as LeafIndex,
      })),
    ],
  }
  try {
    await gate.check(incomingFacts(commitState, incoming))
  } catch (cause) {
    if (params.pendingProposals == null) throw cause
    const error = new CommitRejectedError({
      proposals: (() => {
        const change = toIncomingChange(incomingFacts(commitState, incoming))
        return change.kind === 'commit' ? change.proposals : []
      })(),
      senderLeafIndex: incoming.senderLeafIndex,
      reason: rejectionReason(cause),
    })
    error.cause = cause
    throw error
  }
  for (const proposal of proposals) {
    if (proposal.proposalType === defaultProposalTypes.add) {
      const leaf = proposal.add.keyPackage.leafNode
      if (
        isDefaultCredential(leaf.credential) &&
        leaf.credential.credentialType === defaultCredentialTypes.basic
      ) {
        if (params.now == null) throw new Error('commitWithEntries: an Add needs a clock')
        assertBindingAuthorTime({
          controller: parseMLSCredentialIdentity(leaf.credential.identity).controller,
          nowSeconds: Math.floor(params.now() / 1000),
        })
      }
      await validateEntry(group, leaf, undefined, {
        registry: fold.registry,
        stage: 'full',
        mode: 'admit',
        yield: params.yield,
      })
    }
  }
  const candidateRegistry = fold.registry
  const result = await withJudging(
    group.context,
    {
      registry: group.anchor.controller == null ? undefined : candidateRegistry,
      stage: 'full',
      mode: 'admit',
      yield: params.yield,
    },
    (context) =>
      createCommit({
        context: {
          ...context,
          authService: batchAuthService(async (item) => {
            const retained =
              item.oldCredential != null && isUnchangedCredential(item.oldCredential, item)
            return withJudging(
              group.context,
              {
                registry: group.anchor.controller == null ? undefined : candidateRegistry,
                stage: 'full',
                mode: retained ? 'retain' : 'admit',
                yield: params.yield,
              },
              async (judgedContext) =>
                (await judgedContext.authService.validateCredentialBatch([[item]])).kind === 'ok',
            )
          }),
        },
        state: commitState,
        extraProposals: proposals,
        ...(ratchetTreeExtension && { ratchetTreeExtension: true }),
        ...(entryIDs.length > 0 && {
          authenticatedData: encodeControlEnvelope({ v: 1, entries: entryIDs }),
        }),
      }),
  )
  await gate.postApply(result.newState)
  return { ...result, enacted }
}

/**
 * The entries an invite adds beyond the committer's own log: everything past the
 * log's length. Positional, never by content — a re-granted role is a token the log
 * already carries earlier, and content-narrowing would drop the very entry the invite
 * exists to enact.
 *
 * Positional narrowing is sound only when the invite's list *begins with* the
 * committer's log, so that is asserted, not assumed: an invite against a different
 * history would mis-slice and move the head by ids that do not follow the group's own,
 * corrupting the chain for every receiver.
 */
function entriesAddedByInvite(group: GroupHandle, invite: Invite): Array<string> {
  const entries = INVITE_ENTRIES.get(invite) ?? [...invite.ledgerEntries]
  INVITE_ENTRIES.set(invite, entries)
  const held = group.ledgerTokens
  if (entries.length < held.length || held.some((token, index) => entries[index] !== token)) {
    throw new Error("commitInvite: the invite's ledger does not extend this group's own")
  }
  return entries.slice(held.length)
}

export type CommitLedgerEntriesResult = {
  /** Framed MLSMessage bytes. Broadcast to existing members via the DS. */
  commitMessage: Uint8Array
  newGroup: GroupHandle
  /** Post-commit epoch the group is now at (== newGroup.epoch). */
  epoch: bigint
}

export type CommitLedgerEntriesParams = YieldOptions & {
  group: GroupHandle
  tokens: Array<string>
}

/**
 * The admin write path for the control ledger: a commit carrying no membership
 * proposal, only the entries it enacts and the head move covering them. An entry that
 * never rides a commit is invisible to the head, and a joiner recomputing the head
 * would read the history as doctored.
 *
 * Enacts exactly `tokens` at the end of the log — including one whose content the log
 * already carries (how an admin is demoted back to a previously-held role). Rejects an
 * empty `tokens` list.
 *
 * Reads `group` and returns a NEW derived handle (`newGroup`); it never advances
 * `group`'s epoch. Adopt `newGroup` only after publication is accepted.
 * Before each build, call `group.reserveHandshakeGeneration(persist)`.
 * After the build returns, call `group.consumeHandshakeReservation(persist)` before
 * any journalling or publication. Reserve alone reuses an unconsumed generation.
 * Serialise reserve, build and consume against the source handle.
 * The mutex only serializes concurrent calls against one handle. A source whose commit
 * was accepted is superseded and must never be reused.
 */
export async function commitLedgerEntries({
  group,
  tokens,
  ...options
}: CommitLedgerEntriesParams): Promise<CommitLedgerEntriesResult> {
  return mutexFor(group).run(async () => {
    if (tokens.length === 0) {
      throw new Error('commitLedgerEntries: no ledger entries to commit')
    }
    const result = await commitWithEntries({
      yield: options.yield,
      group,
      extraProposals: [],
      enacted: tokens,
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

export type CommitInviteResult = {
  /** The input invite, updated with the complete ledger, including any preservation clock. */
  invite: Invite
  /** Framed MLSMessage bytes. Broadcast to existing members via the DS. */
  commitMessage: Uint8Array
  /** Framed MLSMessage(Welcome) bytes. Delivered to the new member. */
  welcomeMessage: Uint8Array
  newGroup: GroupHandle
  /** Post-commit epoch (== newGroup.epoch). NOT the commit's wire-header epoch: a
   *  commit is framed at the sender's pre-commit epoch (== epoch - 1n), which is what
   *  receivers compare against their own handle.epoch for ordering (see
   *  readMessageEpoch). */
  epoch: bigint
}

export type CommitInviteParams = YieldOptions & {
  /** Clock for the author-time check of the invitee's binding, read once. */
  now: Now
  group: GroupHandle
  keyPackage: KeyPackageBytes
  invite: Invite
}

/**
 * Commit an invite by adding the invitee's key package. Produces an MLS Commit +
 * Welcome.
 *
 * The invite's ledger entries are enacted here: their content ids ride the commit's
 * control envelope and advance the head by exactly those ids, so every receiver folds
 * the appended entries as it applies the Add. The envelope carries ids, not
 * bodies — a receiver holding neither the entry nor a `resolveLedgerEntries` resolver
 * throws MissingLedgerEntriesError.
 *
 * The invite carries the group's whole history (a joiner has nothing to fold it onto),
 * but only the entries beyond that history ride the commit — see
 * {@link entriesAddedByInvite} and {@link commitWithEntries}.
 * On success, updates the input invite with the complete ledger for delivery with the Welcome.
 * Failed attempts leave it unchanged. Retries always build from its original ledger entries.
 *
 * Reads `group` and returns a NEW derived handle (`newGroup`); it never advances
 * `group`. The caller MUST adopt `newGroup` — never reuse `group` — before the next
 * commit: two commits from the same source handle both frame at its epoch and diverge.
 * The mutex only serializes concurrent calls against one handle; it does not make a
 * second commit from a superseded handle safe.
 */
export async function commitInvite({
  now,
  group,
  keyPackage: keyPackageInput,
  invite,
  ...options
}: CommitInviteParams): Promise<CommitInviteResult> {
  const keyPackage = decodePublicPackage(keyPackageInput)
  return mutexFor(group).run(async () => {
    if (invite.groupID !== group.groupID) {
      throw new Error(`commitInvite: invite is for group ${invite.groupID}, not ${group.groupID}`)
    }

    const enacted = entriesAddedByInvite(group, invite)

    const expectedDID = normalizeDID(invite.recipientDID)
    if (group.anchor.controller == null) {
      let grantedTo: string | null = null
      for (const token of enacted) {
        const verified = await verifyLedgerEntry({
          token,
          crypto: group.crypto,
          yield: options.yield,
        })
        if (verified?.entry.type === ROLE_ENTRY_TYPE && verified.entry.groupID === group.groupID) {
          grantedTo = verified.entry.subject
        }
      }
      if (grantedTo == null) {
        throw new Error(
          `commitInvite: the invite enacts no ${ROLE_ENTRY_TYPE} entry for this group`,
        )
      }
      if (normalizeDID(grantedTo) !== expectedDID) {
        throw new InviteRecipientMismatchError({
          groupID: group.groupID,
          expectedDID,
          actualDID: normalizeDID(grantedTo),
        })
      }
    }

    // `credentialType !== basic` does not narrow on its own: CredentialCustom.credentialType is a
    // bare `number`, so the compiler cannot rule it out. ts-mls's own guard can.
    //
    // The exported `didFromCredential` collapses absent identities to null. This inlined variant
    // distinguishes non-basic credentials from malformed JSON for its error messages.
    // DID normalisation must agree with the helper, or receivers reject the authored commit.
    const credential = keyPackage.leafNode.credential
    if (
      !isDefaultCredential(credential) ||
      credential.credentialType !== defaultCredentialTypes.basic
    ) {
      throw new Error(
        'commitInvite: the key package carries a non-basic credential, which names no DID to bind',
      )
    }
    const recipientID = parseMLSCredentialIdentity(credential.identity).id
    if (recipientID === '') throw new Error('commitInvite: the recipient credential names no DID')
    const actualDID = normalizeDID(recipientID)
    if (actualDID !== expectedDID) {
      throw new InviteRecipientMismatchError({
        groupID: group.groupID,
        expectedDID,
        actualDID,
      })
    }

    const addProposal: DefaultProposal = {
      proposalType: defaultProposalTypes.add,
      add: { keyPackage },
    }
    // A lifecycle group re-admitting a device replaces the leaf it still holds for that DID.
    const stale =
      group.anchor.controller == null
        ? undefined
        : staleLeafIndex(group.state.ratchetTree, keyPackage.leafNode)
    const result = await commitWithEntries({
      yield: options.yield,
      now,
      group,
      extraProposals:
        stale == null
          ? [addProposal]
          : [
              { proposalType: defaultProposalTypes.remove, remove: { removed: stale } },
              addProposal,
            ],
      enacted,
      ratchetTreeExtension: true,
    })

    const newGroup = await deriveGroup(group, result.newState, options)

    if (result.welcome == null) {
      throw new Error('commitInvite: expected a Welcome message for the add proposal')
    }
    // Preservation may append a clock after the invite was prepared.
    await newGroup.applyLedgerEntries(result.enacted, options)
    const commitMessage = encode(mlsMessageEncoder, result.commit)
    const welcomeMessage = encode(mlsMessageEncoder, result.welcome)
    invite.ledgerEntries = newGroup.ledgerTokens
    return {
      invite,
      commitMessage,
      welcomeMessage,
      newGroup,
      epoch: newGroup.epoch,
    }
  })
}
