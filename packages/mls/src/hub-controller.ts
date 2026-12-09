import {
  decodeSignedHubStatement,
  deriveChainID,
  encodeSignedHubStatement,
  HubStatementError,
  type SignedHubStatement,
  verifyHubStatement,
} from '@kumiai/hub-chain'
import { concatBytes, equalBytes } from '@sozai/bytes'

import { type GroupAnchor, HUB_CONTROLLER_EXTENSION_TYPE, readHubAnchorKeys } from './anchor.js'
import type { GroupHandle } from './group-handle.js'

export { HUB_CONTROLLER_EXTENSION_TYPE } from './anchor.js'

function assertCount(count: number): void {
  if (count < 1 || count > 64) throw new HubStatementError('Invalid hub controller chain count')
}

export function encodeHubControllerChain(entries: Array<SignedHubStatement>): Uint8Array {
  assertCount(entries.length)
  return concatBytes([Uint8Array.of(entries.length), ...entries.map(encodeSignedHubStatement)])
}

export function decodeHubControllerChain(bytes: Uint8Array): Array<SignedHubStatement> {
  const count = bytes[0]
  if (count === undefined) throw new HubStatementError('Missing hub controller chain count')
  assertCount(count)
  const entries: Array<SignedHubStatement> = []
  let offset = 1
  for (let i = 0; i < count; i++) {
    if (offset + 2 > bytes.length) throw new HubStatementError('Truncated hub controller chain')
    const length = new DataView(bytes.buffer, bytes.byteOffset + offset, 2).getUint16(0) + 66
    entries.push(decodeSignedHubStatement(bytes.slice(offset, offset + length)))
    offset += length
  }
  if (offset !== bytes.length) throw new HubStatementError('Invalid hub controller chain length')
  return entries
}

export type VerifyHubControllerChainParams = {
  anchor: GroupAnchor
  entries: Array<SignedHubStatement>
}

export function verifyHubControllerChain({
  anchor,
  entries,
}: VerifyHubControllerChainParams): Uint8Array {
  return verifiedHubControllerChain({ anchor, entries }).key
}

function verifiedHubControllerChain({ anchor, entries }: VerifyHubControllerChainParams): {
  key: Uint8Array
  history: Array<Uint8Array>
} {
  const keys = readHubAnchorKeys(anchor)
  if (keys?.initialControllerKey == null)
    throw new HubStatementError('Missing hub controller anchor')
  assertCount(entries.length)
  const chainID = deriveChainID(keys.genesisKey)
  let current = keys.initialControllerKey
  const history = [current]
  let previousEpoch = -1
  for (const [i, signed] of entries.entries()) {
    const statement = verifyHubStatement({ signed, publicKey: current, kind: 'controllerHandover' })
    if (
      !equalBytes(statement.chainID, chainID) ||
      statement.index !== i + 1 ||
      statement.epoch <= previousEpoch
    ) {
      throw new HubStatementError('Invalid hub controller handover')
    }
    previousEpoch = statement.epoch
    current = statement.controllerKey
    history.push(current)
  }
  return { key: current, history }
}

export function readHubControllerHistory(
  handle: Pick<GroupHandle, 'anchor' | 'extensions'>,
): Array<Uint8Array> | null {
  const extensions = handle
    .extensions()
    .filter((extension) => extension.type === HUB_CONTROLLER_EXTENSION_TYPE)
  if (extensions.length > 1) throw new HubStatementError('Duplicate hub controller extension')
  const initial = readHubAnchorKeys(handle.anchor)?.initialControllerKey
  if (initial == null) return null
  const extension = extensions[0]
  if (extension != null) {
    return verifiedHubControllerChain({
      anchor: handle.anchor,
      entries: decodeHubControllerChain(extension.data),
    }).history
  }
  return [initial]
}

export function readHubControllerKey(
  handle: Pick<GroupHandle, 'anchor' | 'extensions'>,
): Uint8Array | null {
  return readHubControllerHistory(handle)?.at(-1) ?? null
}
