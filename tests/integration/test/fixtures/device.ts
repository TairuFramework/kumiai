import { randomBytes } from 'node:crypto'
import { type CryptoOptions, createMultiKeyIdentity, type MultiKeyIdentity } from '@kokuin/token'
import { createHubRegistry, type HubRegistry } from '@kumiai/device'
import { createHubLike } from '@kumiai/hub-client'
import { sha256 } from '@noble/hashes/sha2.js'

export async function deviceIdentity({
  seed,
  crypto,
}: CryptoOptions & { seed?: number } = {}): Promise<MultiKeyIdentity> {
  return await createMultiKeyIdentity({
    writeSeed: seed == null ? randomBytes(32) : new Uint8Array(32).fill(seed),
    authoritySeed: seed == null ? randomBytes(32) : sha256(Uint8Array.of(seed, 1)),
    agreementSeed: seed == null ? randomBytes(32) : sha256(Uint8Array.of(seed, 2)),
    crypto,
  })
}

export function unpacedHubs(): HubRegistry {
  return createHubRegistry({
    create: (params) => createHubLike({ ...params, pacer: { acquire: async () => {} } }),
  })
}
