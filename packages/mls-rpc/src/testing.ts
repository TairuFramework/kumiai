import type { GroupHandle } from '@kumiai/mls'

import { deriveEntryKey, sealEntries } from './crypto.js'

export type SealHistoryEntriesParams = {
  group: GroupHandle
  entries: Uint8Array
}

/** Build a real ledger attachment without exposing its exporter key. */
export async function sealHistoryEntries({
  group,
  entries,
}: SealHistoryEntriesParams): Promise<Uint8Array> {
  const key = await deriveEntryKey({ handle: group })
  try {
    return sealEntries({ key, entries })
  } finally {
    key.fill(0)
  }
}
