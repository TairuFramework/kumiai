import type { CommitJournalOutcome, CommitKind } from '@kumiai/rpc'

export type LogSource = { logSource: string; hubURL: string | null; hubStoreID: string | null }
export type HubChange = {
  hubURL: string
  hubStoreID: string
  serverDID: string
  readOwed: boolean
}
export type CommitReceipt = {
  publishID: string
  outcome: Exclude<CommitJournalOutcome, 'installed'>
  kind: CommitKind
  bodies: Array<string>
  journal: Uint8Array
}
export type GroupRecord = {
  groupID: string
  revision: number
  status: 'active' | 'removed' | 'forgotten'
  membership: number
  anchored: boolean
  anchor: Uint8Array
  hubStoreID: string | null
  designatedHubURL: string | null
  hubServerDIDHint?: string
  source: LogSource | null
  hubChange: HubChange | null
  installedPublishID: string | null
  receipts: Array<CommitReceipt>
}
export type GroupRecordStore = {
  get(groupID: string): Promise<GroupRecord | null>
  list(): Promise<Array<GroupRecord>>
  insert(record: GroupRecord): Promise<boolean>
  replace(record: GroupRecord): Promise<boolean>
}
export type PendingJoin = {
  requestID: string
  requestDigest: string
  keyPackage: Uint8Array
  expiresAt: number
}
export type JoinRecord =
  | { status: 'pending'; join: PendingJoin }
  | { status: 'consumed'; inviteDigest: string; groupID: string }
export type JoinStore = {
  put(join: PendingJoin): Promise<boolean>
  find(requestDigest: string): Promise<JoinRecord | null>
  consume(params: {
    requestDigest: string
    inviteDigest: string
    groupID: string
    now: number
  }): Promise<boolean>
  cancel(requestID: string): Promise<boolean>
  expire(now: number): Promise<number>
}
export type PresenceProfile = {
  label: string
  availability: 'always-on' | 'interactive' | 'mobile'
  capabilities: Array<{ protocol: string; version: number; transports: Array<string> | null }>
}
export type PresenceAnnouncement = {
  groupID: string
  memberDID: string
  clock: string
  profile: PresenceProfile
}
export type PresenceStore = {
  getLocal(): Promise<{ profile: PresenceProfile | null; clock: string | null }>
  putLocal(params: { profile: PresenceProfile | null; clock: string }): Promise<void>
  putAnnouncement(announcement: PresenceAnnouncement): Promise<boolean>
  listAnnouncements(groupID: string): Promise<Array<PresenceAnnouncement>>
  deleteAnnouncement(params: { groupID: string; memberDID: string }): Promise<void>
}
export type HubRecordStore = {
  getAddress(hubURL: string): Promise<string | null>
  setAddress(params: { hubURL: string; address: string }): Promise<void>
  getServerDID(hubURL: string): Promise<string | null>
  setServerDID(params: {
    hubURL: string
    expected: string | null
    serverDID: string
  }): Promise<boolean>
}
