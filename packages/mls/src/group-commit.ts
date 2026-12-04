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
  type KeyPackage,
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
import { assertNoPendingLeafProposals } from './pending-proposals.js'
import { authority, controllerOf, DEVICE_ENTRY_TYPE, type DeviceValue } from './registry.js'
import { type GroupPermission, ROLE_ENTRY_TYPE } from './roster.js'
import { staleLeafIndex } from './stale-leaf.js'
import type { Invite, YieldOptions } from './types.js'

export type InviteRecipientMismatchErrorParams = {
  groupID: string
  expectedDID: string
  actualDID: string
}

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

  get expectedDID(): string {
    return this.#expectedDID
  }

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

const INVITE_ENTRIES = new WeakMap<Invite, ReadonlyArray<string>>()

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

function extensionsWithHead(
  group: GroupHandle,
  entryIDs: Array<string>,
): Array<GroupContextExtension> {
  const current = readLedgerHead(group)
  if (current == null) {
    throw new Error('group has no ledger head extension; it cannot enact ledger entries')
  }
  const next = buildLedgerHeadExtension(extendHead({ head: current.head, entryIDs }))
  return group.state.groupContext.extensions.map((ext) =>
    ext.extensionType === LEDGER_HEAD_EXTENSION_TYPE ? next : ext,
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
  pendingProposals?: UnappliedProposals
  enacted: Array<string>
  ratchetTreeExtension?: boolean
  requireAdmin?: boolean
  commitState?: ClientState
  now?: Now
}

export async function commitWithEntries(
  params: CommitWithEntriesParams,
): Promise<Awaited<ReturnType<typeof createCommit>> & { enacted: Array<string> }> {
  const { group, extraProposals } = params
  assertNoPendingLeafProposals(group.state.unappliedProposals)
  assertNoPendingLeafProposals(params.commitState?.unappliedProposals ?? {})
  assertNoPendingLeafProposals(params.pendingProposals ?? {})
  const enacted = [...params.enacted]
  if (group.anchor.controller != null && group.findMemberLeafIndex(group.credential.id) == null) {
    throw new Error('the committer must hold a leaf')
  }
  const ratchetTreeExtension = params.ratchetTreeExtension ?? false
  const requireAdmin = params.requireAdmin ?? true
  if (
    requireAdmin &&
    group.anchor.controller == null &&
    group.roster.roles.get(authority({ registry: group.registry, issuer: group.credential.id })) !==
      'admin'
  ) {
    throw new Error('the committer must be an admin in the group roster')
  }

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
    candidateTree: tree,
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
    await gate.check(incoming)
  } catch (cause) {
    if (params.pendingProposals == null) throw cause
    const error = new CommitRejectedError({
      proposals: incoming.proposals,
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
  commitMessage: Uint8Array
  newGroup: GroupHandle
  epoch: bigint
}

export type CommitLedgerEntriesParams = YieldOptions & {
  group: GroupHandle
  tokens: Array<string>
}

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
  invite: Invite
  commitMessage: Uint8Array
  welcomeMessage: Uint8Array
  newGroup: GroupHandle
  epoch: bigint
}

export type CommitInviteParams = YieldOptions & {
  now: Now
  group: GroupHandle
  keyPackage: KeyPackage
  invite: Invite
}

export async function commitInvite({
  now,
  group,
  keyPackage,
  invite,
  ...options
}: CommitInviteParams): Promise<CommitInviteResult> {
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
