import { type ClientState, decodeClientState, encodeClientState } from '@kumiai/mls'

import { entryCapability } from '../../src/entry-capability.js'
import type { GroupKey } from '../../src/persistence-types.js'
import type { RegistryFixtureBase } from './registry.js'

export async function advanceStoredVersion(
  fixture: Pick<RegistryFixtureBase, 'device' | 'installRows'>,
  key: GroupKey,
): Promise<void> {
  const entry = entryCapability(fixture.device.groups)
  if (entry === null) throw new Error('Missing fixture entry')
  await entry.run(
    { groupID: key.groupID, mutationID: crypto.randomUUID() },
    async (reads) => {
      const record = await reads.state(key.incarnation)
      if (record === null || record.deleted) throw new Error('Missing fixture state')
      return { expected: await reads.lifetime(), value: record }
    },
    async (stores, record) => {
      await stores
        .incarnation(key.incarnation)
        .state.save({ ...record, version: record.version + 1 })
    },
  )
}

export async function setStoredProposals(
  fixture: Pick<RegistryFixtureBase, 'device' | 'installRows'>,
  key: GroupKey,
  proposals: ClientState['unappliedProposals'],
) {
  const record = await fixture.device.groups.loadState(key)
  const state =
    record === null || record.deleted || record.state === null
      ? undefined
      : decodeClientState(record.state)
  if (record === null || record.deleted || state === undefined)
    throw new Error('Missing host-owned state')
  state.unappliedProposals = proposals
  await fixture.installRows({
    key,
    state: { ...record, version: record.version + 1, state: encodeClientState(state) },
  })
}
