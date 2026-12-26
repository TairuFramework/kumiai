import type { CryptoProvider } from '@kokuin/crypto'
import { DEVICE_ENTRY_TYPE, REMOVAL_ENTRY_TYPE, verifyLedgerEntry } from '@kumiai/mls'
import type { GroupPeer } from '@kumiai/rpc'

import type { DeviceProtocols } from './device-types.js'

export type OwedEntriesPeer = Pick<GroupPeer<DeviceProtocols>, 'releaseReenact'>
export type RemovalNotesParams = {
  creatorManaged: boolean
  controlled: boolean
  crypto?: CryptoProvider
}
export type RemovalNotes = {
  withhold(tokens: Array<string>): Promise<Array<string>>
  release(peer: OwedEntriesPeer): Promise<void>
}

export function createRemovalNotes({
  creatorManaged,
  controlled,
  crypto,
}: RemovalNotesParams): RemovalNotes {
  const withheld = new Set<string>()
  return {
    withhold: async (tokens) => {
      if (!creatorManaged && !controlled) return tokens
      const others: Array<string> = []
      for (const token of tokens) {
        const verified = await verifyLedgerEntry({ token, crypto })
        const entry = verified?.entry
        const value = entry?.value
        const controllerNote =
          controlled &&
          entry?.type === DEVICE_ENTRY_TYPE &&
          value != null &&
          typeof value === 'object' &&
          'op' in value &&
          (value.op === 'log' ||
            value.op === 'revoke' ||
            value.op === 'reset' ||
            (value.op === 'clock' && (!('attest' in value) || value.attest !== true)))
        if ((creatorManaged && entry?.type === REMOVAL_ENTRY_TYPE) || controllerNote)
          withheld.add(token)
        else others.push(token)
      }
      return others
    },
    release: async (peer) => {
      const notes = [...withheld]
      if (notes.length === 0) return
      await peer.releaseReenact(notes)
      for (const note of notes) withheld.delete(note)
    },
  }
}
