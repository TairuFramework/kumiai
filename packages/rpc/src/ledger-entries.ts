import { fromUTF, toUTF } from '@sozai/codec'

import type { GroupCrypto, SealEntriesResult } from './crypto.js'

export const LEDGER_ENTRIES_VERSION = 1

const VERSION_BYTES = 1
const COUNT_BYTES = 2
const HEADER_BYTES = VERSION_BYTES + 2 * COUNT_BYTES
const LENGTH_BYTES = 4

export type LedgerEntries = { entries: Array<string>; tokens: Array<string> }

export function encodeLedgerEntries({ entries, tokens }: LedgerEntries): Uint8Array {
  if (entries.length > 65535 || tokens.length > 65535)
    throw new Error('too many ledger blob values')
  const encoded = [...entries, ...tokens].map((token) => fromUTF(token))
  const size = encoded.reduce((total, bytes) => total + LENGTH_BYTES + bytes.length, HEADER_BYTES)
  const out = new Uint8Array(size)
  const view = new DataView(out.buffer)
  out[0] = LEDGER_ENTRIES_VERSION
  view.setUint16(VERSION_BYTES, entries.length, true)
  view.setUint16(VERSION_BYTES + COUNT_BYTES, tokens.length, true)
  let offset = HEADER_BYTES
  for (const bytes of encoded) {
    view.setUint32(offset, bytes.length, true)
    out.set(bytes, offset + LENGTH_BYTES)
    offset += LENGTH_BYTES + bytes.length
  }
  return out
}

export class MalformedCommitCompanionError extends Error {
  name = 'MalformedCommitCompanionError'
}

export type SealCommitCompanionParams = {
  sealEntries: GroupCrypto['sealEntries']
  entries: Array<string>
  tokens: Array<string>
}

export async function sealCommitCompanion({
  sealEntries,
  entries,
  tokens,
}: SealCommitCompanionParams): Promise<SealEntriesResult> {
  return await sealEntries(encodeLedgerEntries({ entries, tokens }))
}

export function decodeLedgerEntries(bytes: Uint8Array): LedgerEntries {
  try {
    return decodeCompanionPayload(bytes)
  } catch (error) {
    throw new MalformedCommitCompanionError(
      error instanceof Error ? error.message : String(error),
      { cause: error },
    )
  }
}

function decodeCompanionPayload(bytes: Uint8Array): LedgerEntries {
  if (bytes.length < HEADER_BYTES) {
    throw new Error('ledger entry blob is too short')
  }
  const version = bytes[0]
  if (version !== LEDGER_ENTRIES_VERSION) {
    throw new Error(`unsupported ledger entry blob version: ${version}`)
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const entryCount = view.getUint16(VERSION_BYTES, true)
  const count = entryCount + view.getUint16(VERSION_BYTES + COUNT_BYTES, true)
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
  if (offset !== bytes.length) throw new Error('ledger entry blob has trailing bytes')
  return { entries: tokens.slice(0, entryCount), tokens: tokens.slice(entryCount) }
}

export type CreateLedgerEntryResolverParams = {
  sealedEntries: Uint8Array
  openEntries: GroupCrypto['openEntries']
}

type CommitEntryResolvers = {
  resolveLedgerEntries: (ids: Array<string>) => Promise<Array<string>>
  resolveCarriedTokens: () => Promise<Array<string>>
}

export function createLedgerEntryResolver({
  sealedEntries,
  openEntries,
}: CreateLedgerEntryResolverParams): (ids: Array<string>) => Promise<Array<string>> {
  return createCommitEntryResolvers({ sealedEntries, openEntries }).resolveLedgerEntries
}

export function createCarriedTokenResolver({
  sealedEntries,
  openEntries,
}: CreateLedgerEntryResolverParams): () => Promise<Array<string>> {
  return createCommitEntryResolvers({ sealedEntries, openEntries }).resolveCarriedTokens
}

export function createCommitEntryResolvers({
  sealedEntries,
  openEntries,
}: CreateLedgerEntryResolverParams): CommitEntryResolvers {
  let decoded: Promise<LedgerEntries> | undefined
  const resolve = (): Promise<LedgerEntries> => {
    decoded ??= Promise.resolve()
      .then(() => openEntries(sealedEntries))
      .then(decodeLedgerEntries)
    return decoded
  }
  return {
    async resolveLedgerEntries(_ids: Array<string>): Promise<Array<string>> {
      try {
        return (await resolve()).entries
      } catch {
        return []
      }
    },
    async resolveCarriedTokens(): Promise<Array<string>> {
      return (await resolve()).tokens
    },
  }
}
