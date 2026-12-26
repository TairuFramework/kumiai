import {
  type AuthoritativeLog,
  authoritativeLog,
  ControllerErrors,
  type ControllerLog,
  digestOf,
  type FoldResult,
  isControllerLog,
  isDetachedFoldReason,
  isEpochEventShape,
  type KeyState,
  mergeLogs,
} from '@kokuin/controller'
import { type CryptoOptions, normalizeDID } from '@kokuin/token'

import { currentChainSegment, foldControllerLog } from './controller-log.js'
import {
  type ControllerHeadResolutionOptions,
  createControllerHeadCache,
} from './embedded-resolver.js'
import { RevokeProofError } from './errors.js'
import type { ControllerProjection } from './registry.js'
import type { YieldOptions } from './types.js'

export type FoldOk = Extract<FoldResult, { ok: true }>

export type IngestedControllerLog = {
  log: ControllerLog
  before?: FoldOk
  after: FoldOk
  introduced: Array<string>
}

export type IngestControllerLogParams = {
  controller: string
  recorded: ControllerLog | undefined
  proof: ControllerLog
  previous?: ControllerProjection
} & ControllerHeadResolutionOptions &
  CryptoOptions &
  YieldOptions

export async function ingestControllerLog({
  controller,
  recorded,
  proof,
  previous,
  ...options
}: IngestControllerLogParams): Promise<IngestedControllerLog> {
  options.controllerHeadCache ??= createControllerHeadCache()
  const did = normalizeDID(controller)
  let before: FoldOk | undefined
  if (recorded != null) {
    const folded = await foldControllerLog({ did, log: recorded, options })
    if (!folded.ok) throw new RevokeProofError('not-authority-signed')
    before = folded
  }
  if (!isControllerLog(proof)) throw new RevokeProofError('not-authority-signed')
  const first = proof.chain[0]?.event
  let chain = proof.chain
  if (first == null) {
    if (recorded == null) throw new RevokeProofError('detached')
    chain = recorded.chain
  } else if (first.t !== 'icp') {
    if (recorded == null || first.p !== before?.states.at(-1)?.digest)
      throw new RevokeProofError('detached')
    if (proof.chain.some(({ event }) => event.g > (before?.head.gen ?? 0)))
      throw new RevokeProofError('needs-reset')
    chain = [...recorded.chain, ...proof.chain]
  }
  for (const { event } of chain) {
    if ((event.t !== 'icp' && event.t !== 'rot') || ('cap' in event && event.cap != null))
      throw new RevokeProofError('not-authority-signed')
  }
  const joined = { chain, events: proof.events }
  const folded = await foldControllerLog({ did, log: { chain, events: [] }, options })
  if (!folded.ok) {
    throw new RevokeProofError(
      isDetachedFoldReason(folded.reason) ? 'detached' : 'not-authority-signed',
    )
  }
  for (let index = 1; index < folded.states.length; index++) {
    if (folded.states[index]?.digest === folded.states[index - 1]?.digest)
      throw new RevokeProofError('not-authority-signed')
  }
  if (first?.t === 'icp' && before != null && folded.head.gen <= before.head.gen)
    throw new RevokeProofError('detached')

  let authoritative: AuthoritativeLog
  try {
    const loaded =
      recorded == null
        ? joined
        : await mergeLogs({
            ...options,
            foldScope: options.controllerHeadCache,
            did: did,
            left: recorded,
            right: joined,
          })
    authoritative = await authoritativeLog({
      ...options,
      foldScope: options.controllerHeadCache,
      did,
      loaded,
      seen: recorded,
      context: 'device registry',
    })
  } catch (cause) {
    const detached = ControllerErrors.isDirect(
      cause,
      'CONTROLLER_LOG_FORKED',
      'CONTROLLER_LOG_NOT_AUTHORITATIVE',
      'CONTROLLER_LOG_DETACHED',
    )
    throw new RevokeProofError(detached ? 'detached' : 'not-authority-signed', { cause })
  }
  const segment = currentChainSegment(authoritative.log.chain)
  const compacted = segment.length !== authoritative.log.chain.length
  const log = compacted ? { ...authoritative.log, chain: segment } : authoritative.log
  let after = authoritative.result
  if (compacted) {
    const folded = await foldControllerLog({ did, log: { chain: segment, events: [] }, options })
    if (!folded.ok) throw new RevokeProofError('not-authority-signed')
    after = {
      ...after,
      states: folded.states,
      head: { ...after.head, agreementHistory: folded.head.agreementHistory },
    }
  }
  const applied = new Set(before?.applied)
  const introduced = after.applied.filter((digest) => !applied.has(digest))
  const newlyApplied = new Set(introduced)
  for (const signed of proof.events) {
    if (!isEpochEventShape(signed)) continue
    const { event } = signed
    if (!newlyApplied.has(digestOf(event)) || event.by == null) continue
    const author = before?.head.members.get(event.by)
    const tombstone = previous?.removedMembers.get(event.by)
    if (
      (tombstone != null &&
        (author == null || normalizeDID(tombstone.did) === normalizeDID(author.did))) ||
      (author != null && (author.removed || !author.effective))
    )
      throw new RevokeProofError('not-endorsed')
  }
  return { log, ...(before == null ? {} : { before }), after, introduced }
}

