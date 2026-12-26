import type {
  ConformanceDeviceGroupStore,
  ConformanceDeviceStorage,
  ConformanceDeviceStore,
} from '@kumiai/device-conformance'
import type { GroupStateScopes } from '@kumiai/mls-rpc'
import type { CommitJournalStore, GroupCrypto, GroupPeerMLSParams } from '@kumiai/rpc'
import { expectTypeOf, test } from 'vitest'

import type { DeviceGroupStore, DeviceStorage, DeviceStore } from '../src/index.js'

test('storage ports serve the peer and MLS scopes', () => {
  expectTypeOf<DeviceStorage<string>>().toExtend<GroupStateScopes<string>>()
  expectTypeOf<DeviceGroupStore['commitJournal']>().toEqualTypeOf<CommitJournalStore>()
  expectTypeOf<DeviceGroupStore['recoveryJournal']>().toExtend<
    GroupPeerMLSParams['recoveryJournal']
  >()
  expectTypeOf<DeviceGroupStore['anchor']>().toExtend<GroupPeerMLSParams['anchorStore']>()
  expectTypeOf<DeviceGroupStore['appCursor']>().toExtend<GroupPeerMLSParams['appCursorStore']>()
  expectTypeOf<DeviceGroupStore['appOutbox']>().toExtend<GroupPeerMLSParams['appOutbox']>()
  expectTypeOf<DeviceGroupStore['registration']>().toExtend<
    NonNullable<GroupPeerMLSParams['registrationStore']>
  >()
  expectTypeOf<DeviceGroupStore['adoptionObligations']>().toExtend<
    NonNullable<GroupPeerMLSParams['adoptionObligations']>
  >()
  expectTypeOf<DeviceGroupStore['pendingFrames']>().toExtend<NonNullable<GroupCrypto['pending']>>()
  expectTypeOf<DeviceStorage<string>>().toExtend<ConformanceDeviceStorage<string>>()
  expectTypeOf<ConformanceDeviceStorage<string>>().toExtend<DeviceStorage<string>>()
  expectTypeOf<DeviceGroupStore>().toExtend<ConformanceDeviceGroupStore>()
  expectTypeOf<ConformanceDeviceGroupStore>().toExtend<DeviceGroupStore>()
  expectTypeOf<DeviceStore>().toExtend<ConformanceDeviceStore>()
  expectTypeOf<ConformanceDeviceStore>().toExtend<DeviceStore>()
})
