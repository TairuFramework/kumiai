import type { CommitJournal, CommitKind, JournalEntry } from '@kumiai/rpc'
import { hasCategory } from '@sozai/error'

import { type DeviceCommitRecord, type DeviceRenewal, decodeCommitRecord } from './commit-record.js'
import type { DeviceRemovalRequest, DeviceResetRequest } from './device-types.js'
import { DeviceErrors } from './error-registry.js'
import { GroupRecordConflictError } from './errors.js'
import type { CommitReceipt } from './records.js'
import type { RenewalEvidence } from './renewal-claims.js'
import type { DeviceStorage } from './storage.js'

export type DeviceCommitKind = CommitKind | 'leave'

export type DeviceCommitNotice = {
  groupID: string
  publishID: string
  kind: DeviceCommitKind
  removal?: DeviceRemovalRequest
  reset?: DeviceResetRequest
  renewal?: DeviceRenewal
  appData?: Uint8Array
  invite?: Uint8Array
  added: Array<string>
  removed: Array<string>
  droppedTokens: Array<string>
}
export type DeviceCommitAdmission = DeviceCommitNotice & { ledgerTokens: Array<string> }
export type CommitHooks<TScope> = {
  admitCommit?(tx: TScope, commit: DeviceCommitAdmission): Promise<void>
  commitLost?(tx: TScope, commit: DeviceCommitNotice): Promise<void>
}
export type DeviceCommitJournalParams<TScope> = {
  storage: DeviceStorage<TScope>
  groupID: string
  hooks?: CommitHooks<TScope>
  onRefused?(entry: JournalEntry): void
  observe?(params: { record: Uint8Array; evidence: RenewalEvidence }): void
}
type CommitAdmissionParams = { groupID: string; entry: JournalEntry; record: DeviceCommitRecord }
type OwedEntryParams = {
  entry: Pick<CommitReceipt, 'kind' | 'bodies'>
  receipts: Array<CommitReceipt>
}

function coveringReceipts({ entry, receipts }: OwedEntryParams): Array<CommitReceipt> {
  if (entry.kind !== 'ledger' || entry.bodies.length === 0) return []
  return receipts.filter(
    (receipt) =>
      receipt.kind === 'ledger' &&
      receipt.outcome !== 'rebuilding' &&
      entry.bodies.every((body) => receipt.bodies.includes(body)),
  )
}

function isUndecided(error: unknown): boolean {
  return hasCategory(error, 'unavailable')
}

function createCommitAdmission({
  groupID,
  entry,
  record,
}: CommitAdmissionParams): DeviceCommitAdmission {
  return {
    groupID,
    publishID: entry.publishID,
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
    droppedTokens: record.droppedTokens ?? [],
    ledgerTokens: [...entry.bodies],
  }
}

type CommitReceiptParams = {
  entry: JournalEntry
  outcome: CommitReceipt['outcome']
  isCovered: boolean
}

export function createCommitReceipt({
  entry,
  outcome,
  isCovered,
}: CommitReceiptParams): CommitReceipt | null {
  const { droppedTokens = [] } = decodeCommitRecord(entry.journal)
  if (isCovered && droppedTokens.length === 0) return null
  return {
    publishID: entry.publishID,
    outcome: entry.refused === true ? 'refused' : outcome,
    kind: entry.kind,
    bodies: isCovered || entry.kind === 'renew' || entry.replay === false ? [] : entry.bodies,
    journal: entry.journal,
  }
}

