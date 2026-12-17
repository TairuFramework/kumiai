import { randomBytes } from 'node:crypto'
import { createDeviceIdentity, type MultiKeyIdentity } from '@kokuin/token'

export async function deviceIdentity(): Promise<MultiKeyIdentity> {
  return await createDeviceIdentity({
    writeSeed: randomBytes(32),
    authoritySeed: randomBytes(32),
    agreementSeed: randomBytes(32),
  })
}
