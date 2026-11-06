/** Uint8Array.slice may be Buffer.slice, which aliases its input. */
export function copyBytes(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(bytes)
}
