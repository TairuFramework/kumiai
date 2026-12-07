import { toB64 } from '@sozai/codec'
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

import {
  UnsupportedCiphersuiteError,
  UnsupportedCredentialError,
  UnsupportedEngineError,
  UnsupportedStateVersionError,
} from '../errors.js'
import { resolveMLSContext } from '../group-context.js'
import type { GroupOptions } from '../types.js'
import { ENGINE_FORMAT_TS_MLS_2, ENGINE_ID_TS_MLS } from './codec.js'
import { nativeContext } from './native-state.js'
import { MLS_CIPHERSUITE_ID } from './suites.js'

declare const keyPackageBytesBrand: unique symbol
export type KeyPackageBytes = Uint8Array & { readonly [keyPackageBytesBrand]: true }
declare const privateKeyPackageBytesBrand: unique symbol
export type PrivateKeyPackageBytes = Uint8Array & { readonly [privateKeyPackageBytesBrand]: true }
export type KeyPackageInfo = {
  ciphersuite: number
  notBefore: bigint
  notAfter: bigint
  identity: Uint8Array
  signaturePublicKey: Uint8Array
}

export function decodePublicPackage(bytes: Uint8Array): KeyPackage {
  try {
    const result = keyPackageDecoder(bytes, 0)
    if (result != null && result[1] === bytes.length) return result[0]
  } catch {}
  throw new Error('Invalid KeyPackage bytes')
}

export function keyPackageBytes(bytes: Uint8Array): KeyPackageBytes {
  const copy = new Uint8Array(bytes)
  decodePublicPackage(copy)
  return copy as KeyPackageBytes
}

export function decodePrivatePackage(bytes: Uint8Array): PrivateKeyPackage {
  if (bytes.length === 0) throw new Error('Invalid private KeyPackage envelope')
  if (bytes[0] !== 1) throw new UnsupportedStateVersionError({ version: bytes[0] as number })
  if (bytes.length < 5) throw new Error('Invalid private KeyPackage envelope')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const engineID = view.getUint16(1)
  const engineFormat = view.getUint16(3)
  if (engineID !== ENGINE_ID_TS_MLS || engineFormat !== ENGINE_FORMAT_TS_MLS_2) {
    throw new UnsupportedEngineError({ engineID, engineFormat })
  }
  if (
    bytes.length < 9 ||
    view.getUint32(5) === 0 ||
    view.getUint32(5) > 64_000_000 ||
    view.getUint32(5) !== bytes.length - 9
  )
    throw new Error('Invalid private KeyPackage envelope')

  const payload = new Uint8Array(bytes.subarray(9))
  try {
    const result = privateKeyPackageDecoder(payload, 0)
    if (result != null && result[1] === payload.length) return result[0]
  } catch {}
  throw new Error('Invalid private KeyPackage payload')
}

export function privateKeyPackageBytes(bytes: Uint8Array): PrivateKeyPackageBytes {
  const copy = new Uint8Array(bytes)
  decodePrivatePackage(copy)
  return copy as PrivateKeyPackageBytes
}

export function encodePublicPackage(value: KeyPackage): KeyPackageBytes {
  return keyPackageBytes(encode(keyPackageEncoder, value))
}

export function encodePrivatePackage(value: PrivateKeyPackage): PrivateKeyPackageBytes {
  const payload = encode(privateKeyPackageEncoder, value)
  const bytes = new Uint8Array(9 + payload.length)
  const view = new DataView(bytes.buffer)
  bytes[0] = 1
  view.setUint16(1, ENGINE_ID_TS_MLS)
  view.setUint16(3, ENGINE_FORMAT_TS_MLS_2)
  view.setUint32(5, payload.length)
  bytes.set(payload, 9)
  return privateKeyPackageBytes(bytes)
}

export function assertKeyPackageCiphersuite(keyPackage: KeyPackageBytes): void {
  if (keyPackage.length < 4) throw new Error('Invalid KeyPackage bytes')
  const ciphersuite = new DataView(
    keyPackage.buffer,
    keyPackage.byteOffset,
    keyPackage.byteLength,
  ).getUint16(2)
  if (ciphersuite !== MLS_CIPHERSUITE_ID) throw new UnsupportedCiphersuiteError({ ciphersuite })
}

export function readKeyPackageInfo(keyPackage: KeyPackageBytes): KeyPackageInfo {
  assertKeyPackageCiphersuite(keyPackage)
  const value = decodePublicPackage(keyPackage)
  if (!('identity' in value.leafNode.credential))
    throw new UnsupportedCredentialError({
      credentialType: value.leafNode.credential.credentialType,
    })
  return {
    ciphersuite: new DataView(
      keyPackage.buffer,
      keyPackage.byteOffset,
      keyPackage.byteLength,
    ).getUint16(2),
    notBefore: value.leafNode.lifetime.notBefore,
    notAfter: value.leafNode.lifetime.notAfter,
    identity: new Uint8Array(value.leafNode.credential.identity),
    signaturePublicKey: new Uint8Array(value.leafNode.signaturePublicKey),
  }
}

export type KeyPackageRefParams = { keyPackage: KeyPackageBytes } & GroupOptions
export async function keyPackageRef({
  keyPackage,
  ...options
}: KeyPackageRefParams): Promise<string> {
  const { cipherSuite } = nativeContext(await resolveMLSContext(options))
  return toB64(await makeKeyPackageRef(decodePublicPackage(keyPackage), cipherSuite.hash))
}
