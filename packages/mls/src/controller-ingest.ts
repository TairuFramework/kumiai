import {
  type AuthoritativeLog,
  authoritativeLog,
  type ControllerLog,
  digestOf,
  type FoldResult,
  isControllerLog,
  isEpochEventShape,
  type KeyState,
  LOG_FORKED,
  LOG_NOT_AUTHORITATIVE,
  LOG_TOO_LARGE,
  LOG_UNFOLDABLE,
  mergeLogs,
} from '@kokuin/controller'
import { type CryptoProvider, nobleCrypto } from '@kokuin/crypto'
import { type CryptoOptions, normalizeDID } from '@kokuin/token'

import { cloneData } from './clone.js'
import { foldControllerLog, isDetachedFoldReason } from './controller-log.js'
import { RevokeProofError } from './errors.js'
import type { ControllerProjection } from './registry.js'
import type { YieldOptions } from './types.js'

export type FoldOk = Extract<FoldResult, { ok: true }>

const authenticatedFolds = new WeakMap<
  ControllerLog,
  { controller: string; digest: string; folded: FoldOk; crypto: CryptoProvider | undefined }
>()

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
} & CryptoOptions &
  YieldOptions

export async function ingestControllerLog({
  controller,
  recorded,
  proof,
  previous,
  ...options
}: IngestControllerLogParams): Promise<IngestedControllerLog> {
  const did = normalizeDID(controller)
  let before: FoldOk | undefined
  if (recorded != null) {
    const cached = authenticatedFolds.get(recorded)
    const folded =
      cached?.controller === did &&
      cached.crypto === options.crypto &&
      cached.digest === digestOf(recorded)
        ? cloneData(cached.folded)
        : await foldControllerLog(did, recorded, options)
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
  const folded = await foldControllerLog(did, { chain, events: [] }, options)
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

  // Kokuin reports proof refusals as plain Errors. Preserve provider provenance before classifying.
  const provider = options.crypto ?? nobleCrypto
  const providerFailures = new Set<unknown>()
  const track = <Params extends Array<unknown>, Result>(
    operation: (...params: Params) => Promise<Result>,
  ) => {
    return async (...params: Params): Promise<Result> => {
      try {
        return await operation.apply(provider, params)
      } catch (error) {
        providerFailures.add(error)
        throw error
      }
    }
  }
  const proofOptions = {
    ...options,
    crypto: {
      sign: track(provider.sign),
      signBatch: track(provider.signBatch),
      verify: track(provider.verify),
      verifyBatch: track(provider.verifyBatch),
      blake3: track(provider.blake3),
      blake3Batch: track(provider.blake3Batch),
    },
  }
  let authoritative: AuthoritativeLog
  try {
    const loaded =
      recorded == null
        ? joined
        : await mergeLogs({ ...proofOptions, did, left: recorded, right: joined })
    authoritative = await authoritativeLog({
      ...proofOptions,
      did,
      loaded,
      seen: recorded,
      context: 'device registry',
    })
  } catch (cause) {
    if (providerFailures.has(cause) || !(cause instanceof Error)) throw cause
    const { message } = cause
    const forked = [LOG_FORKED, LOG_NOT_AUTHORITATIVE].some(
      (reason) => message === `${reason}: ${did}`,
    )
    const invalid =
      message.startsWith(`device registry: invalid log for ${did}: `) &&
      / at event -?\d+$/.test(message)
    if (
      !forked &&
      !invalid &&
      message !== `${LOG_TOO_LARGE}: ${did}` &&
      message !== `${LOG_UNFOLDABLE}: ${did}`
    )
      throw cause
    const error = new RevokeProofError(
      forked || (invalid && isDetachedFoldReason(message)) ? 'detached' : 'not-authority-signed',
    )
    error.cause = cause
    throw error
  }
  const { log, result: after } = authoritative
  const applied = new Set(before?.applied)
  const introduced = after.applied.filter((digest) => !applied.has(digest))
  const newlyApplied = new Set(introduced)
  // Saturation bounds stored copies, but every newly applied author still needs endorsement.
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
  // Bind the authenticated prefix to its bytes, even if a caller mutates the returned log.
  authenticatedFolds.set(log, {
    controller: did,
    digest: digestOf(log),
    folded: cloneData(after),
    crypto: options.crypto,
  })
  return { log, ...(before == null ? {} : { before }), after, introduced }
}

export type EffectDeltaParams = {
  before: KeyState | undefined
  after: KeyState
}

export function effectDelta({ before, after }: EffectDeltaParams): {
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
  const denied = [...denials(after)].filter((did) => !prior.has(did)).sort()
  const removed: Array<{ did: string; add: string }> = []
  for (const [add, member] of before?.members ?? []) {
    if (!member.effective) continue
    const held = after.members.get(add)
    if (held?.effective && normalizeDID(held.did) === normalizeDID(member.did)) continue
    removed.push({ did: normalizeDID(member.did), add })
  }
  removed.sort((a, b) => a.did.localeCompare(b.did) || a.add.localeCompare(b.add))
  return { denied, removed, generation: after.gen !== (before?.gen ?? 0) }
}
