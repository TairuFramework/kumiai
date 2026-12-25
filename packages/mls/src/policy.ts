import { normalizeDID } from '@kokuin/token'
import { decodeHubStatement, encodeSignedHubStatement, HubChainErrors } from '@kumiai/hub-chain'
import { equalBytes } from '@sozai/bytes'
import { CodedError } from '@sozai/error'

import {
  decodeGroupAnchor,
  GROUP_ANCHOR_EXTENSION_TYPE,
  LEDGER_HEAD_EXTENSION_TYPE,
  RESERVED_EXTENSION_TYPE,
} from './anchor.js'
import { didFromCredential } from './engine/credential.js'
import {
  decodeHubControllerChain,
  HUB_CONTROLLER_EXTENSION_TYPE,
  verifyHubControllerChain,
} from './hub-controller.js'
import type { DeviceOp } from './registry.js'
import type { EnactedRemoval } from './removal-entry.js'
import type { RosterState } from './roster.js'
import type { GroupExtension, IncomingChange, IncomingProposal } from './types.js'

export type CommitPolicyContext = {
  epoch: bigint
  baseRoster: RosterState
  candidateRoster: RosterState
  didOfLeaf: (leafIndex: number) => string | undefined
  controllerOf: (did: string) => string | undefined
  currentExtensions: Array<GroupExtension>
  expectedHeadExtensionData: Uint8Array
  commitEnactsEntries: boolean
  enactedDeviceEntries: ReadonlyArray<{ subject: string; op: DeviceOp }>
  enactsOnlyDeviceEntries: boolean
  externalCommitDID?: string
  creatorDID?: string
  removedDIDs: ReadonlySet<string>
  enactedRemovals: ReadonlyArray<EnactedRemoval>
}

export function isAdminLeaf(context: CommitPolicyContext, leafIndex: number | undefined): boolean {
  if (leafIndex === undefined) {
    return false
  }
  const did = context.didOfLeaf(leafIndex)
  if (did === undefined) {
    return false
  }
  const normalized = normalizeDID(did)
  const authority = context.controllerOf(normalized) ?? normalized
  return context.baseRoster.roles.get(authority) === 'admin'
}

export function evaluateGroupContextExtensions(
  extensions: Array<GroupExtension>,
  context: CommitPolicyContext,
): 'accept' | 'reject' {
  const previousIndex = context.currentExtensions.findIndex(
    (ext) => ext.type === HUB_CONTROLLER_EXTENSION_TYPE,
  )
  const nextIndex = extensions.findIndex((ext) => ext.type === HUB_CONTROLLER_EXTENSION_TYPE)
  if (extensions.filter((ext) => ext.type === HUB_CONTROLLER_EXTENSION_TYPE).length > 1)
    return 'reject'
  const previous = context.currentExtensions[previousIndex]
  const next = extensions[nextIndex]
  if (previous != null && next == null) return 'reject'
  if (next != null) {
    if (previous == null ? nextIndex !== extensions.length - 1 : nextIndex !== previousIndex)
      return 'reject'
    if (previous == null || !equalBytes(previous.data, next.data)) {
      const anchorData = context.currentExtensions.find(
        (ext) => ext.type === GROUP_ANCHOR_EXTENSION_TYPE,
      )?.data
      const anchor = anchorData == null ? null : decodeGroupAnchor(anchorData)
      if (anchor?.hubInitialController == null) return 'reject'
      try {
        const before = previous == null ? [] : decodeHubControllerChain(previous.data)
        const after = decodeHubControllerChain(next.data)
        if (after.length !== before.length + 1) return 'reject'
        for (const [i, entry] of before.entries()) {
          const candidate = after[i]
          if (
            candidate == null ||
            !equalBytes(encodeSignedHubStatement(entry), encodeSignedHubStatement(candidate))
          )
            return 'reject'
        }
        verifyHubControllerChain({ anchor, entries: after })
        const last = after.at(-1)
        if (last == null) return 'reject'
        const statement = decodeHubStatement(last.statement)
        if (statement.kind !== 'controllerHandover' || BigInt(statement.epoch) !== context.epoch)
          return 'reject'
      } catch (error) {
        if (HubChainErrors.isDirect(error, 'HUB_STATEMENT_INVALID')) return 'reject'
        throw error
      }
    }
  }
  const expected = context.currentExtensions
    .filter((ext) => ext.type !== HUB_CONTROLLER_EXTENSION_TYPE)
    .map((ext) => {
      return ext.type === LEDGER_HEAD_EXTENSION_TYPE
        ? {
            type: LEDGER_HEAD_EXTENSION_TYPE,
            data: context.expectedHeadExtensionData,
          }
        : ext
    })
  const withoutController = extensions.filter((ext) => ext.type !== HUB_CONTROLLER_EXTENSION_TYPE)
  let candidate = withoutController
  const reservedAlreadyInstalled = expected.some((ext) => ext.type === RESERVED_EXTENSION_TYPE)
  const anchorData = expected.find((ext) => ext.type === GROUP_ANCHOR_EXTENSION_TYPE)?.data
  const lifecycle =
    anchorData instanceof Uint8Array && decodeGroupAnchor(anchorData)?.controller != null
  if (!lifecycle && !reservedAlreadyInstalled && withoutController.length === expected.length + 1) {
    const reservedIndex = withoutController.findIndex((ext) => {
      return (
        ext.type === RESERVED_EXTENSION_TYPE &&
        ext.data instanceof Uint8Array &&
        ext.data.length === 0
      )
    })
    if (reservedIndex !== -1) {
      candidate = withoutController
        .slice(0, reservedIndex)
        .concat(withoutController.slice(reservedIndex + 1))
    }
  }
  if (candidate.length !== expected.length) return 'reject'
  for (let i = 0; i < expected.length; i++) {
    const got = candidate[i]
    const want = expected[i]
    if (got === undefined || want === undefined) return 'reject'
    if (got.type !== want.type) return 'reject'
    if (
      !(got.data instanceof Uint8Array) ||
      !(want.data instanceof Uint8Array) ||
      !equalBytes(got.data, want.data)
    ) {
      return 'reject'
    }
  }
  return 'accept'
}

