import { createMultiKeyIdentity, type MultiKeyIdentity } from '@kokuin/token'
import { randomBytes } from '@noble/hashes/utils.js'

export async function randomDeviceIdentity(): Promise<MultiKeyIdentity> {
  return await createMultiKeyIdentity({
    writeSeed: randomBytes(32),
    authoritySeed: randomBytes(32),
    agreementSeed: randomBytes(32),
  })
}
