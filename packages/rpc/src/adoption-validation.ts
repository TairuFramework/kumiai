import { normalizeDID } from '@kokuin/token'
import {
  assertHubPublicKey,
  decodeSignedHubStatement,
  deriveChainID,
  verifyHubStatement,
} from '@kumiai/hub-chain'
import type { ChainNodeStatus } from '@kumiai/hub-protocol'
import type { HubChainInfo } from '@kumiai/hub-tunnel'
import { fromB64U, toB64U } from '@sozai/codec'

import { AdoptionProtocolError } from './adoption-errors.js'
import type { AdoptionRecord, ControllerKey } from './adoption-types.js'
import { CONTROLLER_KEY_ALGORITHM } from './adoption-types.js'
import type { HubController } from './crypto.js'

export function protocol(message: string): never {
  throw new AdoptionProtocolError({ message })
}
export function safeIndex(value: number): void {
  if (!Number.isSafeInteger(value) || value < 0) protocol('Invalid adoption index or epoch')
}
export function canonicalID(value: string): void {
  if (
    typeof value !== 'string' ||
    !/^[A-Za-z0-9_-]{43}$/.test(value) ||
    toB64U(fromB64U(value)) !== value
  ) {
    protocol('Invalid adoption node or chain ID')
  }
}
export function validateKey(key: ControllerKey): void {
  if (key == null || key.alg !== CONTROLLER_KEY_ALGORITHM)
    protocol('Unsupported adoption key algorithm')
  try {
    assertHubPublicKey(key.bytes)
  } catch (cause) {
    const error = new AdoptionProtocolError({ message: 'Invalid adoption public key', cause })
    throw error
  }
}
export function sameKey(
  a: Uint8Array | null | undefined,
  b: Uint8Array | null | undefined,
): boolean {
  return a == null || b == null ? a === b : toB64U(a) === toB64U(b)
}
export function validateRecord(record: AdoptionRecord): void {
  try {
    validateRecordFields(record)
  } catch (cause) {
    const id = typeof record.publishID === 'string' ? ` ${record.publishID}` : ''
    const error = new AdoptionProtocolError({
      message: `Invalid adoption record${id}: ${cause instanceof Error ? cause.message : String(cause)}`,
      cause,
    })
    throw error
  }
}
function validateRecordFields(record: AdoptionRecord): void {
  if (typeof record.publishID !== 'string' || record.publishID.length === 0)
    protocol('Missing adoption publish ID')
  if (
    typeof record.audience !== 'string' ||
    record.audience.length === 0 ||
    normalizeDID(record.audience) !== record.audience
  )
    protocol('Invalid adoption audience')
  canonicalID(record.parentNodeID)
  canonicalID(record.childNodeID)
  if (record.parentNodeID === record.childNodeID) protocol('Adoption child equals parent')
  safeIndex(record.parentEpoch)
  safeIndex(record.parentEpoch + 1)
  safeIndex(record.signerIndex)
  if (record.signerKey == null) {
    if (record.signerKey !== null || record.signerIndex !== 0 || record.handover !== null)
      protocol('Invalid controller-less adoption record')
  } else {
    validateKey(record.signerKey)
  }
  if (record.handover === undefined) protocol('Missing adoption handover field')
  if (record.handover != null) {
    safeIndex(record.handover.index)
    if (record.handover.index !== record.signerIndex + 1)
      protocol('Invalid adoption handover index')
    validateKey(record.handover.successorKey)
  }
}
export function validateInfo(info: HubChainInfo, genesis: Uint8Array): void {
  try {
    const statement = verifyHubStatement({
      signed: decodeSignedHubStatement(info.genesis),
      publicKey: genesis,
      kind: 'genesis',
    })
    if (!sameKey(statement.chainID, deriveChainID(genesis)))
      protocol('Adoption chain genesis differs')
  } catch (cause) {
    const error = new AdoptionProtocolError({ message: 'Adoption chain genesis differs', cause })
    throw error
  }
  if (
    !Array.isArray(info.handovers) ||
    info.handovers.some((value) => !(value instanceof Uint8Array))
  )
    protocol('Invalid hub handover list')
  safeIndex(info.controllerIndex)
  safeIndex(info.controllerSeq)
  if (info.controllerKey !== null)
    validateKey({ alg: CONTROLLER_KEY_ALGORITHM, bytes: info.controllerKey })
  else if (info.controllerIndex !== 0) protocol('Invalid controller-less hub index')
}
export function validateLocal(local: HubController | null): void {
  if (local === null) return
  safeIndex(local.index)
  validateKey({ alg: CONTROLLER_KEY_ALGORITHM, bytes: local.key })
  if (!Array.isArray(local.history)) protocol('Invalid controller history')
  for (const bytes of local.history) validateKey({ alg: CONTROLLER_KEY_ALGORITHM, bytes })
}
export function requestedNodes(
  info: HubChainInfo,
  ids: Array<string>,
): Map<string, ChainNodeStatus> {
  if (!Array.isArray(info.nodes) || info.nodes.length !== ids.length)
    protocol('Missing adoption node statuses')
  const nodes = new Map<string, ChainNodeStatus>()
  for (const status of info.nodes) {
    if (!ids.includes(status.nodeID) || nodes.has(status.nodeID))
      protocol('Duplicate or unrequested adoption node status')
    if (![null, 'live', 'superseded', 'dead'].includes(status.state))
      protocol('Invalid adoption node state')
    if (status.adoptedChild !== null) canonicalID(status.adoptedChild)
    if ((status.state === 'live' || status.state === null) && status.adoptedChild !== null)
      protocol('Inconsistent adoption node status')
    if (status.state === 'superseded' && status.adoptedChild === null)
      protocol('Missing adopted child')
    nodes.set(status.nodeID, structuredClone(status))
  }
  return nodes
}

export function sameRecord(a: AdoptionRecord, b: AdoptionRecord): boolean {
  return (
    a.publishID === b.publishID &&
    a.audience === b.audience &&
    a.parentNodeID === b.parentNodeID &&
    a.childNodeID === b.childNodeID &&
    a.parentEpoch === b.parentEpoch &&
    a.signerIndex === b.signerIndex &&
    sameKey(a.signerKey?.bytes, b.signerKey?.bytes) &&
    a.handover?.index === b.handover?.index &&
    sameKey(a.handover?.successorKey.bytes, b.handover?.successorKey.bytes)
  )
}
