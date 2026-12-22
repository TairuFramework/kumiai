import { normalizeDID } from '@kokuin/token'
import type { GroupHandle } from '@kumiai/mls'
import {
  commitLedgerEntries,
  encodeGroupAnchor,
  ledgerEntryDigest,
  removeMember,
  restoreGroupState,
  serializeGroupState,
} from '@kumiai/mls'
import { withRotationSigner } from '@kumiai/mls-rpc'
import type {
  CommitDriverPeer,
  CommitJournal,
  LaneResultHandlers,
  PendingCommit,
} from '@kumiai/rpc'
import { commitThroughPeer, reissueLedgerTokens } from '@kumiai/rpc'
import { toB64U } from '@sozai/codec'

import { createDeviceCommitJournal } from './commit-journal.js'
import { decodeCommitRecord, encodeCommitRecord } from './commit-record.js'
import type {
  CreateDeviceParams,
  DeviceCommitParams,
  DeviceLedgerCommitParams,
  DeviceProtocols,
  RemoveParams,
} from './device-types.js'
import { AnchorMismatchError, CommitLostError, GroupRecordConflictError } from './errors.js'
import type { DeviceGroupRegistry } from './group-registry.js'
import { compareSnapshots, snapshotOf } from './snapshot.js'

export type DeviceGroupCommits = {
  journal: CommitJournal
  adoptJournalled(blob: Uint8Array): Promise<void>
  settle(peer: CommitDriverPeer, caller?: (blob: Uint8Array) => boolean): Promise<boolean>
  commit(peer: CommitDriverPeer, params: DeviceCommitParams): Promise<void>
  commitLedger(peer: CommitDriverPeer, params: DeviceLedgerCommitParams): Promise<void>
  remove(peer: CommitDriverPeer, memberDID: string, params?: RemoveParams): Promise<void>
}
export type DeviceGroupCommitsParams<TScope, Protocols extends DeviceProtocols> = {
  device: CreateDeviceParams<TScope, Protocols>
  registry: DeviceGroupRegistry<TScope>
  groupID: string
}

