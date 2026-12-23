import { normalizeDID } from '@kokuin/token'
import { keyPackageDigest } from '@kumiai/hub-protocol'
import { toB32 } from '@sozai/codec'

export function hubAliasURL(serverDID: string): string {
  const hex = keyPackageDigest(normalizeDID(serverDID))
  const bytes = Uint8Array.from(hex.match(/../g) ?? [], (byte) => Number.parseInt(byte, 16))
  return `https://${toB32(bytes).slice(0, 52)}.kumiai-hub.invalid/`
}
