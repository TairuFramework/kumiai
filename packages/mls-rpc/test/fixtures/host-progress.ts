import { encodeClientState, type GroupHandle, ownApplicationGeneration } from '@kumiai/mls'

import type { GroupKey } from '../../src/persistence-types.js'
import type { RegistryFixtureBase } from './registry.js'

/** Explicit host-owned test setup; this never obtains an engine from managed access. */
export async function persistHostProgress(
  fixture: Pick<RegistryFixtureBase, 'device' | 'installRows'>,
  key: GroupKey,
  handle: GroupHandle,
) {
  const record = await fixture.device.groups.loadState(key)
  if (record === null || record.deleted || record.epoch !== Number(handle.epoch))
    throw new Error('Host progress requires the installed epoch')
  await fixture.installRows({
    key,
    state: {
      ...record,
      version: record.version + 1,
      state: encodeClientState(handle.state),
      senderHWM: Math.max(record.senderHWM, ownApplicationGeneration(handle.state)),
    },
  })
}