export type ChangesHubControllerParams = {
  current: Array<GroupExtension>
  next: Array<GroupExtension>
}

export function changesHubController({ current, next }: ChangesHubControllerParams): boolean {
  const before = current.filter((ext) => ext.type === HUB_CONTROLLER_EXTENSION_TYPE)
  const after = next.filter((ext) => ext.type === HUB_CONTROLLER_EXTENSION_TYPE)
  return (
    before.length !== after.length ||
    before.some((ext, i) => {
      const candidate = after[i]
      return candidate == null || !equalBytes(ext.data, candidate.data)
    })
  )
}

type EvaluateProposalParams = {
  proposal: IncomingProposal
  effectiveSender: number | undefined
  context: CommitPolicyContext
}

function evaluateProposal({
  proposal,
  effectiveSender,
  context,
}: EvaluateProposalParams): 'accept' | 'reject' {
  switch (proposal.kind) {
    case 'add': {
      const addedDID = didFromCredential({ credentialType: 1, identity: proposal.identity })
      if (addedDID === null) {
        return 'reject'
      }
      if (isAdminLeaf(context, effectiveSender) && context.candidateRoster.roles.has(addedDID)) {
        return 'accept'
      }
      const addedNorm = normalizeDID(addedDID)
      return context.enactedDeviceEntries.some((e) => e.op === 'add' && e.subject === addedNorm)
        ? 'accept'
        : 'reject'
    }
    case 'psk':
    case 'reinit':
      return isAdminLeaf(context, effectiveSender) ? 'accept' : 'reject'
    case 'remove': {
      const removedDID = context.didOfLeaf(proposal.removed)
      if (
        removedDID !== undefined &&
        context.candidateRoster.roles.get(normalizeDID(removedDID)) === 'admin'
      ) {
        return 'reject'
      }
      if (isAdminLeaf(context, effectiveSender)) {
        return 'accept'
      }
      if (effectiveSender !== undefined && proposal.removed === effectiveSender) {
        return 'accept'
      }
      return removedDID !== undefined &&
        context.enactedDeviceEntries.some(
          (e) => e.op === 'revoke' && e.subject === normalizeDID(removedDID),
        )
        ? 'accept'
        : 'reject'
    }
    case 'update':
      return 'accept'
    case 'groupContextExtensions':
      return isAdminLeaf(context, effectiveSender) || context.enactsOnlyDeviceEntries
        ? evaluateGroupContextExtensions(proposal.extensions, context)
        : 'reject'
    default:
      return 'reject'
  }
}

function evaluateExternalCommit(
  proposals: Array<IncomingProposal>,
  context: CommitPolicyContext,
): 'accept' | 'reject' {
  const did = context.externalCommitDID
  if (did === undefined || !context.baseRoster.roles.has(normalizeDID(did))) {
    return 'reject'
  }
  if (proposals.length !== 2) {
    return 'reject'
  }
  let sawExternalInit = false
  let removeTarget: number | undefined
  for (const proposal of proposals) {
    if (proposal.kind === 'externalInit') {
      sawExternalInit = true
    } else if (proposal.kind === 'remove') {
      removeTarget = proposal.removed
    } else {
      return 'reject'
    }
  }
  if (!sawExternalInit || removeTarget === undefined) {
    return 'reject'
  }
  return context.didOfLeaf(removeTarget) === did ? 'accept' : 'reject'
}

