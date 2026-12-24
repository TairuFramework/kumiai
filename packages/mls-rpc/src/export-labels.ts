import { HUB_EPOCH_KEY_LABEL } from '@kumiai/mls'

export const ENTRY_SEAL_LABEL = 'kumiai/ledger-entries/v1'

const TUNNEL_LABEL_PREFIX = 'kumiai/tunnel/'

export function isSigningOrTunnelLabel(label: string): boolean {
  return label === HUB_EPOCH_KEY_LABEL || label.startsWith(TUNNEL_LABEL_PREFIX)
}

export function assertExportLabel(label: string): void {
  if (label === ENTRY_SEAL_LABEL || isSigningOrTunnelLabel(label)) {
    throw new Error(`exportSecret: label '${label}' is reserved`)
  }
}
