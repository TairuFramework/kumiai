import { type CryptoProvider, nobleCrypto } from '@kokuin/crypto'
import { ed25519 } from '@noble/curves/ed25519.js'
import { LRUCache } from '@sozai/cache'
import { toB64U } from '@sozai/codec'

import type { GroupHandle } from './group-handle.js'

export const HUB_EPOCH_KEY_LABEL = 'kumiai/hub-epoch-key/v1'

const HUB_EPOCH_PUBLIC_KEYS = new LRUCache<string, Uint8Array>({ maxEntries: 256 })

export type HubEpochKeyPair = {
  epoch: number
  publicKey: Uint8Array
  secretKey: Uint8Array
}

export type DeriveHubEpochKeyParams = {
  handle: Pick<GroupHandle, 'exportSecret' | 'epoch'> & { crypto?: CryptoProvider }
}

async function hubEpochPublicKey(
  secretKey: Uint8Array,
  crypto: CryptoProvider,
): Promise<Uint8Array> {
  const id = toB64U(await crypto.blake3({ input: secretKey, dkLen: 32 }))
  let publicKey = HUB_EPOCH_PUBLIC_KEYS.get(id)
  if (publicKey == null) {
    publicKey = ed25519.getPublicKey(secretKey)
    HUB_EPOCH_PUBLIC_KEYS.set(id, publicKey)
  }
  return publicKey.slice()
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
    publicKey: await hubEpochPublicKey(secretKey, handle.crypto ?? nobleCrypto),
    secretKey,
  }
}