export type EffectDeltaParams = {
  before: KeyState | undefined
  after: KeyState
  states?: ReadonlyArray<KeyState>
  removedMembers?: ReadonlyMap<string, { did: string }>
  provenRemovals?: ReadonlyArray<{ did: string; add: string }>
}

export function effectDelta({
  before,
  after,
  states = [],
  removedMembers,
  provenRemovals = [],
}: EffectDeltaParams): {
  denied: Array<string>
  removed: Array<{ did: string; add: string }>
  generation: boolean
} {
  const denials = (state: KeyState | undefined) => {
    return new Set(
      [...(state?.deny ?? [])].filter((target) => target.startsWith('did:')).map(normalizeDID),
    )
  }
  const prior = denials(before)
  const finalDenials = denials(after)
  const denied = new Set([...finalDenials].filter((did) => !prior.has(did)))
  const removed = new Map<string, { did: string; add: string }>()
  const knownRemoved = (add: string, did: string) =>
    before?.members.get(add)?.removed === true ||
    before?.tombstones?.has(add) === true ||
    normalizeDID(removedMembers?.get(add)?.did ?? '') === normalizeDID(did)
  const record = (add: string, did: string) => {
    const held = after.members.get(add)
    if (
      !knownRemoved(add, did) &&
      !(held?.effective && normalizeDID(held.did) === normalizeDID(did))
    )
      removed.set(add, { did: normalizeDID(did), add })
  }
  for (const { add, did } of provenRemovals) record(add, did)
  for (const [add, member] of before?.members ?? []) {
    if (!member.effective) continue
    const held = after.members.get(add)
    if (
      held != null &&
      normalizeDID(held.did) === normalizeDID(member.did) &&
      (held.effective || (!held.removed && finalDenials.has(normalizeDID(member.did))))
    )
      continue
    record(add, member.did)
  }
  let previous = before
  for (const state of [
    ...states.slice(
      before == null ? 0 : states.findIndex(({ digest }) => digest === before.epoch) + 1,
    ),
    after,
  ]) {
    if (state.gen !== after.gen) continue
    if (before != null) for (const did of denials(state)) if (!prior.has(did)) denied.add(did)
    if (previous?.gen === state.gen)
      for (const [add, member] of previous.members) {
        if (!member.removed && !state.members.has(add) && !after.members.has(add))
          record(add, member.did)
      }
    for (const [add, member] of state.members) if (member.removed) record(add, member.did)
    if (before != null) for (const [add, member] of state.tombstones ?? []) record(add, member.did)
    previous = state
  }
  return {
    denied: [...denied].sort(),
    removed: [...removed.values()].sort(
      (a, b) => a.did.localeCompare(b.did) || a.add.localeCompare(b.add),
    ),
    generation: after.gen !== (before?.gen ?? 0),
  }
}
