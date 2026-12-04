import { normalizeDID } from '@kokuin/token'
import { equalBytes } from '@sozai/bytes'

import {
  decodeGroupAnchor,
  GROUP_ANCHOR_EXTENSION_TYPE,
  LEDGER_HEAD_EXTENSION_TYPE,
  RESERVED_EXTENSION_TYPE,
} from './anchor.js'
import { didFromCredential } from './engine/credential.js'
import type { DeviceOp } from './registry.js'
import type { RosterState } from './roster.js'
import type { GroupExtension, IncomingChange, IncomingProposal } from './types.js'

export type CommitPolicyContext = {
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
}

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
  extensions: Array<GroupExtension>,
  context: CommitPolicyContext,
): 'accept' | 'reject' {
  const expected = context.currentExtensions.map((ext) => {
    return ext.type === LEDGER_HEAD_EXTENSION_TYPE
      ? {
          type: LEDGER_HEAD_EXTENSION_TYPE,
          data: context.expectedHeadExtensionData,
        }
      : ext
  })
  let candidate = extensions
  const reservedAlreadyInstalled = expected.some((ext) => ext.type === RESERVED_EXTENSION_TYPE)
  const anchorData = expected.find((ext) => ext.type === GROUP_ANCHOR_EXTENSION_TYPE)?.data
  const lifecycle =
    anchorData instanceof Uint8Array && decodeGroupAnchor(anchorData)?.controller != null
  if (!lifecycle && !reservedAlreadyInstalled && extensions.length === expected.length + 1) {
    const reservedIndex = extensions.findIndex((ext) => {
      return (
        ext.type === RESERVED_EXTENSION_TYPE &&
        ext.data instanceof Uint8Array &&
        ext.data.length === 0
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
      if (isAdmin(context, effectiveSender) && context.candidateRoster.roles.has(addedDID)) {
        return 'accept'
      }
      const addedNorm = normalizeDID(addedDID)
      return context.enactedDeviceEntries.some((e) => e.op === 'add' && e.subject === addedNorm)
        ? 'accept'
        : 'reject'
    }
    case 'psk':
    case 'reinit':
      return isAdmin(context, effectiveSender) ? 'accept' : 'reject'
    case 'remove': {
      const removedDID = context.didOfLeaf(proposal.removed)
      if (
        removedDID !== undefined &&
        context.candidateRoster.roles.get(normalizeDID(removedDID)) === 'admin'
      ) {
        return 'reject'
      }
      if (isAdmin(context, effectiveSender)) {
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
      return isAdmin(context, effectiveSender) || context.enactsOnlyDeviceEntries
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
