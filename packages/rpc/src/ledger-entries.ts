import { isCanonicalizable, type SignedEvent } from '@kokuin/controller'
import { fromUTF, toUTF } from '@sozai/codec'
import { CodedError } from '@sozai/error'

import type { GroupCrypto, SealEntriesResult } from './crypto.js'
import { PeerErrors } from './error-registry.js'

export const LEDGER_ENTRIES_VERSION = 2

const VERSION_BYTES = 1
const COUNT_BYTES = 2
const HEADER_BYTES = VERSION_BYTES + 2 * COUNT_BYTES
const LENGTH_BYTES = 4

export const COMMIT_CONTROLLER_CHAIN_PAGES = 32
export const COMMIT_CONTROLLER_CHAIN_BYTES = 4_194_304
export const COMMIT_CONTROLLER_CHAIN_EVENTS = 512
const CONTROLLER_PAGE_BYTES = 262_144
const CONTROLLER_PAGE_EVENTS = 64

export type LedgerEntries = {
  entries: Array<string>
  tokens: Array<string>
  controllerChains?: Array<Array<SignedEvent>>
}

function validateControllerChains(value: unknown): asserts value is Array<Array<SignedEvent>> {
  if (!Array.isArray(value)) throw new Error('malformed controller chains')
  let events = 0
  let pages = 0
  let bytes = 0
  for (const chain of value) {
    if (!Array.isArray(chain) || chain.length === 0) throw new Error('malformed controller chain')
    events += chain.length
    if (events > COMMIT_CONTROLLER_CHAIN_EVENTS)
      throw new Error('controller evidence exceeds events limit')
    let pageBytes = 64
    let pageEvents = 0
    pages++
    for (const signed of chain) {
      if (
        signed == null ||
        typeof signed !== 'object' ||
        Object.keys(signed).some((key) => !['event', 'sigs', 'recoveryKey'].includes(key)) ||
        !Array.isArray(signed.sigs) ||
        signed.sigs.some((sig: unknown) => typeof sig !== 'string') ||
        (signed.recoveryKey !== undefined && typeof signed.recoveryKey !== 'string') ||
        signed.event == null ||
        typeof signed.event !== 'object' ||
        signed.event.v !== 1 ||
        !['icp', 'rot'].includes(signed.event.t) ||
        !Number.isSafeInteger(signed.event.s) ||
        signed.event.s < 0 ||
        !Number.isSafeInteger(signed.event.g) ||
        signed.event.g < 0 ||
        typeof signed.event.crit !== 'boolean' ||
        !isCanonicalizable({ value: signed.event })
      )
        throw new Error('malformed controller event')
      const size = fromUTF(JSON.stringify(JSON.stringify(signed))).length + 1
      if (
        pageEvents === CONTROLLER_PAGE_EVENTS ||
        (pageEvents > 0 && pageBytes + size > CONTROLLER_PAGE_BYTES)
      ) {
        bytes += pageBytes
        pageBytes = 64
        pageEvents = 0
        pages++
      }
      pageEvents++
      pageBytes += size
    }
    bytes += pageBytes
  }
  if (pages > COMMIT_CONTROLLER_CHAIN_PAGES)
    throw new Error('controller evidence exceeds pages limit')
  if (bytes > COMMIT_CONTROLLER_CHAIN_BYTES)
    throw new Error('controller evidence exceeds bytes limit')
}

export function encodeLedgerEntries({
  entries,
  tokens,
  controllerChains = [],
}: LedgerEntries): Uint8Array {
  if (entries.length > 65535 || tokens.length > 65535)
    throw new Error('too many ledger blob values')
  validateControllerChains(controllerChains)
  const evidence = fromUTF(JSON.stringify(controllerChains))
  const encoded = [...entries, ...tokens].map((token) => fromUTF(token))
  const size = encoded.reduce(
    (total, bytes) => total + LENGTH_BYTES + bytes.length,
    HEADER_BYTES + LENGTH_BYTES + evidence.length,
  )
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
  view.setUint32(offset, evidence.length, true)
  out.set(evidence, offset + LENGTH_BYTES)
  return out
}

export class MalformedCommitCompanionError extends CodedError {
  override name = 'MalformedCommitCompanionError'
  constructor(message = '', options?: ErrorOptions) {
    super(PeerErrors.params('COMMIT_COMPANION_MALFORMED', { ...options, message }))
  }
}

export type SealCommitCompanionParams = {
  sealEntries: GroupCrypto['sealEntries']
  entries: Array<string>
  tokens: Array<string>
  controllerChains?: Array<Array<SignedEvent>>
}

export async function sealCommitCompanion({
  sealEntries,
  entries,
  tokens,
  controllerChains,
}: SealCommitCompanionParams): Promise<SealEntriesResult> {
  return await sealEntries(encodeLedgerEntries({ entries, tokens, controllerChains }))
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

function parseEvidence(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
  } catch {
    // biome-ignore lint/style/useErrorCause: the parser's error quotes the input.
    throw new Error('controller evidence is not valid JSON')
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
  if (offset + LENGTH_BYTES > bytes.length) throw new Error('controller evidence is truncated')
  const length = view.getUint32(offset, true)
  offset += LENGTH_BYTES
  if (length > COMMIT_CONTROLLER_CHAIN_BYTES)
    throw new Error('controller evidence exceeds bytes limit')
  if (offset + length !== bytes.length) throw new Error('controller evidence has invalid length')
  const controllerChains = parseEvidence(bytes.subarray(offset))
  validateControllerChains(controllerChains)
  return {
    entries: tokens.slice(0, entryCount),
    tokens: tokens.slice(entryCount),
    controllerChains,
  }
}

export type CreateLedgerEntryResolverParams = {
  sealedEntries: Uint8Array
  openEntries: GroupCrypto['openEntries']
}

export type CommitEntryResolvers = {
  resolveLedgerEntries: (ids: Array<string>) => Promise<Array<string>>
  resolveCarriedTokens: () => Promise<Array<string>>
  resolveControllerChains: () => Promise<Array<Array<SignedEvent>>>
}

export type CommitCompanion = {
  resolvers: CommitEntryResolvers
  isMalformed: () => boolean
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

export function createCommitEntryResolvers(
  params: CreateLedgerEntryResolverParams,
): CommitEntryResolvers {
  return openCommitCompanion(params).resolvers
}

export function openCommitCompanion({
  sealedEntries,
  openEntries,
}: CreateLedgerEntryResolverParams): CommitCompanion {
  let malformed = false
  let decoded: Promise<LedgerEntries> | undefined
  const resolve = (): Promise<LedgerEntries> => {
    decoded ??= Promise.resolve()
      .then(() => openEntries(sealedEntries))
      .then(decodeLedgerEntries)
      .catch((error: unknown) => {
        malformed = PeerErrors.isDirect(error, 'COMMIT_COMPANION_MALFORMED')
        throw error
      })
    return decoded
  }
  return {
    isMalformed: () => malformed,
    resolvers: {
      async resolveLedgerEntries(_ids: Array<string>): Promise<Array<string>> {
        try {
          return (await resolve()).entries
        } catch {
          return []
        }
      },
      async resolveControllerChains(): Promise<Array<Array<SignedEvent>>> {
        return (await resolve()).controllerChains ?? []
      },
      async resolveCarriedTokens(): Promise<Array<string>> {
        return (await resolve()).tokens
      },
    },
  }
}