export function createDeviceGroupCommits<TScope, Protocols extends DeviceProtocols>({
  device,
  registry,
  groupID,
}: DeviceGroupCommitsParams<TScope, Protocols>): DeviceGroupCommits {
  const { storage } = device
  const journal = createDeviceCommitJournal({ storage, groupID, hooks: device.hooks })
  let settling: Promise<boolean> | undefined
  let commands: Promise<unknown> = Promise.resolve()
  const readTokens = () =>
    registry.registry.readHandle({ groupID, fn: (group) => [...group.ledgerTokens] })
  const adoptJournalled = async (blob: Uint8Array) =>
    registry.adoptJournalled({
      groupID,
      blob,
      restore: async (bytes, tx) => {
        const record = decodeCommitRecord(bytes)
        return {
          handle: await restoreGroupState({
            serialized: record.candidate,
            crypto: device.crypto,
            resolveControllerChain: storage.resolveControllerChain?.(tx),
            yield: false,
          }),
          appData: record.appData,
        }
      },
    })
  const pending = async (input: DeviceCommitParams): Promise<PendingCommit> =>
    registry.access(groupID).read(async (live) => {
      const before = snapshotOf(live)
      const controller = before.bindings.get(normalizeDID(device.identity.id))?.controller
      if (before.roster.roles.get(controller ?? normalizeDID(device.identity.id)) !== 'admin')
        throw new Error('Only an admin may commit')
      const built = await input.build({ group: live.clone(), snapshot: structuredClone(before) })
      const next = built.result.newGroup
      if (
        next.groupID !== groupID ||
        next.epoch !== live.epoch + 1n ||
        built.result.epoch !== next.epoch
      )
        throw new Error('Commit candidate group or epoch differs')
      const anchor = encodeGroupAnchor(live.anchor)
      const candidateAnchor = encodeGroupAnchor(next.anchor)
      if (
        anchor.length !== candidateAnchor.length ||
        !anchor.every((byte, index) => byte === candidateAnchor[index])
      )
        throw new AnchorMismatchError(groupID)
      const after = snapshotOf(next)
      const delta = compareSnapshots({ before, after })
      const held = new Set(live.ledgerTokens.map(ledgerEntryDigest))
      const bodies = next.ledgerTokens.filter((token) => !held.has(ledgerEntryDigest(token)))
      const blob = encodeCommitRecord({
        kind: built.kind,
        candidate: serializeGroupState(next),
        appData: input.appData,
        invite: built.kind === 'invite' ? built.invite : undefined,
        added: delta?.added.map((member) => normalizeDID(member.id)) ?? [],
        removed: delta?.removed.map((member) => normalizeDID(member.id)) ?? [],
      })
      return withRotationSigner({
        parent: live,
        child: next,
        pending: {
          kind: built.kind,
          commit: built.result.commitMessage,
          bodies,
          tokens: built.result.carriedTokens,
          journal: blob,
          onAccepted: async () =>
            registry.adoptJournalled({
              groupID,
              blob,
              restore: async () => ({ handle: next, appData: decodeCommitRecord(blob).appData }),
            }),
        },
      })
    })
  const ledgerBuild = (tokens: Array<string>, appData?: Uint8Array) => () =>
    pending({
      appData,
      build: async ({ group }) => ({
        kind: 'ledger',
        result: await commitLedgerEntries({ group, identity: device.identity, tokens }),
      }),
    })
  const settle = (
    peer: CommitDriverPeer,
    caller?: (blob: Uint8Array) => boolean,
  ): Promise<boolean> => {
    if (settling != null) return settling
    settling = (async () => {
      let lost = false
      for (;;) {
        const group = await (await storage.device(storage.base)).groups.get(groupID)
        const receipt = group?.receipts[0]
        if (receipt == null) return lost
        const record = decodeCommitRecord(receipt.journal)
        const effective = (handle: GroupHandle) => {
          const members = new Set(handle.listMembers().map((member) => normalizeDID(member.id)))
          const held = new Set(handle.ledgerTokens.map(ledgerEntryDigest))
          return (
            receipt.bodies.every((body) => held.has(ledgerEntryDigest(body))) &&
            record.added.every((did) => members.has(normalizeDID(did))) &&
            record.removed.every((did) => !members.has(normalizeDID(did)))
          )
        }
        if (receipt.bodies.length > 0) {
          for (;;) {
            const held = new Set((await readTokens()).map(ledgerEntryDigest))
            if (receipt.bodies.every((body) => held.has(ledgerEntryDigest(body)))) break
            await reissueLedgerTokens({
              peer,
              tokens: receipt.bodies,
              readLedger: readTokens,
              tokenID: ledgerEntryDigest,
              build: (tokens) => ledgerBuild(tokens, record.appData),
            })
          }
        }
        let missing = false
        await storage.withTransaction(storage.base, async (tx) => {
          const records = (await storage.device(tx)).groups
          const current = await records.get(groupID)
          if (current == null) throw new Error('Group record missing')
          if (!current.receipts.some((item) => item.publishID === receipt.publishID)) return
          missing = !(await registry.registry.readHandle({ groupID, scope: tx, fn: effective }))
          const waiting = caller?.(receipt.journal) === true
          if (missing && !waiting)
            await device.hooks?.commitLost?.(tx, {
              groupID,
              publishID: receipt.publishID,
              kind: record.kind,
              appData: record.appData,
              invite: record.invite,
              added: record.added,
              removed: record.removed,
            })
          if (
            !(await records.replace({
              ...current,
              receipts: current.receipts.filter((item) => item.publishID !== receipt.publishID),
            }))
          )
            throw new GroupRecordConflictError(groupID)
        })
        lost ||= missing && caller?.(receipt.journal) === true
      }
    })().finally(() => {
      settling = undefined
    })
    return settling
  }
  const commit = (peer: CommitDriverPeer, input: DeviceCommitParams): Promise<void> => {
    const run = commands
      .catch(() => {})
      .then(async () => {
        await settle(peer)
        let lost = false
        const callerRecords = new Set<string>()
        const waiting = (blob: Uint8Array) => callerRecords.has(toB64U(blob))
        const handlers: LaneResultHandlers = {
          onLostMembership: async () => {
            lost = await settle(peer, waiting)
          },
          onLostLedger: async () => {
            lost = await settle(peer, waiting)
          },
          onReenact: async (tokens) =>
            reissueLedgerTokens({
              peer,
              tokens,
              readLedger: readTokens,
              tokenID: ledgerEntryDigest,
              build: (surviving) => ledgerBuild(surviving, input.appData),
            }),
          onHousekeepingError: (error) => {
            throw error
          },
        }
        await commitThroughPeer({
          peer,
          build: async () => {
            const built = await pending(input)
            callerRecords.add(toB64U(built.journal))
            return built
          },
          handlers,
        })
        lost = (await settle(peer, waiting)) || lost
        if (lost) throw new CommitLostError(groupID)
      })
    commands = run
    return run
  }
  return {
    journal,
    adoptJournalled,
    settle,
    commit,
    commitLedger: (peer, input) =>
      commit(peer, {
        appData: input.appData,
        build: async ({ group }) => ({
          kind: 'ledger',
          result: await commitLedgerEntries({
            group,
            identity: device.identity,
            tokens: input.tokens,
          }),
        }),
      }),
    remove: (peer, memberDID, input = {}) =>
      commit(peer, {
        appData: input.appData,
        build: async ({ group }: { group: GroupHandle }) => {
          const leafIndex = group.findMemberLeafIndex(memberDID)
          if (leafIndex == null) throw new Error('Member not found')
          return {
            kind: 'remove',
            result: await removeMember({
              group,
              identity: device.identity,
              leafIndex,
              ledgerEntries: input.ledgerEntries,
              hubHandover: input.hubHandover,
            }),
          }
        },
      }),
  }
}
