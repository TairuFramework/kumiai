import { blake3B64U } from '@kokuin/crypto'
import { normalizeDID } from '@kokuin/token'
import type { DeviceWriteResult, GroupHandle } from '@kumiai/mls'
import {
  commitInvite,
  commitLedgerEntries,
  createControllerHeadCache,
  createInvite,
  DEVICE_ENTRY_TYPE,
  encodeGroupAnchor,
  HUB_ENTRY_TYPE,
  isGroupCreator,
  isLeaveValue,
  ledgerEntryDigest,
  MLSErrors,
  parseMLSCredentialIdentity,
  readKeyPackageInfo,
  renewLeaf,
  resolveControllerHead,
  restoreGroupState,
  serializeGroupState,
} from '@kumiai/mls'
import { withRotationSigner } from '@kumiai/mls-rpc'
import type {
  CommitCatchUp,
  CommitDriverPeer,
  CommitJournal,
  GroupPeer,
  LaneResult,
  LaneResultHandlers,
  PendingCommit,
  RecoveryDriverPeer,
} from '@kumiai/rpc'
import { commitThroughPeer, PeerErrors, recoverThroughPeer } from '@kumiai/rpc'
import { createMutex, getBackoffDelay, raceSignal } from '@sozai/async'
import { equalBytes } from '@sozai/bytes'
import { toB64U } from '@sozai/codec'
import { hasCategory } from '@sozai/error'
import { EventEmitter, type EventsSource } from '@sozai/event'

import { createDeviceCommitJournal } from './commit-journal.js'
import {
  type DeviceRenewal,
  decodeCommitRecord,
  encodeCommitRecord,
  isSameBinding,
} from './commit-record.js'
import { createControllerLifecycle } from './controller-lifecycle.js'
import type {
  ApplyResetParams,
  AttestTimeParams,
  CreateDeviceParams,
  DeviceCommitBuildParams,
  DeviceCommitParams,
  DeviceCommitResult,
  DeviceLedgerCommitParams,
  DeviceProtocols,
  DeviceRemovalRequest,
  DeviceResetRequest,
  InviteParams,
  PublishLogParams,
  RemoveLapsedParams,
  RemoveParams,
  RenewBindingParams,
  RevokeParams,
} from './device-types.js'
import { decodeRequest, signInvite } from './envelope.js'
import { DeviceErrors } from './error-registry.js'
import {
  AnchorMismatchError,
  CommitLostError,
  GroupRecordConflictError,
  HubChangingError,
  HubUnavailableError,
  NoHubError,
} from './errors.js'
import type { AdoptJournalledParams, DeviceGroupRegistry } from './group-registry.js'
import { settlementHook } from './hook-errors.js'
import { buildMemberRemoval } from './member-removal.js'
import {
  createProvenState,
  createUnprovenError,
  type ProvenStateEvents,
  type ProvingPeer,
} from './proven-state.js'
import type { CommitReceipt } from './records.js'
import { createRemovalNotes, type OwedEntriesPeer } from './removal-notes.js'
import {
  createRenewalClaims,
  type ObserveRenewalParams,
  type RenewalClaim,
  type RenewalDecision,
  type RenewalStored,
} from './renewal-claims.js'
import { type KnownRoles, knownRolesOf, withoutHeld, withoutReplacedRoles } from './role-changes.js'
import { compareSnapshots, snapshotOf } from './snapshot.js'
import { createTaskScope } from './tasks.js'
import { withTimeout } from './timeout.js'

export type SettlementPeer = CommitDriverPeer & OwedEntriesPeer & ProvingPeer
export type DeviceRecoveryPeer = RecoveryDriverPeer & SettlementPeer
export type ReplayPeer = Pick<GroupPeer<DeviceProtocols>, 'replay'> & SettlementPeer

export type DeviceGroupCommits = {
  events: EventsSource<DeviceGroupCommitsEvents>
  journal: CommitJournal
  dependentsOf(add: string): Promise<Array<{ did: string; leafKey: Uint8Array }>>
  applyReset(peer: SettlementPeer, params: ApplyResetParams): Promise<void>
  revoke(peer: SettlementPeer, params: RevokeParams): Promise<'revoked' | 'already-revoked'>
  publishLog(peer: SettlementPeer, params: PublishLogParams): Promise<void>
  attestTime(peer: SettlementPeer, params?: AttestTimeParams): Promise<void>
  removeLapsed(peer: SettlementPeer, params?: RemoveLapsedParams): Promise<void>
  drained(): Promise<void>
  changed(): void
  hold(error: Error): () => void
  refusal(): Error | undefined
  leaveLog(params: LeaveLogParams): Promise<void>
  leave(peer: SettlementPeer): Promise<void>
  removeLeaving(peer: SettlementPeer): Promise<void>
  send<TValue>(fn: () => Promise<TValue>): Promise<TValue>
  refuseSends(error: Error): { settled: Promise<unknown>; release(): void }
  recover(peer: DeviceRecoveryPeer, eligible: () => boolean): Promise<{ advanced: boolean }>
  adoptJournalled(blob: Uint8Array): Promise<void>
  replay(peer: ReplayPeer): Promise<void>
  catchUp(peer: ProvingPeer): Promise<CommitCatchUp>
  closing(): Error | undefined
  isDoubted(): boolean
  settle(peer?: SettlementPeer, caller?: (blob: Uint8Array) => boolean): Promise<boolean>
  commit(peer: SettlementPeer, params: DeviceCommitParams): Promise<void>
  renew(params: {
    peer: SettlementPeer
    params: RenewBindingParams
    signal: AbortSignal
  }): Promise<void>
  commitLedger(peer: SettlementPeer, params: DeviceLedgerCommitParams): Promise<void>
  invite(peer: SettlementPeer, request: Uint8Array, params?: InviteParams): Promise<Uint8Array>
  remove(peer: SettlementPeer, memberDID: string, params?: RemoveParams): Promise<void>
}
export type LeaveLogParams = {
  peer: Pick<GroupPeer<DeviceProtocols>, 'leaveLog'> & OwedEntriesPeer
  read: boolean
}
export type DeviceGroupCommitsEvents = ProvenStateEvents & {
  settlementNeeded: { preserveRetry?: boolean }
}
export type DeviceGroupCommitsParams<TScope, Protocols extends DeviceProtocols> = {
  device: CreateDeviceParams<TScope, Protocols>
  registry: DeviceGroupRegistry<TScope>
  groupID: string
  creatorManaged?: boolean
  controlled?: boolean
  isLogClosed?(): boolean
  isRecovering?(): boolean
}

