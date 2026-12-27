import type { CryptoProvider } from '@kokuin/crypto'
import { normalizeDID } from '@kokuin/token'
import {
  DEVICE_ENTRY_TYPE,
  HUB_ENTRY_TYPE,
  isLeaveValue,
  REMOVAL_ENTRY_TYPE,
  verifyLedgerEntry,
} from '@kumiai/mls'
import type { GroupPeer } from '@kumiai/rpc'

import type { DeviceProtocols } from './device-types.js'

export type OwedEntriesPeer = Pick<GroupPeer<DeviceProtocols>, 'releaseReenact'>
export type RemovalNotesParams = {
  creatorManaged: boolean
  controlled: boolean
  ownDID: string
  crypto?: CryptoProvider
}
export type WithheldEntries = {
  resent: Array<string>
  hubs: Array<string>
  leaves: Array<string>
}
export type RemovalNotes = {
  withhold(tokens: Array<string>): Promise<WithheldEntries>
  release(peer: OwedEntriesPeer): Promise<void>
}

export function createRemovalNotes({
  creatorManaged,
  controlled,
  ownDID,
  crypto,
}: RemovalNotesParams): RemovalNotes {
  const withheld = new Set<string>()
  return {
    withhold: async (tokens) => {
      if (!creatorManaged && !controlled) return { resent: tokens, hubs: [], leaves: [] }
      const resent: Array<string> = []
      const hubs: Array<string> = []
      const leaves: Array<string> = []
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
        if (controlled && entry?.type === DEVICE_ENTRY_TYPE && isLeaveValue(value)) {
          if (value.op === 'leave' && normalizeDID(entry.subject) === normalizeDID(ownDID))
            leaves.push(token)
          else withheld.add(token)
        } else if ((creatorManaged && entry?.type === REMOVAL_ENTRY_TYPE) || controllerNote)
          withheld.add(token)
        else if (controlled && entry?.type === HUB_ENTRY_TYPE) hubs.push(token)
        else resent.push(token)
      }
      return { resent, hubs, leaves }
    },
    release: async (peer) => {
      const notes = [...withheld]
      if (notes.length === 0) return
      await peer.releaseReenact(notes)
      for (const note of notes) withheld.delete(note)
    },
  }
}
