import { HUB_EPOCH_KEY_LABEL } from '@kumiai/mls'

export const ENTRY_SEAL_LABEL = 'kumiai/ledger-entries/v1'

export function assertExportLabel(label: string): void {
  if (label === ENTRY_SEAL_LABEL || label === HUB_EPOCH_KEY_LABEL) {
    throw new Error(`exportSecret: label '${label}' is reserved`)
  }
}
