import type { GroupCrypto, GroupMLS } from './crypto.js'
import { HubActivationError } from './errors.js'

export async function assertPeerAnchorConfiguration(params: {
  crypto: GroupCrypto
  mls?: GroupMLS
}): Promise<void> {
  if ((await params.crypto.hubAnchor()) != null && params.mls == null) {
    throw new HubActivationError({
      phase: 'configuration',
      cause: 'Anchored crypto requires an MLS commit lane',
    })
  }
}