export function createDeviceCommitJournal<TScope>({
  storage,
  groupID,
  hooks,
  onRefused,
  observe,
}: DeviceCommitJournalParams<TScope>): CommitJournal {
  return {
    get: async () => {
      const groupStore = await storage.group(storage.base, groupID)
      const entry = await groupStore.commitJournal.get()
      if (entry != null) decodeCommitRecord(entry.journal)
      return entry
    },
    put: async (entry) => {
      const record = decodeCommitRecord(entry.journal)
      if (record.kind !== entry.kind)
        throw DeviceErrors.create('COMMIT_JOURNAL_MISMATCH', {
          message: 'Commit journal kind differs',
        })
      let completed = false
      let isRefused = false
      try {
        await storage.withTransaction(storage.base, async (tx) => {
          completed = false
          isRefused = false
          const groupStore = await storage.group(tx, groupID)
          const existing = await groupStore.commitJournal.get()
          if (existing != null) decodeCommitRecord(existing.journal)
          const deviceStore = await storage.device(tx)
          const current = await deviceStore.groups.get(groupID)
          for (const receipt of current?.receipts ?? []) decodeCommitRecord(receipt.journal)
          try {
            await hooks?.admitCommit?.(tx, createCommitAdmission({ groupID, entry, record }))
          } catch (error) {
            isRefused = !isUndecided(error)
            throw error
          }
          const records = (await storage.device(tx)).groups
          const group = await records.get(groupID)
          if (group == null)
            throw DeviceErrors.create('GROUP_RECORD_MISSING', { message: 'Group record missing' })
          const receipts = group.receipts.filter((receipt) =>
            receipt.kind === 'renew'
              ? receipt.publishID !== record.renewal?.replaces
              : receipt.outcome !== 'rebuilding',
          )
          if (
            receipts.length !== group.receipts.length &&
            !(await records.replace({ ...group, receipts }))
          )
            throw new GroupRecordConflictError(groupID)
          await groupStore.commitJournal.put(entry)
          completed = true
        })
      } catch (error) {
        if (isRefused) onRefused?.(entry)
        observe?.({
          record: entry.journal,
          evidence: { state: completed ? 'uncertain' : 'unstored', error },
        })
        throw error
      }
      observe?.({
        record: entry.journal,
        evidence: { state: 'stored', publishID: entry.publishID },
      })
    },
    readmit: async ({ publishID }) => {
      let refusal: { error: unknown } | undefined
      try {
        await storage.withTransaction(storage.base, async (tx) => {
          refusal = undefined
          const groupStore = await storage.group(tx, groupID)
          const entry = await groupStore.commitJournal.get()
          if (entry?.publishID !== publishID)
            throw DeviceErrors.create('COMMIT_JOURNAL_MISMATCH', {
              message: 'Commit journal does not hold this commit',
            })
          const record = decodeCommitRecord(entry.journal)
          try {
            await hooks?.admitCommit?.(tx, createCommitAdmission({ groupID, entry, record }))
          } catch (error) {
            refusal = { error }
            throw error
          }
        })
        return 'admitted'
      } catch (error) {
        if (refusal == null) throw error
        if (isUndecided(refusal.error)) throw refusal.error
        return 'refused'
      }
    },
    listRefused: async () => {
      const groupStore = await storage.group(storage.base, groupID)
      const refused = await groupStore.commitJournal.listRefused()
      for (const entry of refused) decodeCommitRecord(entry.journal)
      return refused
    },
    acceptRefused: async (params) =>
      (await storage.group(storage.base, groupID)).commitJournal.acceptRefused(params),
    markAccepted: async (params) =>
      (await storage.group(storage.base, groupID)).commitJournal.markAccepted(params),
    clear: async (params) => {
      let observed: { record: Uint8Array; evidence: RenewalEvidence } | undefined
      await storage.withTransaction(storage.base, async (tx) => {
        observed = undefined
        const journal = (await storage.group(tx, groupID)).commitJournal
        const entry = await journal.get()
        if (entry == null || entry.publishID !== params.publishID) return
        decodeCommitRecord(entry.journal)
        const records = (await storage.device(tx)).groups
        const group = await records.get(groupID)
        if (group == null)
          throw DeviceErrors.create('GROUP_RECORD_MISSING', { message: 'Group record missing' })
        const others = group.receipts.filter((receipt) => receipt.publishID !== entry.publishID)
        const covering = coveringReceipts({ entry, receipts: others })
        const outcome = group.installedPublishID === entry.publishID ? 'installed' : params.outcome
        const isInstalled = outcome === 'installed'
        if (isInstalled) observe?.({ record: entry.journal, evidence: { state: 'installed' } })
        else
          observed = {
            record: entry.journal,
            evidence:
              outcome === 'lost' || outcome === 'rebuilding'
                ? { state: 'beaten' }
                : { state: 'ended', outcome },
          }
        const isReported = entry.refused === true && others.length === group.receipts.length
        const receipt = isReported
          ? null
          : createCommitReceipt({
              entry,
              outcome: isInstalled ? 'lost' : outcome,
              isCovered: isInstalled || covering.length > 0,
            })
        const receipts =
          outcome === 'refused'
            ? others.map((other) => (covering.includes(other) ? { ...other, outcome } : other))
            : others
        if (receipt != null) receipts.push(receipt)
        if (!isInstalled || receipt != null) {
          if (!(await records.replace({ ...group, receipts })))
            throw new GroupRecordConflictError(groupID)
        }
        await journal.clear(params)
      })
      if (observed != null) observe?.(observed)
    },
  }
}