export type DefaultCommitPolicyParams = {
  incoming: IncomingChange
  context: CommitPolicyContext
}

export function defaultCommitPolicy({
  incoming,
  context,
}: DefaultCommitPolicyParams): 'accept' | 'reject' {
  if (incoming.kind === 'proposal') {
    const proposal = incoming.proposal
    return evaluateProposal({
      proposal,
      effectiveSender: proposal.sender.kind === 'member' ? proposal.sender.leafIndex : undefined,
      context,
    })
  }

  const { proposals, committer } = incoming
  const senderLeafIndex = committer?.kind === 'member' ? committer.leafIndex : undefined
  if (
    context.commitEnactsEntries &&
    !proposals.some((proposal) => proposal.kind === 'groupContextExtensions')
  ) {
    return 'reject'
  }
  if (proposals.length === 0) {
    return 'accept'
  }
  if (proposals.some((proposal) => proposal.kind === 'externalInit')) {
    return evaluateExternalCommit(proposals, context)
  }
  for (const proposal of proposals) {
    const proposalSender = proposal.sender.kind === 'member' ? proposal.sender.leafIndex : undefined
    const effectiveSender = proposalSender ?? senderLeafIndex
    if (evaluateProposal({ proposal, effectiveSender, context }) === 'reject') {
      return 'reject'
    }
  }
  return 'accept'
}

export type CheckCreatorManagedChangeParams = {
  incoming: IncomingChange
  context: CommitPolicyContext
}

export function checkCreatorManagedChange({
  incoming,
  context,
}: CheckCreatorManagedChangeParams): 'accept' | 'reject' {
  if (context.creatorDID == null) return 'accept'
  const creator = normalizeDID(context.creatorDID)
  const { enactedRemovals, removedDIDs } = context
  const memberAt = (leafIndex: number | undefined): string | undefined => {
    const did = leafIndex == null ? undefined : context.didOfLeaf(leafIndex)
    return did == null ? undefined : normalizeDID(did)
  }
  const proposals = incoming.kind === 'commit' ? incoming.proposals : [incoming.proposal]

  if (proposals.some(({ kind }) => kind === 'externalInit')) {
    const joiner =
      context.externalCommitDID == null ? undefined : normalizeDID(context.externalCommitDID)
    const replaced = proposals.filter((proposal) => proposal.kind === 'remove')
    return incoming.kind === 'commit' &&
      joiner != null &&
      !removedDIDs.has(joiner) &&
      enactedRemovals.length === 0 &&
      proposals.length === 2 &&
      replaced.length === 1 &&
      memberAt(replaced[0]?.removed) === joiner
      ? 'accept'
      : 'reject'
  }

  const committer =
    incoming.kind === 'commit' && incoming.committer?.kind === 'member'
      ? incoming.committer.leafIndex
      : undefined
  let notedRemovals = 0
  for (const proposal of proposals) {
    const sender = memberAt(
      proposal.sender.kind === 'member' ? proposal.sender.leafIndex : committer,
    )
    switch (proposal.kind) {
      case 'add': {
        const added = didFromCredential({ credentialType: 1, identity: proposal.identity })
        if (sender !== creator || added == null) return 'reject'
        const subject = normalizeDID(added)
        if (removedDIDs.has(subject) || enactedRemovals.some((note) => note.subject === subject))
          return 'reject'
        break
      }
      case 'psk':
      case 'reinit':
        if (sender !== creator) return 'reject'
        break
      case 'groupContextExtensions':
        if (
          sender !== creator &&
          changesHubController({ current: context.currentExtensions, next: proposal.extensions })
        )
          return 'reject'
        break
      case 'remove': {
        const subject = memberAt(proposal.removed)
        if (sender == null || subject == null || subject === creator) return 'reject'
        if (sender === creator || sender === subject) break
        const notes = enactedRemovals.filter(
          (note) => note.subject === subject && note.issuer === sender,
        )
        if (
          incoming.kind !== 'commit' ||
          context.baseRoster.roles.get(sender) !== 'admin' ||
          notes.length !== 1
        )
          return 'reject'
        notedRemovals++
        break
      }
      case 'update':
      case 'externalInit':
      case 'other':
        break
    }
  }
  return notedRemovals === enactedRemovals.length ? 'accept' : 'reject'
}

export function creatorManagedRefusal(): Error {
  return new Error('the change breaks a rule of a group managed by its creator')
}

export class MissingLedgerEntriesError extends CodedError {
  #ids: Array<string>

  constructor(ids: Array<string>) {
    super(
      HubChainErrors.params('LEDGER_ENTRIES_MISSING', {
        message: `ledger entries could not be resolved: ${ids.join(', ')}`,
      }),
    )
    this.name = 'MissingLedgerEntriesError'
    this.#ids = ids
  }

  get ids(): Array<string> {
    return this.#ids
  }
}
