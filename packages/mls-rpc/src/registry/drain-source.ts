import { decodeClientState } from '@kumiai/mls'

import type { EntryCapability } from '../entry-capability.js'
import { isStoredOpenFailure } from '../persistence-codec.js'
import type { GroupKey, GroupTransaction } from '../persistence-types.js'

/** Shared by initial switch admission and subsequent readability probes. */
export async function readDrainSource(
  entry: Pick<EntryCapability<GroupTransaction>, 'read'>,
  key: GroupKey,
): Promise<{ unreadable: boolean; historicalEpochs: Array<number> }> {
  const state = await entry
    .read(key.groupID, (reads) => reads.state(key.incarnation))
    .catch((error: unknown) => {
      if (!isStoredOpenFailure(error)) throw error
      return null
    })
  try {
    const decoded =
      state != null && !state.deleted && state.state !== null
        ? decodeClientState(state.state)
        : undefined
    return {
      unreadable: decoded === undefined,
      historicalEpochs: Array.from(decoded?.historicalReceiverData.keys() ?? [], Number),
    }
  } catch {
    return { unreadable: true, historicalEpochs: [] }
  }
}
