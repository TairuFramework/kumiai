import { decodeMultibase, encodeMultibase, normalizeDID } from '@kokuin/token'

import { type GroupMember, parseMLSCredentialIdentity } from './credential.js'
import type { IncomingFacts } from './engine/incoming.js'
import { LeaveEntryError } from './errors.js'
import type { FoldInput } from './fold.js'
import type { GroupHandle } from './group-handle.js'
import { assertHeadMatches, computeHead, type LedgerHead, readLedgerHead } from './head.js'
import type { AuthorityIdentity } from './identity.js'
import { signLedgerEntry, type VerifiedLedgerEntry } from './ledger.js'
import { DEVICE_ENTRY_TYPE, type DeviceRegistry } from './registry.js'
import type { YieldOptions } from './types.js'

export {
  type RemoveLeavingLeavesParams,
  type RemoveLeavingLeavesResult,
  type RequestLeaveParams,
  removeLeavingLeaves,
  requestLeave,
} from './group-lifecycle.js'

export type LeaveValue = { op: 'leave' } | { op: 'left'; leave: string }
export type LeaveRecord = { did: string; closed: boolean }

export function assertLeaveHistory(group: GroupHandle): LedgerHead {
  if (group.anchor.controller == null) throw new LeaveEntryError('controller-required')
  const head = readLedgerHead(group)
  if (head == null) throw new LeaveEntryError('malformed')
  assertHeadMatches({
    expected: head.head,
    actual: computeHead({
      groupID: group.groupID,
      entryIDs: group.ledger.map(({ entryID }) => entryID),
    }),
  })
  return head
}

export function isLeaveValue(value: unknown): value is LeaveValue {
  if (value == null || typeof value !== 'object') return false
  const v = value as Record<string, unknown>
  if (v.op === 'leave') return Object.keys(v).length === 1
  if (v.op !== 'left' || Object.keys(v).length !== 2 || typeof v.leave !== 'string') return false
  try {
    const bytes = decodeMultibase(v.leave)
    return (
      bytes.length === 34 &&
      bytes[0] === 0x12 &&
      bytes[1] === 0x20 &&
      encodeMultibase(bytes) === v.leave
    )
  } catch {
    return false
  }
}

export type ApplyLeaveEntryParams = {
  registry: DeviceRegistry
  controller: string
  verified: VerifiedLedgerEntry<LeaveValue>
  entryID: string
}

export function applyLeaveEntry({
  registry,
  verified,
  entryID,
}: ApplyLeaveEntryParams): DeviceRegistry {
  const { entry, issuer } = verified
  if (!isLeaveValue(entry.value)) throw new LeaveEntryError('malformed')
  const did = normalizeDID(entry.subject)
  const leaves = new Map(registry.leaves)
  if (entry.value.op === 'leave') {
    if (normalizeDID(issuer) !== did) throw new LeaveEntryError('subject-mismatch')
    if (leaves.has(entryID)) return registry
    if ([...leaves.values()].some((record) => record.did === did && !record.closed))
      throw new LeaveEntryError('already-leaving')
    leaves.set(entryID, { did, closed: false })
  } else {
    const record = leaves.get(entry.value.leave)
    if (record == null) throw new LeaveEntryError('unknown-leave')
    if (record.did !== did) throw new LeaveEntryError('subject-mismatch')
    if (record.closed) throw new LeaveEntryError('closed-leave')
    leaves.set(entry.value.leave, { did, closed: true })
  }
  return { ...registry, leaves }
}

export type LeavingOfParams = { registry: DeviceRegistry; members: Array<GroupMember> }

export function leavingOf({ registry, members }: LeavingOfParams): Array<string> {
  const present = new Set(members.map(({ id }) => normalizeDID(id)))
  return [
    ...new Set(
      [...registry.leaves.values()]
        .filter(({ did, closed }) => !closed && present.has(did))
        .map(({ did }) => did),
    ),
  ].sort()
}

export type LeaveCommitParams = {
  group: GroupHandle
  entries: Array<FoldInput>
  change: Extract<IncomingFacts, { kind: 'commit' }>
}

export function missingLeaveClosures({
  group,
  entries,
  change,
}: LeaveCommitParams): Array<[string, LeaveRecord]> {
  if (group.anchor.controller == null) return []
  const members = group.listMembers()
  const changed = new Set<string>()
  const external = change.proposals.some((proposal) => proposal.kind === 'externalInit')
  for (const proposal of change.proposals) {
    if (proposal.kind === 'remove') {
      const member = members.find(({ leafIndex }) => leafIndex === proposal.removed)
      if (member != null) changed.add(normalizeDID(member.id))
    } else if (proposal.kind === 'add' && proposal.leaf.identity != null) {
      changed.add(normalizeDID(parseMLSCredentialIdentity(proposal.leaf.identity).id))
    }
  }
  const committerIndex =
    change.committer?.kind === 'member' ? change.committer.leafIndex : undefined
  const committer = members.find(({ leafIndex }) => leafIndex === committerIndex)
  const bound =
    committer?.controller != null &&
    normalizeDID(committer.controller) === normalizeDID(group.anchor.controller)
  const seen = new Set(group.ledger.map(({ entryID }) => entryID))
  let registry = group.registry
  for (const { verified, entryID } of entries) {
    const { entry, issuer } = verified
    if (entry.type !== DEVICE_ENTRY_TYPE) continue
    const value = entry.value as LeaveValue
    if (value?.op !== 'leave' && value?.op !== 'left') continue
    if (value.op === 'leave' && seen.has(entryID)) continue
    seen.add(entryID)
    if (
      external ||
      !bound ||
      committer == null ||
      normalizeDID(issuer) !== normalizeDID(committer.id)
    )
      throw new LeaveEntryError('issuer-unbound')
    if (value.op === 'leave' && changed.has(normalizeDID(entry.subject)))
      throw new LeaveEntryError('transition-mismatch')
    if (value.op === 'left' && !changed.has(normalizeDID(entry.subject)))
      throw new LeaveEntryError('transition-mismatch')
    registry = applyLeaveEntry({
      registry,
      controller: group.anchor.controller,
      verified: { ...verified, entry: { ...entry, value } },
      entryID,
    })
  }
  return external
    ? []
    : [...registry.leaves].filter(([, record]) => !record.closed && changed.has(record.did))
}

export type ClosingLeaveEntriesParams = LeaveCommitParams &
  YieldOptions & { identity: AuthorityIdentity }

export async function closingLeaveEntries(
  params: ClosingLeaveEntriesParams,
): Promise<Array<string>> {
  const entries: Array<string> = []
  for (const [leave, { did }] of missingLeaveClosures(params)) {
    entries.push(
      await signLedgerEntry({
        identity: params.identity,
        yield: params.yield,
        entry: {
          type: DEVICE_ENTRY_TYPE,
          groupID: params.group.groupID,
          subject: did,
          value: { op: 'left', leave },
        },
      }),
    )
  }
  return entries
}
