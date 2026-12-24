import {
  encodeSignedStatement,
  type SignedTunnelStatement,
  type TunnelStatement,
  tunnelSigningInput,
} from '../tunnel-encoding.js'
import { nativeContext, nativeState } from './native-state.js'
import type { EngineContext, EngineState } from './state.js'

export type SignTunnelStatementParams = {
  state: EngineState
  context: EngineContext
  statement: TunnelStatement
}

export async function signTunnelStatement({
  state,
  context,
  statement,
}: SignTunnelStatementParams): Promise<Uint8Array> {
  const signature = await nativeContext(context).cipherSuite.signature.sign(
    nativeState(state).signaturePrivateKey,
    tunnelSigningInput(statement),
  )
  return encodeSignedStatement({ statement, signature })
}

export type VerifyTunnelStatementParams = {
  context: EngineContext
  signed: SignedTunnelStatement
  signatureKey: Uint8Array
}

export async function verifyTunnelStatement({
  context,
  signed,
  signatureKey,
}: VerifyTunnelStatementParams): Promise<boolean> {
  return await nativeContext(context).cipherSuite.signature.verify(
    signatureKey,
    tunnelSigningInput(signed.statement),
    signed.signature,
  )
}

export function engineRandomBytes(context: EngineContext, length: number): Uint8Array {
  return nativeContext(context).cipherSuite.rng.randomBytes(length)
}
