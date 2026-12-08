import type { CryptoProvider as KokuinCryptoProvider } from '@kokuin/crypto'
import { type AuthenticationService, type CryptoProvider, getCiphersuiteImpl } from 'ts-mls'

import { UnsupportedCiphersuiteError } from '../errors.js'
import { createNobleCryptoProvider } from './crypto.js'
import { kumiaiClientConfig } from './group-context.js'
import type { NativeContext } from './native-state.js'
import type { EngineContext } from './state.js'
import { MLS_CIPHERSUITE_NAME } from './suites.js'

export async function createEngineContext(params: {
  crypto?: KokuinCryptoProvider
  ciphersuiteName?: string
  engineProvider?: CryptoProvider
  authService: AuthenticationService
}): Promise<EngineContext> {
  const name = params.ciphersuiteName ?? MLS_CIPHERSUITE_NAME
  if (name !== MLS_CIPHERSUITE_NAME) throw new UnsupportedCiphersuiteError({ ciphersuite: name })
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
