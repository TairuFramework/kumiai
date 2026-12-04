import { createNapiCrypto } from '@kokuin/crypto-napi'

export * from '@kokuin/crypto'

const crypto = createNapiCrypto()
if (crypto.backend !== 'napi') {
  throw new Error(`Native crypto binding did not load: ${crypto.failure?.reason}`)
}

export const nobleCrypto = crypto
