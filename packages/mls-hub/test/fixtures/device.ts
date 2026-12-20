import { randomBytes } from 'node:crypto'
import { createMultiKeyIdentity, type MultiKeyIdentity } from '@kokuin/token'

export async function randomDeviceIdentity(): Promise<MultiKeyIdentity> {
  return await createMultiKeyIdentity({
    writeSeed: randomBytes(32),
    authoritySeed: randomBytes(32),
    agreementSeed: randomBytes(32),
  })
}
