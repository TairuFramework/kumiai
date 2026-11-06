import type { GroupHandle } from '@kumiai/mls'
import { encodeLedgerEntries } from '@kumiai/rpc'

import type { ControlHandleAccess } from '../../src/access.js'
import { deriveEntryKey, sealEntries } from '../../src/crypto.js'

export async function sealDeliveredEntries(
  source: GroupHandle | Pick<ControlHandleAccess, 'read'>,
  tokens: Array<string>,
): Promise<Uint8Array> {
  const key = 'read' in source ? await source.read(deriveEntryKey) : await deriveEntryKey(source)
  try {
    return sealEntries(key, encodeLedgerEntries(tokens))
  } finally {
    key.fill(0)
  }
}
