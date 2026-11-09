import type { GroupHandle } from '@kumiai/mls'
import { encodeLedgerEntries } from '@kumiai/rpc'

import type { UnmanagedControlHandleAccess } from '../../src/access.js'
import { deriveEntryKey, sealEntries } from '../../src/crypto.js'

export async function sealDeliveredEntries(
  source: GroupHandle | Pick<UnmanagedControlHandleAccess, 'read'>,
  tokens: Array<string>,
): Promise<Uint8Array> {
  const key =
    'read' in source
      ? await source.read((handle) => deriveEntryKey({ handle }))
      : await deriveEntryKey({ handle: source })
  try {
    return sealEntries({ key, entries: encodeLedgerEntries(tokens) })
  } finally {
    key.fill(0)
  }
}
