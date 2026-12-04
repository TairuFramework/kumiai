import type { CryptoProvider as KokuinCryptoProvider } from '@kokuin/crypto'
import {
  type AuthenticationService,
  type CiphersuiteName,
  type CryptoProvider,
  getCiphersuiteImpl,
} from 'ts-mls'

import { createNobleCryptoProvider } from './crypto.js'
import { kumiaiClientConfig } from './group-context.js'
import type { NativeContext } from './native-state.js'
import type { EngineContext } from './state.js'

export async function createEngineContext(params: {
  crypto?: KokuinCryptoProvider
  ciphersuiteName?: string
  engineProvider?: CryptoProvider
  authService: AuthenticationService
}): Promise<EngineContext> {
  const name = (params.ciphersuiteName ??
    'MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519') as CiphersuiteName
  const cipherSuite = await getCiphersuiteImpl(
    name,
    params.engineProvider ?? createNobleCryptoProvider({ crypto: params.crypto }),
  )
  return {
    cipherSuite,
    authService: params.authService,
    clientConfig: kumiaiClientConfig(),
  } as NativeContext as NativeContext
}
