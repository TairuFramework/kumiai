import type { HubStore } from '@kumiai/hub-protocol'
import type {
  ConformanceAdoptionObligations,
  ConformanceAnchorStore,
  ConformanceAppCursorStore,
  ConformanceAppOutbox,
  ConformanceCommitJournal,
  ConformanceGroupStateScopes,
  ConformancePendingAppFrame,
  ConformanceRecoveryJournal,
  ConformanceRegistrationStore,
} from '@kumiai/rpc-conformance'

import type {
  ConformanceGroupRecordStore,
  ConformanceHubRecordStore,
  ConformanceJoinStore,
  ConformancePresenceStore,
} from './records.js'
export type ConformanceDeviceStorage<TScope> = ConformanceGroupStateScopes<TScope> & {
  device(scope: TScope): Promise<ConformanceDeviceStore>
  group(scope: TScope, groupID: string): Promise<ConformanceDeviceGroupStore>
  clearMembership(tx: TScope, groupID: string): Promise<void>
  detachSource(tx: TScope, groupID: string): Promise<void>
}
export type ConformanceDeviceStore = {
  claimOwner(did: string): Promise<string>
  groups: ConformanceGroupRecordStore
  joins: ConformanceJoinStore
  presence: ConformancePresenceStore
  hubs: ConformanceHubRecordStore
}
export type ConformanceDeviceGroupStore = {
  commitJournal: ConformanceCommitJournal
  recoveryJournal: ConformanceRecoveryJournal
  anchor: ConformanceAnchorStore
  appCursor: ConformanceAppCursorStore
  appOutbox: ConformanceAppOutbox
  pendingFrames: ConformanceDevicePendingFrames
  registration: ConformanceRegistrationStore
  adoptionObligations: ConformanceAdoptionObligations
  localLog: ConformanceLocalLogStore
}
export type ConformanceDevicePendingFrames = {
  list(): Promise<Array<ConformancePendingAppFrame>>
  complete(id: string): Promise<void>
} & {
  listDetached(): Promise<Array<{ id: string; source: string; position: string }>>
}
export type ConformanceLocalLogStore = Pick<
  HubStore,
  'storeID' | 'subscribe' | 'unsubscribe' | 'publish' | 'fetchTopic'
>
