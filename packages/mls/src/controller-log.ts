import {
  type ControllerLog,
  deviceRevokeIndices,
  digestOf,
  type FoldResult,
  foldLog,
  pruneLog,
  type SignedEvent,
} from '@kokuin/controller'
import { type CryptoOptions, normalizeDID } from '@kokuin/token'

import type { ControllerBinding } from './credential.js'
import {
  type ControllerHeadResolutionOptions,
  createControllerHeadCache,
} from './embedded-resolver.js'
import type { YieldOptions } from './types.js'

export const CHAIN_REVOKE_REFUSED = 'chain revoke refused'

export function asControllerLog(chain: ReadonlyArray<SignedEvent>): ControllerLog {
  return { chain: [...chain], events: [] }
}

export function currentChainSegment(chain: ReadonlyArray<SignedEvent>): Array<SignedEvent> {
  const generation = chain.at(-1)?.event.g
  return chain.filter(({ event }, index) => index === 0 || event.g === generation)
}

export function currentControllerBinding(binding: ControllerBinding): ControllerBinding {
  return { ...binding, head: { ...binding.head } }
}

export function hasChainRevoke(chain: ReadonlyArray<unknown>): boolean {
  return chain.some((signed) => {
    if (signed == null || typeof signed !== 'object' || !('event' in signed)) return false
    const event = signed.event
    return event != null && typeof event === 'object' && 't' in event && event.t === 'rev'
  })
}

export type FoldChainParams = {
  did: string
  chain: ReadonlyArray<SignedEvent>
  options?: ControllerHeadResolutionOptions & CryptoOptions & YieldOptions
}

export async function foldChain({ did, chain, options }: FoldChainParams): Promise<FoldResult> {
  return foldControllerLog({ did, log: asControllerLog(chain), options })
}

export type FoldControllerLogParams = {
  did: string
  log: ControllerLog
  options?: ControllerHeadResolutionOptions & CryptoOptions & YieldOptions
}

export async function foldControllerLog({
  did,
  log,
  options,
}: FoldControllerLogParams): Promise<FoldResult> {
  if (hasChainRevoke(log.chain)) {
    const index = log.chain.findIndex((signed) => hasChainRevoke([signed]))
    return { ok: false, reason: CHAIN_REVOKE_REFUSED, index }
  }
  return foldLog({ ...options, foldScope: options?.controllerHeadCache, did: did, input: log })
}

export type RevokeIndicesParams = {
  did: string
  chain: ReadonlyArray<SignedEvent>
  subject: string
  options?: ControllerHeadResolutionOptions & CryptoOptions & YieldOptions
}

export async function revokeIndices({
  did,
  chain,
  subject,
  options,
}: RevokeIndicesParams): Promise<Array<number>> {
  return deviceRevokeIndices({
    ...options,
    foldScope: options?.controllerHeadCache,
    did: did,
    chain: [...chain],
    subject: subject,
  })
}

export type MemberDropIndicesParams = {
  did: string
  chain: ReadonlyArray<SignedEvent>
  add: string
} & CryptoOptions &
  YieldOptions

export async function memberDropIndices({
  did,
  chain,
  add,
  ...options
}: MemberDropIndicesParams): Promise<Array<number>> {
  chain = currentChainSegment(chain)
  const folded = await foldChain({ did, chain, options })
  if (!folded.ok) return []
  const indices: Array<number> = []
  for (let index = 1; index < chain.length; index++) {
    const state = folded.states[index]
    const prior = folded.states[index - 1]
    if (
      chain[index]?.event.t === 'rot' &&
      state != null &&
      prior != null &&
      state.gen === prior.gen &&
      prior.members.has(add) &&
      !prior.members.get(add)?.removed &&
      !state.members.has(add)
    )
      indices.push(index)
  }
  return indices
}

export type MemberTombstoneIndicesParams = {
  did: string
  chain: ReadonlyArray<SignedEvent>
  add: string
  member: string
  options?: ControllerHeadResolutionOptions & CryptoOptions & YieldOptions
}

export async function memberTombstoneIndices({
  did,
  chain,
  add,
  member,
  options,
}: MemberTombstoneIndicesParams): Promise<Array<number>> {
  const folded = await foldChain({ did, chain, options })
  if (!folded.ok) return []
  const indices: Array<number> = []
  for (let index = 1; index < chain.length; index++) {
    const state = folded.states[index]
    const prior = folded.states[index - 1]
    if (
      chain[index]?.event.t === 'rot' &&
      state != null &&
      prior != null &&
      state.gen === prior.gen &&
      prior.tombstones?.has(add) !== true &&
      normalizeDID(state.tombstones?.get(add)?.did ?? '') === normalizeDID(member)
    )
      indices.push(index)
  }
  return indices
}

export type ClosureOfParams = {
  did: string
  log: ControllerLog
  targets: ReadonlyArray<string>
  options?: ControllerHeadResolutionOptions & CryptoOptions & YieldOptions
}

export async function closureOf({
  did,
  log,
  targets,
  options,
}: ClosureOfParams): Promise<ControllerLog | undefined> {
  options = {
    ...options,
    controllerHeadCache: options?.controllerHeadCache ?? createControllerHeadCache(),
  }
  const folded = await foldControllerLog({ did, log, options })
  if (!folded.ok || folded.head.saturated) return undefined
  const applied = new Set(folded.applied)
  if (targets.some((digest) => !applied.has(digest))) return undefined

  const needed = new Set(targets)
  const events: ControllerLog['events'] = []
  const pruned = await pruneLog({
    ...options,
    foldScope: options?.controllerHeadCache,
    did: did,
    input: log,
  })
  for (const signed of pruned.events.toReversed()) {
    if (!needed.has(digestOf(signed.event))) continue
    events.push(signed)
    for (const parent of signed.event.p) needed.add(parent)
  }
  return structuredClone({ chain: currentChainSegment(log.chain), events: events.reverse() })
}

export function isDetachedFoldReason(reason: string): boolean {
  return /sequence|digest/.test(reason)
}
