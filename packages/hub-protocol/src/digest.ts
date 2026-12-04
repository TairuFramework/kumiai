import { sha256 } from '@noble/hashes/sha2.js'

export function keyPackageDigest(stored: string): string {
  const bytes = sha256(new TextEncoder().encode(stored))
  return Array.from(new Uint8Array(bytes))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('')
}
