import { p256 } from '@noble/curves/nist.js'
import { toB64U } from '@sozai/codec'
import { createRuntime, type Runtime } from '@sozai/runtime'

export type CreateWakeKeysParams = {
  runtime?: Runtime
}

export type WakeKeys = {
  privateKey: Uint8Array
  publicKey: string
  authSecret: string
}

export function createWakeKeys(params: CreateWakeKeysParams = {}): WakeKeys {
  const runtime = params.runtime ?? createRuntime()
  const random = (length: number): Uint8Array => runtime.getRandomValues(new Uint8Array(length))

  const privateKey = p256.utils.randomSecretKey(random(p256.lengths.seed ?? 48))
  return {
    privateKey,
    publicKey: toB64U(p256.getPublicKey(privateKey, false)),
    authSecret: toB64U(random(16)),
  }
}
