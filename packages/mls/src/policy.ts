import { normalizeDID } from '@kokuin/token'
import { equalBytes } from '@sozai/bytes'
import type {
  GroupContextExtension,
  IncomingMessageAction,
  Proposal,
  ProposalWithSender,
} from 'ts-mls'
import { defaultProposalTypes, isDefaultProposal } from 'ts-mls'

import {
  decodeGroupAnchor,
  GROUP_ANCHOR_EXTENSION_TYPE,
  LEDGER_HEAD_EXTENSION_TYPE,
  RESERVED_EXTENSION_TYPE,
} from './anchor.js'
import { didFromCredential } from './credential.js'
import type { DeviceOp } from './registry.js'
import type { RosterState } from './roster.js'

export type CommitPolicyContext = {
  baseRoster: RosterState
  candidateRoster: RosterState
  didOfLeaf: (leafIndex: number) => string | undefined
  controllerOf: (did: string) => string | undefined
  currentExtensions: Array<GroupContextExtension>
  expectedHeadExtensionData: Uint8Array
  commitEnactsEntries: boolean
  enactedDeviceEntries: ReadonlyArray<{ subject: string; op: DeviceOp }>
  enactsOnlyDeviceEntries: boolean
  externalCommitDID?: string
}

type IncomingMessage =
  | { kind: 'commit'; senderLeafIndex: number | undefined; proposals: Array<ProposalWithSender> }
  | { kind: 'proposal'; proposal: ProposalWithSender }

function isAdmin(context: CommitPolicyContext, leafIndex: number | undefined): boolean {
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
  extensions: Array<{ extensionType: number; extensionData: unknown }>,
  context: CommitPolicyContext,
): IncomingMessageAction {
  const expected = context.currentExtensions.map((ext) =>
    ext.extensionType === LEDGER_HEAD_EXTENSION_TYPE
      ? {
          extensionType: LEDGER_HEAD_EXTENSION_TYPE,
          extensionData: context.expectedHeadExtensionData,
        }
      : ext,
  )
  let candidate = extensions
  const reservedAlreadyInstalled = expected.some(
    (ext) => ext.extensionType === RESERVED_EXTENSION_TYPE,
  )
  const anchorData = expected.find(
    (ext) => ext.extensionType === GROUP_ANCHOR_EXTENSION_TYPE,
  )?.extensionData
  const lifecycle =
    anchorData instanceof Uint8Array && decodeGroupAnchor(anchorData)?.controller != null
  if (!lifecycle && !reservedAlreadyInstalled && extensions.length === expected.length + 1) {
    const reservedIndex = extensions.findIndex((ext) => {
      return (
        ext.extensionType === RESERVED_EXTENSION_TYPE &&
        ext.extensionData instanceof Uint8Array &&
        ext.extensionData.length === 0
      )
    })
    if (reservedIndex !== -1) {
      candidate = extensions.slice(0, reservedIndex).concat(extensions.slice(reservedIndex + 1))
    }
  }
  if (candidate.length !== expected.length) return 'reject'
  for (let i = 0; i < expected.length; i++) {
    const got = candidate[i]
    const want = expected[i]
    if (got === undefined || want === undefined) return 'reject'
    if (got.extensionType !== want.extensionType) return 'reject'
    if (
      !(got.extensionData instanceof Uint8Array) ||
      !(want.extensionData instanceof Uint8Array) ||
      !equalBytes(got.extensionData, want.extensionData)
    ) {
      return 'reject'
    }
  }
  return 'accept'
}

