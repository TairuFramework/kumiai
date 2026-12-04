import { fromUTF, toB64U } from '@sozai/codec'

export function fixtureTopic(label: string): string {
  const bytes = new Uint8Array(32)
  bytes.set(fromUTF(label).subarray(0, 32))
  return toB64U(bytes)
}