function asUnknownOutcome(
  error: unknown,
  reason: 'COMMIT_OUTCOME_UNKNOWN' | 'RECOVERY_INTERRUPTED',
): unknown {
  return hasCategory(error, 'unavailable')
    ? PeerErrors.create(reason, {
        message: error instanceof Error ? error.message : String(error),
        cause: error,
      })
    : error
}

function isTransient(error: unknown): boolean {
  return hasCategory(error, 'unavailable', 'outcomeUnknown', 'limited', 'cancelled')
}

function isCommitRefusal(error: unknown): boolean {
  return DeviceErrors.isDirect(
    error,
    'ANCHOR_MISMATCH',
    'COMMIT_ADMIN_REMOVAL',
    'COMMIT_CANDIDATE_MISMATCH',
    'COMMIT_DENIED',
    'COMMIT_ENTRIES_REFUSED',
  )
}

type RetainReenactParams = {
  peer: OwedEntriesPeer
  result: LaneResult
  membership?: number
}
type InternalCommitResult = (
  | DeviceCommitResult
  | { kind: 'renew'; result: DeviceWriteResult; renewal: DeviceRenewal; replay?: false }
) & { removal?: DeviceRemovalRequest; reset?: DeviceResetRequest }
type InternalCommitParams = Omit<DeviceCommitParams, 'build'> & {
  claim?: RenewalClaim
  lifecycle?: boolean
  operation?: 'leave'
  build: (params: DeviceCommitBuildParams) => Promise<InternalCommitResult | null>
}

type LedgerLoss = Pick<CommitReceipt, 'publishID' | 'bodies'> & {
  replay?: false
  operation?: 'leave'
}
type CommandRoles = { known?: KnownRoles; dropped: Set<string> }
type SuppliedTokensParams = { group: GroupHandle; tokens: Array<string>; roles: CommandRoles }
type UnsettledTokensParams = Pick<SuppliedTokensParams, 'group' | 'tokens'> & { known: KnownRoles }
type ReissueParams = DeviceLedgerCommitParams & { known: KnownRoles; onRefused: () => void }

const createCommandRoles = (): CommandRoles => ({ dropped: new Set() })
const refuseReplaced = (): never => {
  throw DeviceErrors.create('COMMIT_ENTRIES_REFUSED', {
    message: 'A newer role change replaced the one in this commit',
  })
}

