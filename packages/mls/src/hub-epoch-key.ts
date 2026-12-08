import { ed25519 } from '@noble/curves/ed25519.js'

import type { GroupHandle } from './group-handle.js'

export const HUB_EPOCH_KEY_LABEL = 'kumiai/hub-epoch-key/v1'

export type HubEpochKeyPair = {
  epoch: number
  publicKey: Uint8Array
  secretKey: Uint8Array
}

export type DeriveHubEpochKeyParams = {
  handle: Pick<GroupHandle, 'exportSecret' | 'epoch'>
}

export async function deriveHubEpochKey({
  handle,
}: DeriveHubEpochKeyParams): Promise<HubEpochKeyPair> {
  const epoch = Number(handle.epoch)
  const secretKey = await handle.exportSecret({
    label: HUB_EPOCH_KEY_LABEL,
    context: new Uint8Array(),
    length: 32,
  })

  return {
    epoch,
    publicKey: ed25519.getPublicKey(secretKey),
    secretKey,
  }
}
