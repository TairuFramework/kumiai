import { fromB64, toB64 } from '@sozai/codec'
import {
  encode,
  type KeyPackage,
  keyPackageDecoder,
  keyPackageEncoder,
  makeKeyPackageRef,
  type PrivateKeyPackage,
  privateKeyPackageDecoder,
  privateKeyPackageEncoder,
} from 'ts-mls'

import { resolveMlsContext } from './group-context.js'
import type { GroupOptions } from './types.js'

export function encodeKeyPackage(keyPackage: KeyPackage): string {
  return toB64(encode(keyPackageEncoder, keyPackage))
}

export function decodeKeyPackage(encoded: string): KeyPackage | null {
  let bytes: Uint8Array
  try {
    bytes = fromB64(encoded)
  } catch {
    return null
  }
  if (toB64(bytes) !== encoded) return null
  let decoded: ReturnType<typeof keyPackageDecoder>
  try {
    decoded = keyPackageDecoder(bytes, 0)
  } catch {
    return null
  }
  if (decoded == null || decoded[1] !== bytes.length) return null
  return decoded[0]
}

export function encodePrivateKeyPackage(privatePackage: PrivateKeyPackage): string {
  return toB64(encode(privateKeyPackageEncoder, privatePackage))
}

export function decodePrivateKeyPackage(encoded: string): PrivateKeyPackage | null {
  let bytes: Uint8Array
  try {
    bytes = fromB64(encoded)
  } catch {
    return null
  }
  if (toB64(bytes) !== encoded) return null
  let decoded: ReturnType<typeof privateKeyPackageDecoder>
  try {
    decoded = privateKeyPackageDecoder(bytes, 0)
  } catch {
    return null
  }
  if (decoded == null || decoded[1] !== bytes.length) return null
  return decoded[0]
}

export type KeyPackageRefParams = {
  keyPackage: KeyPackage
} & GroupOptions

export async function keyPackageRef({
  keyPackage,
  ...options
}: KeyPackageRefParams): Promise<string> {
  const { cipherSuite } = await resolveMlsContext(options)
  return toB64(await makeKeyPackageRef(keyPackage, cipherSuite.hash))
}
