import type { HubStore } from '@kumiai/hub-protocol'
import type { GroupStateScopes } from '@kumiai/mls-rpc'
import type {
  AdoptionObligations,
  AnchorStore,
  AppCursorStore,
  AppOutbox,
  CommitJournalStore,
  PendingAppFrames,
  RecoveryJournal,
  RegistrationStore,
} from '@kumiai/rpc'

import type { GroupRecordStore, HubRecordStore, JoinStore, PresenceStore } from './records.js'

export type DeviceStorage<TScope> = GroupStateScopes<TScope> & {
  device(scope: TScope): Promise<DeviceStore>
  group(scope: TScope, groupID: string): Promise<DeviceGroupStore>
  clearMembership(tx: TScope, groupID: string): Promise<void>
  detachSource(tx: TScope, groupID: string): Promise<void>
}
export type DeviceStore = {
  claimOwner(did: string): Promise<string>
  groups: GroupRecordStore
  joins: JoinStore
  presence: PresenceStore
  hubs: HubRecordStore
}
export type DeviceGroupStore = {
  commitJournal: CommitJournalStore
  recoveryJournal: RecoveryJournal
  anchor: AnchorStore
  appCursor: AppCursorStore
  appOutbox: AppOutbox
  pendingFrames: DevicePendingFrames
  registration: RegistrationStore
  adoptionObligations: AdoptionObligations
  localLog: LocalLogStore
}
export type DevicePendingFrames = PendingAppFrames & {
  listDetached(): Promise<Array<{ id: string; source: string; position: string }>>
}
export type LocalLogStore = Pick<
  HubStore,
  'storeID' | 'subscribe' | 'unsubscribe' | 'publish' | 'fetchTopic'
>