export function createDeviceGroupCommits<TScope, Protocols extends DeviceProtocols>({
  device,
  registry,
  groupID,
  creatorManaged = false,
  controlled = false,
  isLogClosed = () => false,
  isRecovering = () => false,
}: DeviceGroupCommitsParams<TScope, Protocols>): DeviceGroupCommits {
  const { storage } = device
  const events = new EventEmitter<DeviceGroupCommitsEvents>({ logger: device.logger })
  const claims = createRenewalClaims()
  const observe: (params: ObserveRenewalParams) => void = (params) => {
    if (claims.find(params.record) == null) return
    claims.observe(params)
    if (params.evidence.state === 'beaten' || params.evidence.state === 'ended')
      events.fire('settlementNeeded', {})
  }
  let reissued: string | null = null
  let isReissueRefused = false
  const journal = createDeviceCommitJournal({
    storage,
    groupID,
    hooks: device.hooks,
    onRefused: (entry) => {
      if (reissued === toB64U(entry.journal)) isReissueRefused = true
    },
    observe,
  })
  const notes = createRemovalNotes({
    creatorManaged,
    controlled,
    ownDID: device.identity.id,
    crypto: device.crypto,
  })
  const proven = createProvenState({ storage, groupID, creatorManaged, events })
  const settling = createMutex()
  let commands: Promise<unknown> = Promise.resolve()
  const holds = new Set<{ error: Error }>()
  const closing = (): Error | undefined => {
    for (const { error } of holds) return error
    return isLogClosed() ? new HubChangingError(groupID) : undefined
  }
  const refusal = () =>
    closing() ?? (creatorManaged && isRecovering() ? createUnprovenError() : undefined)
  let sends = createTaskScope()
  const adopt = async (input: AdoptJournalledParams<TScope>) => {
    await registry.adoptJournalled(input)
    observe({ record: input.blob, evidence: { state: 'installed' } })
  }
  const adoptJournalled = async (blob: Uint8Array) =>
    adopt({
      groupID,
      blob,
      restore: async (bytes, tx, chains) => {
        const cache = createControllerHeadCache()
        for (const chain of chains ?? []) cache.addChainSource(chain)
        const record = decodeCommitRecord(bytes)
        return {
          handle: await restoreGroupState({
            serialized: record.candidate,
            crypto: device.crypto,
            resolveControllerChain: (query) =>
              resolveControllerHead({
                ...query,
                controllerHeadCache: cache,
                resolveControllerChain: storage.resolveControllerChain?.(tx),
              }),
            yield: false,
          }),
          appData: record.appData,
          controllerChains: chains,
        }
      },
    })
  const currentTokens = async ({ group, tokens, roles }: SuppliedTokensParams) => {
    if (roles.known == null) return tokens
    const kept = await withoutReplacedRoles({
      ledger: group.ledger,
      tokens,
      known: roles.known,
      crypto: device.crypto,
    })
    for (const token of tokens) if (!kept.includes(token)) roles.dropped.add(token)
    return kept
  }
  const assertNotReplaced = async (params: SuppliedTokensParams) => {
    if ((await currentTokens(params)).length < params.tokens.length) refuseReplaced()
  }
  const pending = async (
    input: InternalCommitParams,
    roles: CommandRoles,
  ): Promise<PendingCommit | null> =>
    registry.access(groupID).read(async (live) => {
      const assertActive = () => {
        if (input.claim?.active === false)
          throw PeerErrors.create('COMMIT_OUTCOME_UNKNOWN', { message: 'Renewal call has ended' })
      }
      assertActive()
      const controllerChains = structuredClone(input.controllerChains)
      const before = snapshotOf(live)
      if (input.claim != null && live.anchor.controller == null)
        throw DeviceErrors.create('GROUP_OPERATION_UNSUPPORTED', {
          message: 'Binding renewal requires a controller',
        })
      const controller = before.bindings.get(normalizeDID(device.identity.id))?.controller
      if (
        live.findMemberLeafIndex(device.identity.id) == null ||
        before.roster.roles.get(controller ?? normalizeDID(device.identity.id)) !== 'admin'
      )
        throw DeviceErrors.create('COMMIT_DENIED', { message: 'Only an admin may commit' })
      await proven.assertStored()
      assertActive()
      const built = await input.build({ group: live.clone(), snapshot: structuredClone(before) })
      assertActive()
      if (built == null) return null
      const next = built.result.newGroup
      if (
        next.groupID !== groupID ||
        next.epoch !== live.epoch + 1n ||
        built.result.epoch !== next.epoch
      )
        throw DeviceErrors.create('COMMIT_CANDIDATE_MISMATCH', {
          message: 'Commit candidate group or epoch differs',
        })
      const anchor = encodeGroupAnchor(live.anchor)
      const candidateAnchor = encodeGroupAnchor(next.anchor)
      if (!equalBytes(anchor, candidateAnchor)) throw new AnchorMismatchError(groupID)
      const after = snapshotOf(next)
      const delta = compareSnapshots({ before, after })
      if (
        delta?.removed.some((member) => after.roster.roles.get(normalizeDID(member.id)) === 'admin')
      )
        throw DeviceErrors.create('COMMIT_ADMIN_REMOVAL', {
          message: 'Removing an admin requires a role entry that demotes them',
        })
      const held = new Set(live.ledgerTokens.map(ledgerEntryDigest))
      const bodies = next.ledgerTokens.filter((token) => !held.has(ledgerEntryDigest(token)))
      const closures = new Set<string>()
      let changesController = false
      if (live.anchor.controller != null)
        for (const { entryID, verified } of next.ledger) {
          if (held.has(entryID)) continue
          const { type, value } = verified.entry
          const leaves = type === DEVICE_ENTRY_TYPE && isLeaveValue(value)
          if (leaves && value.op === 'left') closures.add(entryID)
          changesController ||= leaves || type === HUB_ENTRY_TYPE
        }
      const replay = built.kind === 'renew' || changesController ? false : built.replay
      roles.known = { ...knownRolesOf({ ledger: next.ledger, tokens: bodies }), ...roles.known }
      const blob = encodeCommitRecord({
        kind: built.kind,
        replay,
        ...(replay === false
          ? { bodies: bodies.filter((token) => !closures.has(ledgerEntryDigest(token))) }
          : {}),
        lifecycle: input.lifecycle,
        operation: input.operation,
        removal: built.removal,
        reset: built.reset,
        knownRoles: roles.known,
        ...(built.kind === 'renew'
          ? {
              renewal: {
                ...built.renewal,
                replaces: input.claim?.records.findLast((attempt) => attempt.beaten)?.publishID,
              },
            }
          : { droppedTokens: [...roles.dropped] }),
        controllerChains,
        candidate: serializeGroupState(next),
        appData: input.appData,
        invite: built.kind === 'invite' ? built.invite : undefined,
        added: delta?.added.map((member) => normalizeDID(member.id)) ?? [],
        removed: delta?.removed.map((member) => normalizeDID(member.id)) ?? [],
      })
      if (input.claim != null) claims.add(input.claim, blob)
      return withRotationSigner({
        parent: live,
        child: next,
        pending: {
          kind: built.kind,
          replay,
          controllerChains,
          commit: built.result.commitMessage,
          bodies,
          tokens: built.result.carriedTokens,
          journal: blob,
          onAccepted: async () =>
            adopt({
              groupID,
              blob,
              restore: async () => ({
                handle: next,
                appData: decodeCommitRecord(blob).appData,
                controllerChains,
              }),
            }),
        },
      })
    })
  const unsettledTokens = ({ group, tokens, known }: UnsettledTokensParams) =>
    withoutReplacedRoles({
      ledger: group.ledger,
      tokens: withoutHeld({ ledger: group.ledger, tokens }),
      known,
      crypto: device.crypto,
    })
  const reissue = async ({
    known,
    onRefused,
    ...input
  }: ReissueParams): Promise<PendingCommit | null> => {
    const build: DeviceCommitParams['build'] = async ({ group }) => {
      const tokens = await unsettledTokens({ group, tokens: input.tokens, known })
      if (tokens.length === 0) refuseReplaced()
      const result = await commitLedgerEntries({
        group,
        identity: device.identity,
        tokens,
      }).catch((error) => {
        if (!isTransient(error)) onRefused()
        throw error
      })
      const held = new Set(result.newGroup.ledgerTokens.map(ledgerEntryDigest))
      if (!tokens.every((token) => held.has(ledgerEntryDigest(token))))
        throw DeviceErrors.create('COMMIT_ENTRIES_REFUSED', { message: 'Ledger entries refused' })
      return { kind: 'ledger', result }
    }
    try {
      return await pending(
        { appData: input.appData, controllerChains: input.controllerChains, build },
        { known, dropped: new Set() },
      )
    } catch (error) {
      if (isCommitRefusal(error)) onRefused()
      throw error
    }
  }
  const readUnsettled = (tokens: Array<string>, known: KnownRoles) =>
    registry.registry.readHandle({
      groupID,
      fn: (group) => unsettledTokens({ group, tokens, known }),
    })
  const losses: Array<LedgerLoss> = []
  const recordLoss = async (reenact: Array<string>) => {
    const { resent, hubs, leaves } = await notes.withhold(reenact)
    const recorded = new Set(losses.flatMap((loss) => loss.bodies))
    const record = (tokens: Array<string>, options: Pick<LedgerLoss, 'replay' | 'operation'>) => {
      const bodies = [...new Set(tokens)].filter((body) => !recorded.has(body))
      if (bodies.length > 0)
        losses.push({
          publishID: toB64U(device.runtime.getRandomValues(new Uint8Array(24))),
          bodies,
          ...options,
        })
    }
    record(resent, {})
    record(hubs, { replay: false })
    record(leaves, { replay: false, operation: 'leave' })
  }
  const storing = createMutex()
  const writeLosses = async (membership?: number) => {
    const pending = [...losses]
    if (pending.length === 0) return
    const candidate = await registry
      .access(groupID)
      .read(async (handle) => serializeGroupState(handle))
    await storage.withTransaction(storage.base, async (tx) => {
      const records = (await storage.device(tx)).groups
      const group = await records.get(groupID)
      if (group == null || group.status === 'forgotten')
        throw DeviceErrors.create('GROUP_RECORD_MISSING', { message: 'Group record missing' })
      if (membership != null && group.membership !== membership) {
        losses.splice(0, pending.length)
        throw new GroupRecordConflictError(groupID)
      }
      const stored = new Set(group.receipts.map((receipt) => receipt.publishID))
      const outstanding = new Set(
        group.receipts
          .filter((receipt) => receipt.kind === 'ledger' && receipt.outcome !== 'rebuilding')
          .flatMap((receipt) => receipt.bodies),
      )
      const knownRoles = registry.rolesBeforeRecovery(groupID)
      const receipts = pending
        .filter((loss) => !stored.has(loss.publishID))
        .map((loss) => ({
          ...loss,
          bodies: loss.bodies.filter((body) => !outstanding.has(body)),
        }))
        .filter((loss) => loss.bodies.length > 0)
        .map(({ replay, operation, ...loss }) => ({
          ...loss,
          outcome: 'recovered' as const,
          kind: 'ledger' as const,
          journal: encodeCommitRecord({
            kind: 'ledger',
            ...(operation == null ? {} : { operation, lifecycle: true }),
            candidate,
            added: [],
            removed: [],
            knownRoles,
            ...(replay === false ? { replay, bodies: loss.bodies } : {}),
          }),
        }))
      if (receipts.length === 0) return
      if (!(await records.replace({ ...group, receipts: [...group.receipts, ...receipts] })))
        throw new GroupRecordConflictError(groupID)
    })
    losses.splice(0, pending.length)
  }
  const storeLosses = (membership?: number) => storing.run(() => writeLosses(membership))
  const retainReenact = async ({ peer, result, membership }: RetainReenactParams) => {
    await recordLoss(result.reenact ?? [])
    await storeLosses(membership)
    await notes.release(peer)
  }
  const effective = (receipt: CommitReceipt, handle: GroupHandle) => {
    const record = decodeCommitRecord(receipt.journal)
    if (record.kind === 'renew')
      return (
        record.renewal != null &&
        isSameBinding(handle.bindingOfDID(device.identity.id), record.renewal.binding)
      )
    if (record.lifecycle === true) return false
    const members = new Set(handle.listMembers().map((member) => normalizeDID(member.id)))
    const tokens = [
      ...(record.replay === false ? (record.bodies ?? []) : receipt.bodies),
      ...(record.droppedTokens ?? []),
    ]
    return (
      (tokens.length > 0 || record.added.length > 0 || record.removed.length > 0) &&
      withoutHeld({ ledger: handle.ledger, tokens }).length === 0 &&
      record.added.every((did) => members.has(normalizeDID(did))) &&
      record.removed.every((did) => !members.has(normalizeDID(did)))
    )
  }
  const assertUnsettled = async (publishID: string) => {
    const deviceStore = await storage.device(storage.base)
    const group = await deviceStore.groups.get(groupID)
    const receipt = group?.receipts.find((item) => item.publishID === publishID)
    if (receipt == null || receipt.outcome === 'refused')
      throw DeviceErrors.create('RECEIPT_SETTLED', { message: 'Receipt is settled' })
  }
  const settle = (
    peer?: SettlementPeer,
    caller?: (blob: Uint8Array) => boolean,
  ): Promise<boolean> => {
    return settling.run(async () => {
      let lost = false
      for (;;) {
        await storeLosses()
        if (peer != null) await notes.release(peer)
        if (isLogClosed()) return lost
        const deviceStore = await storage.device(storage.base)
        const group = await deviceStore.groups.get(groupID)
        claims.wake()
        const protectedRenewal = (receipt: CommitReceipt) =>
          receipt.kind === 'renew' &&
          (receipt.outcome === 'lost' || receipt.outcome === 'rebuilding') &&
          claims.find(receipt.journal) != null
        const receipt = group?.receipts.find((item) => !protectedRenewal(item))
        if (receipt == null) return lost
        if (losses.some((loss) => loss.publishID === receipt.publishID)) continue
        const record = decodeCommitRecord(receipt.journal)
        if (
          peer != null &&
          record.kind === 'ledger' &&
          record.replay !== false &&
          receipt.outcome !== 'refused' &&
          receipt.bodies.length > 0
        ) {
          const known = Object.fromEntries(
            receipt.bodies.map((body) => {
              const entryID = ledgerEntryDigest(body)
              return [entryID, record.knownRoles?.[entryID] ?? []]
            }),
          )
          for (let attempt = 0; attempt < 3; attempt++) {
            if ((await readUnsettled(receipt.bodies, known)).length === 0) break
            let refused = false
            isReissueRefused = false
            try {
              const result = await peer.commit({
                build: async () => {
                  refused = false
                  reissued = null
                  isReissueRefused = false
                  await assertUnsettled(receipt.publishID)
                  const pending = await reissue({
                    tokens: receipt.bodies,
                    appData: record.appData,
                    controllerChains: record.controllerChains,
                    known,
                    onRefused: () => {
                      refused = true
                    },
                  })
                  if (pending != null) reissued = toB64U(pending.journal)
                  return pending
                },
              })
              await retainReenact({ peer, result })
              if (attempt === 2 && (await readUnsettled(receipt.bodies, known)).length > 0)
                throw DeviceErrors.create('SETTLEMENT_PENDING', {
                  message: 'Ledger settlement made no progress',
                })
            } catch (error) {
              if (DeviceErrors.isDirect(error, 'RECEIPT_SETTLED')) break
              if (PeerErrors.isDirect(error, 'LOG_CLOSED') || isLogClosed()) return lost
              if (!refused && !isReissueRefused) throw error
              break
            }
          }
        }
        if (record.kind === 'ledger') await peer?.releaseReenact(receipt.bodies)
        let missing = false
        let droppedTokens: Array<string> = []
        await storage.withTransaction(storage.base, async (tx) => {
          const records = (await storage.device(tx)).groups
          const current = await records.get(groupID)
          if (current == null)
            throw DeviceErrors.create('GROUP_RECORD_MISSING', { message: 'Group record missing' })
          if (!current.receipts.some((item) => item.publishID === receipt.publishID)) return
          if (protectedRenewal(receipt)) return
          if (record.kind === 'renew') {
            if (receipt.outcome === 'lost' || receipt.outcome === 'rebuilding')
              claims.observe({ record: receipt.journal, evidence: { state: 'beaten' } })
            else if (receipt.outcome === 'refused' || receipt.outcome === 'recovered')
              claims.observe({
                record: receipt.journal,
                evidence: { state: 'ended', outcome: receipt.outcome },
              })
          }
          await registry.registry.readHandle({
            groupID,
            scope: tx,
            fn: (handle) => {
              missing = !effective(receipt, handle)
              droppedTokens = withoutHeld({
                ledger: handle.ledger,
                tokens:
                  record.kind === 'renew' ||
                  record.lifecycle === true ||
                  record.removal != null ||
                  record.reset != null
                    ? []
                    : [
                        ...new Set([
                          ...receipt.bodies,
                          ...(record.bodies ?? []),
                          ...(record.droppedTokens ?? []),
                        ]),
                      ],
              })
            },
          })
          const waiting = record.kind !== 'renew' && caller?.(receipt.journal) === true
          if (missing && !waiting)
            await settlementHook(() =>
              device.hooks?.commitLost?.(tx, {
                groupID,
                publishID: receipt.publishID,
                kind: record.operation ?? record.kind,
                ...(record.removal == null ? {} : { removal: structuredClone(record.removal) }),
                ...(record.reset == null ? {} : { reset: structuredClone(record.reset) }),
                ...(record.renewal == null
                  ? {}
                  : {
                      renewal: {
                        binding: record.renewal.binding,
                        capabilityTokens: record.renewal.capabilityTokens,
                      },
                    }),
                appData: record.appData,
                invite: record.invite,
                added: record.added,
                removed: record.removed,
                droppedTokens,
              }),
            )
          if (
            !(await records.replace({
              ...current,
              receipts: current.receipts.filter((item) => item.publishID !== receipt.publishID),
            }))
          )
            throw new GroupRecordConflictError(groupID)
          if (record.kind === 'renew' && !missing)
            storage.onCommit(tx, () =>
              claims.observe({ record: receipt.journal, evidence: { state: 'installed' } }),
            )
        })
        claims.wake()
        lost ||= record.kind !== 'renew' && missing && caller?.(receipt.journal) === true
      }
    })
  }
  const waitSettlement = (result: Promise<boolean>, published = false) =>
    withTimeout({
      work: result,
      delay: 30_000,
      error: () => new HubUnavailableError(groupID, { outcomeUnknown: published }),
    })
  const isKnownNoOp = async (input: InternalCommitParams): Promise<boolean> => {
    try {
      const { recoveryJournal } = await storage.group(storage.base, groupID)
      if (
        (await journal.get()) != null ||
        (await recoveryJournal.get()) != null ||
        (await recoveryJournal.getIntent()) != null
      )
        return false
      return (await pending(input, createCommandRoles())) == null
    } catch {
      return false
    }
  }
  const commit = ({
    peer,
    input,
    roles = createCommandRoles(),
    preview = false,
  }: {
    peer: SettlementPeer
    input: InternalCommitParams
    roles?: CommandRoles
    preview?: boolean
  }): Promise<void> => {
    const refused = refusal()
    if (refused != null) return Promise.reject(refused)
    const run = commands
      .catch(() => {})
      .then(async () => {
        try {
          await waitSettlement(proven.assertCurrent(peer).then(() => settle(peer)))
        } catch (error) {
          throw hasCategory(error, 'outcomeUnknown')
            ? new HubUnavailableError(groupID, { cause: error })
            : error
        }
        if (preview && (await isKnownNoOp(input))) return
        let lost = false
        let installed = false
        const attempted = new Set<string>()
        const createLost = async (cause?: unknown) =>
          new CommitLostError(groupID, {
            ...(cause === undefined ? {} : { cause }),
            droppedTokens:
              input.lifecycle === true
                ? []
                : await registry.registry.readHandle({
                    groupID,
                    fn: ({ ledger }) =>
                      withoutHeld({
                        ledger,
                        tokens: [...new Set([...attempted, ...roles.dropped])],
                      }),
                  }),
          })
        const callerRecords = new Set<string>()
        const waiting = (blob: Uint8Array) => callerRecords.has(toB64U(blob))
        const settleCaller = async () => {
          const deviceStore = await storage.device(storage.base)
          const current = await deviceStore.groups.get(groupID)
          for (const receipt of current?.receipts ?? []) {
            if (
              receipt.kind !== 'renew' &&
              waiting(receipt.journal) &&
              receipt.outcome !== 'rebuilding'
            ) {
              lost ||= !(await registry.registry.readHandle({
                groupID,
                fn: (handle) => effective(receipt, handle),
              }))
            }
          }
          lost = (await waitSettlement(settle(peer, waiting), true)) || lost
        }
        const handlers: LaneResultHandlers = {
          onLostMembership: async () => {
            await settleCaller()
          },
          onLostLedger: async () => {
            await settleCaller()
          },
          onRefused: async () => {},
          onReenact: async (tokens) => {
            await recordLoss(tokens)
            await settleCaller()
          },
          onHousekeepingError: (error) => {
            device.logger?.warn('Commit settlement failed', { groupID, error })
            events.fire('settlementNeeded', {})
          },
        }
        try {
          await commitThroughPeer({
            peer,
            build: async () => {
              let built: PendingCommit | null
              try {
                built = await pending(input, roles)
              } catch (error) {
                if (input.claim != null) {
                  claims.fail(input.claim, error)
                  throw error
                }
                if (
                  hasCategory(error, 'unavailable') ||
                  DeviceErrors.isDirect(error, 'UNEXPECTED_REMOVALS')
                )
                  throw error
                const deviceStore = await storage.device(storage.base)
                const current = await deviceStore.groups.get(groupID)
                if (
                  roles.dropped.size > 0 ||
                  current?.receipts.some(
                    (receipt) => receipt.outcome === 'rebuilding' && waiting(receipt.journal),
                  )
                )
                  throw await createLost(error)
                throw error
              }
              if (built == null) {
                await storage.withTransaction(storage.base, async (tx) => {
                  const records = (await storage.device(tx)).groups
                  const current = await records.get(groupID)
                  if (current == null)
                    throw DeviceErrors.create('GROUP_RECORD_MISSING', {
                      message: 'Group record missing',
                    })
                  const receipts = current.receipts.filter(
                    (receipt) => receipt.outcome !== 'rebuilding' || !waiting(receipt.journal),
                  )
                  if (
                    receipts.length !== current.receipts.length &&
                    !(await records.replace({ ...current, receipts }))
                  )
                    throw new GroupRecordConflictError(groupID)
                })
                installed = true
                return null
              }
              callerRecords.add(toB64U(built.journal))
              for (const body of decodeCommitRecord(built.journal).bodies ?? built.bodies)
                attempted.add(body)
              const accept = built.onAccepted
              return {
                ...built,
                onAccepted: async () => {
                  await accept()
                  installed = true
                },
              }
            },
            handlers,
          })
        } catch (error) {
          if (installed) {
            device.logger?.warn('Commit settlement failed', { groupID, error })
            events.fire('settlementNeeded', {})
            if (roles.dropped.size > 0) throw await createLost(error)
            return
          }
          try {
            await storage.withTransaction(storage.base, async (tx) => {
              const records = (await storage.device(tx)).groups
              const current = await records.get(groupID)
              if (current == null)
                throw DeviceErrors.create('GROUP_RECORD_MISSING', {
                  message: 'Group record missing',
                })
              const receipts = current.receipts.filter(
                (receipt) =>
                  receipt.kind === 'renew' ||
                  receipt.outcome !== 'rebuilding' ||
                  !waiting(receipt.journal),
              )
              if (
                receipts.length !== current.receipts.length &&
                !(await records.replace({ ...current, receipts }))
              )
                throw new GroupRecordConflictError(groupID)
            })
            if ((await journal.get()) != null) events.fire('settlementNeeded', {})
          } catch (cleanupError) {
            device.logger?.warn('Commit cleanup failed', { groupID, error: cleanupError })
            events.fire('settlementNeeded', {})
          }
          throw PeerErrors.isDirect(error, 'LOG_CLOSED') ? new HubChangingError(groupID) : error
        }
        try {
          await settleCaller()
        } catch (error) {
          device.logger?.warn('Commit settlement failed', { groupID, error })
          events.fire('settlementNeeded', {})
          if (!installed) {
            if (lost) throw await createLost(error)
            throw asUnknownOutcome(error, 'COMMIT_OUTCOME_UNKNOWN')
          }
        }
        if ((lost && !installed) || roles.dropped.size > 0) throw await createLost()
      })
    commands = run
    return run
  }
  const readStored = (): Promise<RenewalStored> =>
    storage.withTransaction(storage.base, async (tx) => {
      const deviceStore = await storage.device(tx)
      const group = await deviceStore.groups.get(groupID)
      const port = (await storage.group(tx, groupID)).commitJournal
      return {
        entry: await port.get(),
        receipts: group?.receipts ?? [],
        refused: await port.listRefused(),
        installedPublishID: group?.installedPublishID ?? null,
      }
    })
  const decide = async (claim: RenewalClaim) => {
    let stored: RenewalStored | undefined
    if (
      !claim.records.some((attempt) => attempt.installed) &&
      (claim.failure != null || claim.records.at(-1)?.state === 'unstored')
    )
      return claims.decide(claim)
    try {
      stored = await readStored()
    } catch {}
    const outcome = claims.decide(claim, stored)
    if (outcome.state === 'lost' && claim.records.at(-1)?.ended) {
      try {
        const installed = await registry.registry.readHandle({
          groupID,
          fn: (handle) =>
            claim.records.some((attempt) => {
              if (!attempt.ended) return false
              const renewal = decodeCommitRecord(attempt.record).renewal
              return (
                renewal != null &&
                isSameBinding(handle.bindingOfDID(device.identity.id), renewal.binding)
              )
            }),
        })
        if (installed) return { state: 'installed' as const }
      } catch {
        return { state: 'wait' as const, reconcile: true }
      }
    }
    return outcome
  }
  const renew = async ({
    peer,
    params: supplied,
    signal,
  }: {
    peer: SettlementPeer
    params: RenewBindingParams
    signal: AbortSignal
  }): Promise<void> => {
    const params = structuredClone(supplied)
    signal.throwIfAborted()
    const claim = claims.open()
    const abort = () => claims.drop(claim)
    signal.addEventListener('abort', abort, { once: true })
    let retry = true
    let attempt = 0
    let version = claims.version(claim)
    let reconciled: string | undefined
    let decisionState: string | undefined
    const decisionKey = (outcome: RenewalDecision) =>
      JSON.stringify([outcome.state, outcome.state === 'wait' && outcome.reconcile])
    const readDecision = () => {
      const decision = commands.catch(() => {}).then(() => decide(claim))
      commands = decision
      return decision
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const reset = () => {
      const current = claims.version(claim)
      if (current === version) return false
      version = current
      attempt = 0
      reconciled = undefined
      return true
    }
    const backoff = async (initial: Promise<void>) => {
      let changed = initial
      const elapsed = new Promise<void>((resolve) => {
        timer = setTimeout(resolve, getBackoffDelay({ initialMs: 250, maxMs: 20_000 }, ++attempt))
      })
      try {
        for (;;) {
          const next = claim.changed.promise
          if (reset()) return
          const result = await raceSignal(
            Promise.race([elapsed.then(() => 'elapsed'), changed.then(() => 'changed')]),
            signal,
          )
          if (result === 'elapsed' || reset()) return
          const outcome = await raceSignal(readDecision(), signal)
          if (reset() || decisionKey(outcome) !== decisionState) {
            attempt = 0
            reconciled = undefined
            return
          }
          changed = next === changed ? claim.changed.promise : next
        }
      } finally {
        clearTimeout(timer)
        timer = undefined
      }
    }
    const reconcile = () => {
      if (reconciled === version) return
      reconciled = version
      events.fire('settlementNeeded', { preserveRetry: true })
    }
    try {
      for (;;) {
        signal.throwIfAborted()
        let attemptFailed = false
        if (retry) {
          try {
            await raceSignal(
              commit({
                peer,
                input: {
                  claim,
                  build: async ({ group }) => {
                    try {
                      return {
                        kind: 'renew',
                        renewal: {
                          binding: params.binding,
                          capabilityTokens: params.capabilityTokens ?? [],
                        },
                        result: await renewLeaf({
                          now: device.runtime.now,
                          group,
                          identity: device.identity,
                          ...params,
                          capabilityTokens: params.capabilityTokens ?? [],
                        }),
                      }
                    } catch (error) {
                      if (params.controllerLog != null && MLSErrors.is(error, 'LEAF_LAPSED'))
                        throw DeviceErrors.create('RENEWAL_LOG_REFUSED', {
                          message:
                            'Another member must publish the controller log before this device renews',
                          cause: error,
                        })
                      throw error
                    }
                  },
                },
              }),
              signal,
            )
          } catch (error) {
            signal.throwIfAborted()
            attemptFailed = true
            const latest = claim.records.at(-1)
            if (latest?.state === 'unstored' && latest.error === undefined)
              claims.fail(claim, error)
            if (claim.records.length === 0 && claim.failure == null && !isTransient(error))
              claims.fail(claim, error)
          }
        }
        const changed = claim.changed.promise
        const outcome = await raceSignal(readDecision(), signal)
        signal.throwIfAborted()
        reset()
        decisionState = decisionKey(outcome)
        if (outcome.state === 'installed' || claim.records.some((attempt) => attempt.installed))
          return
        if (outcome.state === 'failed' || outcome.state === 'lost') {
          if (outcome.state === 'lost' && 'error' in outcome) {
            try {
              await storage.withTransaction(storage.base, async (tx) => {
                const records = (await storage.device(tx)).groups
                const group = await records.get(groupID)
                if (group == null) return
                const receipts = group.receipts.filter(
                  (receipt) =>
                    claims.find(receipt.journal) !== claim ||
                    (receipt.outcome !== 'lost' && receipt.outcome !== 'rebuilding'),
                )
                if (
                  receipts.length !== group.receipts.length &&
                  !(await records.replace({ ...group, receipts }))
                )
                  throw new GroupRecordConflictError(groupID)
              })
            } catch (error) {
              device.logger?.warn('Renewal receipt cleanup failed', { groupID, error })
              retry = false
              await backoff(changed)
              reconcile()
              continue
            }
          }
          if (claim.records.some((attempt) => attempt.installed)) return
          if (outcome.state === 'failed') throw outcome.error
          throw new CommitLostError(groupID, { cause: outcome.error, droppedTokens: [] })
        }
        if (outcome.state === 'unknown') {
          const error = PeerErrors.create('COMMIT_OUTCOME_UNKNOWN', {
            message: 'Renewal has no durable outcome evidence',
          })
          device.logger?.error('Renewal outcome is unknown', { groupID, error })
          throw error
        }
        retry = outcome.state === 'retry'
        if (retry && !attemptFailed) continue
        if (attemptFailed) {
          await backoff(changed)
          if (!retry) reconcile()
          retry = false
        } else if (outcome.state === 'wait' && outcome.reconcile) {
          reconcile()
          await backoff(changed)
        } else await raceSignal(changed, signal)
      }
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', abort)
      claims.drop(claim)
    }
  }
  const lifecycle = createControllerLifecycle({
    identity: device.identity,
    now: () => device.runtime.now(),
    access: registry.access(groupID),
    commit: (peer, { preview, ...input }) =>
      commit({ peer, input: { ...input, lifecycle: true }, preview }),
  })
  return {
    ...lifecycle,
    events,
    journal,
    changed: claims.wake,
    renew,
    adoptJournalled,
    replay: (peer) => {
      const run = commands
        .catch(() => {})
        .then(async () => {
          await retainReenact({ peer, result: await peer.replay() })
          const state = await proven.check(peer)
          if (creatorManaged && state === 'stranded') return
          await settle(peer)
          if (state === 'current') await proven.confirm()
        })
      commands = run
      return run
    },
    hold: (error) => {
      const held = { error }
      holds.add(held)
      return () => {
        holds.delete(held)
      }
    },
    refusal,
    closing,
    catchUp: proven.catchUp,
    isDoubted: proven.isDoubted,
    leaveLog: ({ peer, read }) => {
      const run = commands
        .catch(() => {})
        .then(async () => {
          const deviceStore = await storage.device(storage.base)
          const group = await deviceStore.groups.get(groupID)
          await retainReenact({
            peer,
            result: await peer.leaveLog({ read }),
            membership: group?.membership,
          })
        })
      commands = run
      return run
    },
    send: (fn) => sends.run(fn),
    refuseSends: (error) => {
      const refused = sends
      refused.close(error)
      const settled = refused.settled()
      let released = false
      return {
        settled,
        release: () => {
          if (released) return
          released = true
          sends = createTaskScope()
          void sends.run(() => settled)
        },
      }
    },
    drained: () =>
      commands.then(
        () => {},
        () => {},
      ),
    recover: (peer, eligible) => {
      const run = commands
        .catch(() => {})
        .then(async () => {
          let retentionError: unknown
          let retentionFailed = false
          const result = await recoverThroughPeer({
            peer,
            handlers: {
              onLostMembership: async () => {},
              onLostLedger: async () => {},
              onRefused: async () => {},
              onReenact: async (tokens) => {
                if (eligible()) await retainReenact({ peer, result: { reenact: tokens } })
              },
              onHousekeepingError: (error) => {
                retentionFailed = true
                retentionError = error
              },
            },
          })
          if (retentionFailed) throw asUnknownOutcome(retentionError, 'RECOVERY_INTERRUPTED')
          if (!eligible())
            throw PeerErrors.create('RECOVERY_INTERRUPTED', {
              message: 'Group recovery is unavailable',
            })
          try {
            await retainReenact({ peer, result: {} })
            const state = await proven.check(peer)
            if (!creatorManaged || state !== 'stranded') await settle(peer)
            if (state === 'current') await proven.confirm()
          } catch (error) {
            throw asUnknownOutcome(error, 'RECOVERY_INTERRUPTED')
          }
          return { advanced: result.advanced }
        })
        .catch((error) => {
          events.fire('settlementNeeded', {})
          throw PeerErrors.isDirect(error, 'LOG_CLOSED')
            ? new HubChangingError(groupID, { interrupted: true })
            : error
        })
      commands = run
      return run
    },
    settle,
    commit: (peer, input) => commit({ peer, input }),
    invite: async (peer, request, input = {}) => {
      await registry.registry.readHandle({
        groupID,
        fn: (handle) => {
          if (
            (handle.anchor.controller != null && input.permission != null) ||
            (handle.anchor.controller == null && input.controllerLog != null)
          )
            throw DeviceErrors.create('GROUP_OPERATION_UNSUPPORTED', {
              message: 'Controller invites accept a controller log and no permission',
            })
        },
      })
      const deviceStore = await storage.device(storage.base)
      const group = await deviceStore.groups.get(groupID)
      if (group?.designatedHubURL == null) throw new NoHubError()
      const hubURL = group.designatedHubURL
      const { hubStoreID, logSource } = group.source ?? {}
      const hubServerDID = await deviceStore.hubs.getServerDID(hubURL)
      if (hubStoreID == null || logSource == null || hubServerDID == null)
        throw DeviceErrors.create('HUB_SOURCE_PENDING', {
          message: 'Hub source is not authenticated',
        })
      const keyPackage = decodeRequest(request)
      const recipient = parseMLSCredentialIdentity(readKeyPackageInfo(keyPackage).identity).id
      const requestDigest = await blake3B64U({ input: request, crypto: device.crypto })
      let encoded: Uint8Array | undefined
      const roles = createCommandRoles()
      const build: DeviceCommitParams['build'] = async ({ group: handle }) => {
        await assertNotReplaced({ group: handle, tokens: input.ledgerEntries ?? [], roles })
        if (
          handle.anchor.creatorManaged === true &&
          !isGroupCreator(handle.anchor, device.identity.id)
        )
          throw DeviceErrors.create('COMMIT_DENIED', { message: 'Only the creator may invite' })
        const { invite } = await createInvite({
          group: handle,
          identity: device.identity,
          recipientDID: recipient,
          ...(handle.anchor.controller == null
            ? { permission: input.permission ?? 'member' }
            : { entries: input.ledgerEntries, controllerLog: input.controllerLog }),
        })
        const extendedInvite =
          handle.anchor.controller != null
            ? invite
            : {
                ...invite,
                ledgerEntries: [...invite.ledgerEntries, ...(input.ledgerEntries ?? [])],
              }
        const result = await commitInvite({
          group: handle,
          identity: device.identity,
          invite: extendedInvite,
          keyPackage,
          now: device.runtime.now,
        }).catch((error: unknown) => {
          if (
            handle.findMemberLeafIndex(recipient) != null &&
            error instanceof Error &&
            error.message === 'signature keys not unique'
          )
            throw DeviceErrors.create('MEMBER_ALREADY_PRESENT', {
              message: 'Remove the listed member before inviting it again',
              cause: error,
            })
          throw error
        })
        const epoch = Number(handle.epoch)
        encoded = await signInvite({
          identity: device.identity,
          recipient,
          requestDigest,
          crypto: device.crypto,
          body: {
            groupID,
            controller: handle.anchor.controller,
            anchored: group.anchored,
            hubURL,
            hubServerDID,
            hubStoreID,
            logPosition: await proven.logPosition({ epoch, logSource }),
            inviter: device.identity.id,
            invite: result.invite,
            welcome: result.welcomeMessage,
            appData: input.appData,
          },
        })
        return { kind: 'invite', result, invite: encoded }
      }
      await commit({
        peer,
        input: { appData: input.appData, controllerChains: input.controllerChains, build },
        roles,
      })
      if (encoded == null)
        throw DeviceErrors.create('INVITE_NOT_BUILT', { message: 'Invite was not built' })
      return encoded
    },
    commitLedger: (peer, input) => {
      const roles = createCommandRoles()
      const build: DeviceCommitParams['build'] = async ({ group }) => {
        const tokens = await currentTokens({ group, tokens: input.tokens, roles })
        if (tokens.length === 0 && roles.dropped.size > 0) refuseReplaced()
        return {
          kind: 'ledger',
          result: await commitLedgerEntries({ group, identity: device.identity, tokens }),
        }
      }
      return commit({
        peer,
        input: { appData: input.appData, controllerChains: input.controllerChains, build },
        roles,
      })
    },
    remove: (peer, memberDID, input = {}) => {
      const roles = createCommandRoles()
      const build: DeviceCommitParams['build'] = async ({ group }) => {
        await assertNotReplaced({ group, tokens: input.ledgerEntries ?? [], roles })
        return {
          kind: 'remove',
          result: await buildMemberRemoval({
            group,
            identity: device.identity,
            memberDID,
            input,
            crypto: device.crypto,
          }),
        }
      }
      return commit({
        peer,
        input: { appData: input.appData, controllerChains: input.controllerChains, build },
        roles,
      })
    },
  }
}
