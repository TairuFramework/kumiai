import type { CryptoProvider as KokuinCryptoProvider } from '@kokuin/crypto'
import {
  type AuthenticationService,
  type CiphersuiteName,
  type CryptoProvider,
  getCiphersuiteImpl,
  type MlsContext,
} from 'ts-mls'

import { kumiaiClientConfig } from '../group-context.js'
import { createNobleCryptoProvider } from './crypto.js'

export async function createEngineContext(params: {
  crypto?: KokuinCryptoProvider
  ciphersuiteName?: string
  engineProvider?: CryptoProvider
  authService: AuthenticationService
}): Promise<MlsContext> {
  const name = (params.ciphersuiteName ??
    'MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519') as CiphersuiteName
  const cipherSuite = await getCiphersuiteImpl(
    name,
    params.engineProvider ?? createNobleCryptoProvider({ crypto: params.crypto }),
  )
  return { cipherSuite, authService: params.authService, clientConfig: kumiaiClientConfig() }
}
