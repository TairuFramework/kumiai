import { createRotate, foldLog, type SignedEvent, snapshotOf } from '@kokuin/controller'
import { normalizeDID } from '@kokuin/token'
import type { EffectClaim } from '@kumiai/mls'

export async function revokeChain(params: {
  seed: Uint8Array
  profile: number
  did: string
  chain: Array<SignedEvent>
  subject: string
}): Promise<SignedEvent> {
  const folded = await foldLog({ did: params.did, input: { chain: params.chain, events: [] } })
  if (!folded.ok) throw new Error(folded.reason)
  const head = folded.states.at(-1)
  const prior = params.chain.at(-1)
  if (head == null || prior == null) throw new Error('Missing controller head')
  return await createRotate({
    seed: params.seed,
    profile: params.profile,
    did: params.did,
    prior: prior.event,
    snapshot: { ...snapshotOf({ state: head }), deny: [...head.deny, params.subject] },
  })
}

export async function snapshotForChain(did: string, chain: Array<SignedEvent>) {
  const folded = await foldLog({ did, input: { chain, events: [] } })
  if (!folded.ok) throw new Error(folded.reason)
  const head = folded.states.at(-1)
  if (head == null) throw new Error('Missing controller head')
  return snapshotOf({ state: head })
}

/** Explicit single-target declarations for chain-only test fixtures. */
export function denyEffects(chain: Array<SignedEvent>, did: string): Array<EffectClaim> {
  const event = chain.find(
    ({ event }) =>
      event.t === 'rot' &&
      'd' in event &&
      (event.d as Array<string> | undefined)?.some(
        (entry) => normalizeDID(entry) === normalizeDID(did),
      ),
  )?.event
  return [
    {
      kind: 'deny',
      did: normalizeDID(did),
      ref: { chainIndex: event == null ? 0 : event.s + (event.g > 0 ? 1 : 0) },
    },
  ]
}
