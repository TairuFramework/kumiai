import { fromUTF, toUTF } from '@sozai/codec'

export const DIRECTED_TAG_VERSION = 0x00

const VERSION_BYTES = 1
const LENGTH_BYTES = 2
const HEADER_BYTES = VERSION_BYTES + LENGTH_BYTES
const MAX_PROTOCOL_BYTES = 0xffff

export function isLegacyDirectedPayload(bytes: Uint8Array): boolean {
  return bytes.length === 0 || bytes[0] !== DIRECTED_TAG_VERSION
}

export function encodeDirectedPayload(protocol: string, frame: Uint8Array): Uint8Array {
  const name = fromUTF(protocol)
  if (name.length > MAX_PROTOCOL_BYTES) {
    throw new Error(
      `encodeDirectedPayload: protocol name is ${name.length} bytes, exceeds the ${MAX_PROTOCOL_BYTES}-byte tag limit`,
    )
  }
  const out = new Uint8Array(HEADER_BYTES + name.length + frame.length)
  out[0] = DIRECTED_TAG_VERSION
  new DataView(out.buffer).setUint16(VERSION_BYTES, name.length, false)
  out.set(name, HEADER_BYTES)
  out.set(frame, HEADER_BYTES + name.length)
  return out
}

export function decodeDirectedPayload(bytes: Uint8Array): { protocol: string; frame: Uint8Array } {
  if (bytes.length < HEADER_BYTES) {
    throw new Error('decodeDirectedPayload: buffer shorter than the tag header')
  }
  if (bytes[0] !== DIRECTED_TAG_VERSION) {
    throw new Error(`decodeDirectedPayload: unexpected version byte ${bytes[0]}`)
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const nameLength = view.getUint16(VERSION_BYTES, false)
  const frameStart = HEADER_BYTES + nameLength
  if (bytes.length < frameStart) {
    throw new Error('decodeDirectedPayload: protocol length overruns the buffer')
  }
  const protocol = toUTF(bytes.subarray(HEADER_BYTES, frameStart))
  return { protocol, frame: bytes.subarray(frameStart) }
}