function evaluateProposal(
  proposal: Proposal,
  effectiveSender: number | undefined,
  context: CommitPolicyContext,
): IncomingMessageAction {
  if (!isDefaultProposal(proposal)) {
    return 'reject'
  }
  switch (proposal.proposalType) {
    case defaultProposalTypes.add: {
      const addedDID = didFromCredential(proposal.add.keyPackage.leafNode.credential)
      if (addedDID === null) {
        return 'reject'
      }
      if (isAdmin(context, effectiveSender) && context.candidateRoster.roles.has(addedDID)) {
        return 'accept'
      }
      const addedNorm = normalizeDID(addedDID)
      return context.enactedDeviceEntries.some((e) => e.op === 'add' && e.subject === addedNorm)
        ? 'accept'
        : 'reject'
    }
    case defaultProposalTypes.psk:
    case defaultProposalTypes.reinit:
      return isAdmin(context, effectiveSender) ? 'accept' : 'reject'
    case defaultProposalTypes.remove: {
      const removedDID = context.didOfLeaf(proposal.remove.removed)
      if (
        removedDID !== undefined &&
        context.candidateRoster.roles.get(normalizeDID(removedDID)) === 'admin'
      ) {
        return 'reject'
      }
      if (isAdmin(context, effectiveSender)) {
        return 'accept'
      }
      if (effectiveSender !== undefined && proposal.remove.removed === effectiveSender) {
        return 'accept'
      }
      return removedDID !== undefined &&
        context.enactedDeviceEntries.some(
          (e) => e.op === 'revoke' && e.subject === normalizeDID(removedDID),
        )
        ? 'accept'
        : 'reject'
    }
    case defaultProposalTypes.update:
      return 'accept'
    case defaultProposalTypes.group_context_extensions:
      return isAdmin(context, effectiveSender) || context.enactsOnlyDeviceEntries
        ? evaluateGroupContextExtensions(proposal.groupContextExtensions.extensions, context)
        : 'reject'
    default:
      return 'reject'
  }
}

function evaluateExternalCommit(
  proposals: Array<ProposalWithSender>,
  context: CommitPolicyContext,
): IncomingMessageAction {
  const did = context.externalCommitDID
  if (did === undefined || !context.baseRoster.roles.has(normalizeDID(did))) {
    return 'reject'
  }
  if (proposals.length !== 2) {
    return 'reject'
  }
  let sawExternalInit = false
  let removeTarget: number | undefined
  for (const { proposal } of proposals) {
    if (!isDefaultProposal(proposal)) {
      return 'reject'
    }
    if (proposal.proposalType === defaultProposalTypes.external_init) {
      sawExternalInit = true
    } else if (proposal.proposalType === defaultProposalTypes.remove) {
      removeTarget = proposal.remove.removed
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
  incoming: IncomingMessage
  context: CommitPolicyContext
}

export function defaultCommitPolicy({
  incoming,
  context,
}: DefaultCommitPolicyParams): IncomingMessageAction {
  if (incoming.kind === 'proposal') {
    const { proposal, senderLeafIndex } = incoming.proposal
    return evaluateProposal(proposal, senderLeafIndex, context)
  }

  const { proposals, senderLeafIndex } = incoming
  if (
    context.commitEnactsEntries &&
    !proposals.some(
      ({ proposal }) => proposal.proposalType === defaultProposalTypes.group_context_extensions,
    )
  ) {
    return 'reject'
  }
  if (proposals.length === 0) {
    return 'accept'
  }
  if (
    proposals.some(({ proposal }) => proposal.proposalType === defaultProposalTypes.external_init)
  ) {
    return evaluateExternalCommit(proposals, context)
  }
  for (const { proposal, senderLeafIndex: proposalSender } of proposals) {
    const effectiveSender = proposalSender ?? senderLeafIndex
    if (evaluateProposal(proposal, effectiveSender, context) === 'reject') {
      return 'reject'
    }
  }
  return 'accept'
}

export class MissingLedgerEntriesError extends Error {
  #ids: Array<string>

  constructor(ids: Array<string>) {
    super(`ledger entries could not be resolved: ${ids.join(', ')}`)
    this.name = 'MissingLedgerEntriesError'
    this.#ids = ids
  }

  get ids(): Array<string> {
    return this.#ids
  }
}
