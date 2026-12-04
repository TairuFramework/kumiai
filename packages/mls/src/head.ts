import { sha256 } from '@noble/hashes/sha2.js'
import { concatBytes } from '@noble/hashes/utils.js'
import { equalBytes } from '@sozai/bytes'
import { type GroupContextExtension, makeCustomExtension } from 'ts-mls'

import { LEDGER_HEAD_EXTENSION_TYPE } from './anchor.js'
import type { GroupHandle } from './group.js'

export const LEDGER_HEAD_VERSION = 1

const DOMAIN = new TextEncoder().encode('kumiai/mls/ledger-head/v1')

const utf8 = new TextEncoder()

const SHA256_LENGTH = 32

export type LedgerHead = { v: number; head: Uint8Array }

export type LedgerIncompleteErrorParams = {
  expected: Uint8Array
  actual: Uint8Array
}

export class LedgerIncompleteError extends Error {
  #expected: Uint8Array
  #actual: Uint8Array

  constructor({ expected, actual }: LedgerIncompleteErrorParams) {
    super('recomputed ledger head does not match the authenticated head')
    this.name = 'LedgerIncompleteError'
    this.#expected = expected
    this.#actual = actual
  }

  get expectedHead(): Uint8Array {
    return this.#expected
  }

  get actualHead(): Uint8Array {
    return this.#actual
  }
}

function frameID(id: string): Uint8Array {
  const bytes = utf8.encode(id)
  const framed = new Uint8Array(4 + bytes.length)
  const view = new DataView(framed.buffer)
  view.setUint32(0, bytes.length, false)
  framed.set(bytes, 4)
  return framed
}

export function genesisHead(groupID: string): Uint8Array {
  return sha256(concatBytes(DOMAIN, utf8.encode(groupID)))
}

export type ExtendHeadParams = {
  head: Uint8Array
  entryIDs: Array<string>
}

export function extendHead({ head, entryIDs }: ExtendHeadParams): Uint8Array {
  let acc = head
  for (const id of entryIDs) {
    acc = sha256(concatBytes(acc, frameID(id)))
  }
  return acc
}

export type ComputeHeadParams = {
  groupID: string
  entryIDs: Array<string>
}

export function computeHead({ groupID, entryIDs }: ComputeHeadParams): Uint8Array {
  return extendHead({ head: genesisHead(groupID), entryIDs })
}

export function encodeLedgerHead(head: Uint8Array): Uint8Array {
  const bytes = new Uint8Array(1 + head.length)
  bytes[0] = LEDGER_HEAD_VERSION
  bytes.set(head, 1)
  return bytes
}

export function decodeLedgerHead(bytes: Uint8Array): LedgerHead | null {
  if (bytes.length !== 1 + SHA256_LENGTH || bytes[0] !== LEDGER_HEAD_VERSION) {
    return null
  }
  return { v: LEDGER_HEAD_VERSION, head: bytes.slice(1) }
}

export function buildLedgerHeadExtension(head: Uint8Array): GroupContextExtension {
  return makeCustomExtension({
    extensionType: LEDGER_HEAD_EXTENSION_TYPE,
    extensionData: encodeLedgerHead(head),
  })
}

function findHeadExtension(handle: GroupHandle): GroupContextExtension | undefined {
  return handle.state.groupContext.extensions.find(
    (ext) => ext.extensionType === LEDGER_HEAD_EXTENSION_TYPE,
  )
}

export function readLedgerHeadExtension(handle: GroupHandle): GroupContextExtension | null {
  return findHeadExtension(handle) ?? null
}

export function readLedgerHead(handle: GroupHandle): LedgerHead | null {
  const extension = findHeadExtension(handle)
  if (extension == null) {
    return null
  }
  const data = extension.extensionData
  const head = data instanceof Uint8Array ? decodeLedgerHead(data) : null
  if (head == null) {
    throw new Error('ledger head extension present but could not be decoded')
  }
  return head
}

export type HeadsMatchParams = {
  expected: Uint8Array
  actual: Uint8Array
}

export function headsMatch({ expected, actual }: HeadsMatchParams): boolean {
  return equalBytes(expected, actual)
}

export type AssertHeadMatchesParams = {
  expected: Uint8Array
  actual: Uint8Array
}

export function assertHeadMatches({ expected, actual }: AssertHeadMatchesParams): void {
  if (!headsMatch({ expected, actual })) {
    throw new LedgerIncompleteError({ expected, actual })
  }
}
