import { fromUTF, toUTF } from '@sozai/codec'

import type { GroupCrypto } from './crypto.js'

export const LEDGER_ENTRIES_VERSION = 1

const VERSION_BYTES = 1
const COUNT_BYTES = 2
const HEADER_BYTES = VERSION_BYTES + COUNT_BYTES
const LENGTH_BYTES = 4

export function encodeLedgerEntries(tokens: Array<string>): Uint8Array {
  const encoded = tokens.map((token) => fromUTF(token))
  const size = encoded.reduce((total, bytes) => total + LENGTH_BYTES + bytes.length, HEADER_BYTES)
  const out = new Uint8Array(size)
  const view = new DataView(out.buffer)
  out[0] = LEDGER_ENTRIES_VERSION
  view.setUint16(VERSION_BYTES, encoded.length, true)
  let offset = HEADER_BYTES
  for (const bytes of encoded) {
    view.setUint32(offset, bytes.length, true)
    out.set(bytes, offset + LENGTH_BYTES)
    offset += LENGTH_BYTES + bytes.length
  }
  return out
}

export function decodeLedgerEntries(bytes: Uint8Array): Array<string> {
  if (bytes.length < HEADER_BYTES) {
    throw new Error('ledger entry blob is too short')
  }
  const version = bytes[0]
  if (version !== LEDGER_ENTRIES_VERSION) {
    throw new Error(`unsupported ledger entry blob version: ${version}`)
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const count = view.getUint16(VERSION_BYTES, true)
  const tokens: Array<string> = []
  let offset = HEADER_BYTES
  for (let i = 0; i < count; i++) {
    if (offset + LENGTH_BYTES > bytes.length) {
      throw new Error('ledger entry blob is truncated')
    }
    const length = view.getUint32(offset, true)
    const start = offset + LENGTH_BYTES
    if (start + length > bytes.length) {
      throw new Error('ledger entry blob is truncated')
    }
    tokens.push(toUTF(bytes.subarray(start, start + length)))
    offset = start + length
  }
  return tokens
}

export type CreateLedgerEntryResolverParams = {
  sealedEntries: Uint8Array
  openEntries: GroupCrypto['openEntries']
}

export function createLedgerEntryResolver({
  sealedEntries,
  openEntries,
}: CreateLedgerEntryResolverParams): (ids: Array<string>) => Promise<Array<string>> {
  return async (_ids: Array<string>): Promise<Array<string>> => {
    try {
      return decodeLedgerEntries(await openEntries(sealedEntries))
    } catch {
      return []
    }
  }
}
