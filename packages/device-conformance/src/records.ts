import type { ConformanceCommitJournalOutcome } from '@kumiai/rpc-conformance'

type CommitKind = 'ledger' | 'invite' | 'remove'
type CommitJournalOutcome = ConformanceCommitJournalOutcome

export type ConformanceLogSource = {
  logSource: string
  hubURL: string | null
  hubStoreID: string | null
}
export type ConformanceHubChange = {
  hubURL: string
  hubStoreID: string
  serverDID: string
  readOwed: boolean
}
export type ConformanceCommitReceipt = {
  publishID: string
  outcome: Exclude<CommitJournalOutcome, 'installed'>
  kind: CommitKind
  bodies: Array<string>
  journal: Uint8Array
}
export type ConformanceGroupRecord = {
  groupID: string
  revision: number
  status: 'active' | 'removed' | 'forgotten'
  membership: number
  anchored: boolean
  anchor: Uint8Array
  hubStoreID: string | null
  designatedHubURL: string | null
  source: ConformanceLogSource | null
  hubChange: ConformanceHubChange | null
  installedPublishID: string | null
  receipts: Array<ConformanceCommitReceipt>
}
export type ConformanceGroupRecordStore = {
  get(groupID: string): Promise<ConformanceGroupRecord | null>
  list(): Promise<Array<ConformanceGroupRecord>>
  insert(record: ConformanceGroupRecord): Promise<boolean>
  replace(record: ConformanceGroupRecord): Promise<boolean>
}
export type ConformancePendingJoin = {
  requestID: string
  requestDigest: string
  keyPackage: Uint8Array
  expiresAt: number
}
export type ConformanceJoinRecord =
  | { status: 'pending'; join: ConformancePendingJoin }
  | { status: 'consumed'; inviteDigest: string; groupID: string }
export type ConformanceJoinStore = {
  put(join: ConformancePendingJoin): Promise<boolean>
  find(requestDigest: string): Promise<ConformanceJoinRecord | null>
  consume(params: {
    requestDigest: string
    inviteDigest: string
    groupID: string
    now: number
  }): Promise<boolean>
  cancel(requestID: string): Promise<boolean>
  expire(now: number): Promise<number>
}
export type ConformancePresenceProfile = {
  label: string
  availability: 'always-on' | 'interactive' | 'mobile'
  capabilities: Array<{ protocol: string; version: number; transports: Array<string> | null }>
}
export type ConformancePresenceAnnouncement = {
  groupID: string
  memberDID: string
  clock: string
  profile: ConformancePresenceProfile
}
export type ConformancePresenceStore = {
  getLocal(): Promise<{ profile: ConformancePresenceProfile | null; clock: string | null }>
  putLocal(params: { profile: ConformancePresenceProfile | null; clock: string }): Promise<void>
  putAnnouncement(announcement: ConformancePresenceAnnouncement): Promise<boolean>
  listAnnouncements(groupID: string): Promise<Array<ConformancePresenceAnnouncement>>
  deleteAnnouncement(params: { groupID: string; memberDID: string }): Promise<void>
}
export type ConformanceHubRecordStore = {
  getAddress(hubURL: string): Promise<string | null>
  setAddress(params: { hubURL: string; address: string }): Promise<void>
  getServerDID(hubURL: string): Promise<string | null>
  setServerDID(params: {
    hubURL: string
    expected: string | null
    serverDID: string
  }): Promise<boolean>
}
