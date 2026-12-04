import {
  createApplicationMessage,
  createProposal,
  defaultKeyRetentionConfig,
  defaultProposalTypes,
  encode,
  type MlsContext,
  mlsExporter,
  mlsMessageEncoder,
  type SecretTree,
  UsageError,
} from 'ts-mls'

import type { ClientState } from '../codec.js'
import {
  HandshakeReservationError,
  HandshakeWindowConfigError,
  HandshakeWindowError,
} from '../errors.js'
import { advanceSendingRatchet } from '../secret-tree.js'
import type { HandshakeReservation } from './state.js'

/** Leave half the configured receiver window unused. */
const HANDSHAKE_WINDOW_DIVISOR = 2

function zeroAll(buffers: Array<Uint8Array>): void {
  for (const buffer of buffers) buffer.fill(0)
}

/** Zero the secrets `next` holds that `prior` does not: what a discarded derivation produced. */
function zeroFreshTreeSecrets(
  prior: SecretTree,
  next: SecretTree,
  consumed: Array<Uint8Array> = [],
): void {
  const held = new Set<Uint8Array>()
  for (const secret of Object.values(prior.intermediateNodes)) held.add(secret)
  for (const leaf of Object.values(prior.leafNodes)) {
    held.add(leaf.application.secret)
    held.add(leaf.handshake.secret)
    for (const secret of Object.values(leaf.application.unusedGenerations))
      held.add(secret.key).add(secret.nonce)
    for (const secret of Object.values(leaf.handshake.unusedGenerations))
      held.add(secret.key).add(secret.nonce)
  }
  const fresh = [...Object.values(next.intermediateNodes), ...consumed]
  for (const leaf of Object.values(next.leafNodes)) {
    fresh.push(leaf.application.secret, leaf.handshake.secret)
  }
  for (const secret of fresh) if (!held.has(secret)) secret.fill(0)
}

/** ts-mls's guard ahead of every application send, which its index does not export.
 *  Same checks, same errors, so a ratchet-only advance refuses exactly as encrypt does. */
export function checkCanSendApplicationMessages(state: ClientState): void {
  if (Object.keys(state.unappliedProposals).length !== 0) {
    throw new UsageError('Cannot send application message with unapplied proposals')
  }
  if (state.groupActiveState.kind === 'suspendedPendingReinit') {
    throw new UsageError('Cannot send messages while Group is suspended pending reinit')
  }
  if (state.groupActiveState.kind === 'removedFromGroup') {
    throw new UsageError('Cannot send messages after being removed from group')
  }
}

export function zeroFreshSecrets(prior: ClientState, next: ClientState): void {
  zeroFreshTreeSecrets(prior.secretTree, next.secretTree)
}

export async function encryptApplication(params: {
  state: ClientState
  context: MlsContext
  plaintext: Uint8Array
  authenticatedData: Uint8Array
}): Promise<{ state: ClientState; message: Uint8Array }> {
  const { newState, message, consumed } = await createApplicationMessage({
    context: params.context,
    state: params.state,
    message: params.plaintext,
    authenticatedData: params.authenticatedData,
  })
  zeroAll(consumed)
  return { state: newState, message: encode(mlsMessageEncoder, message) }
}

export async function advanceSenderGeneration({
  state,
  context,
  to: target,
}: {
  state: ClientState
  context: MlsContext
  to: number
}): Promise<ClientState> {
  checkCanSendApplicationMessages(state)
  const node = Number(state.privatePath.leafIndex) * 2
  const current = state.secretTree.leafNodes[node]?.application.generation ?? 0
  if (target <= current) return state
  const prior = state
  let base = prior
  let retired: Array<Uint8Array> = []
  if (prior.secretTree.leafNodes[node] == null) {
    // The leaf secret is still folded into an ancestor. Deriving it walks the tree
    // (and seeds the handshake ratchet), so let ts-mls do it the one way it does:
    // one empty encrypt, whose frame is discarded unsent. It consumes generation 0.
    // Its retired secrets are still referenced by `prior`, so they are zeroed only
    // once the advanced state is adopted.
    const { newState, consumed } = await createApplicationMessage({
      context,
      state: prior,
      message: new Uint8Array(),
      authenticatedData: new Uint8Array(),
    })
    base = newState
    retired = consumed
  }
  const secretTree = base.secretTree
  const leaf = secretTree.leafNodes[node]
  if (leaf == null) throw new Error('unreachable: an encrypt derives the sender leaf')
  let advanced: Awaited<ReturnType<typeof advanceSendingRatchet>>
  try {
    advanced = await advanceSendingRatchet(context, leaf.application, target)
  } catch (error) {
    if (base !== prior) zeroFreshSecrets(prior, base)
    throw error
  }
  const next = {
    ...base,
    secretTree: {
      ...secretTree,
      leafNodes: {
        ...secretTree.leafNodes,
        [node]: { ...leaf, application: advanced.ratchet },
      },
    },
  }
  zeroAll(retired)
  zeroAll(advanced.consumed)
  return next
}

export type ReservationTransition = {
  prior: ClientState
  next: ClientState
  reservation: HandshakeReservation
  onPersisted(): void
  onPersistFailed(): void
}

export async function reserveHandshake({
  state,
  context,
}: {
  state: ClientState
  context: MlsContext
}): Promise<ReservationTransition> {
  const prior = state
  if (prior.groupActiveState.kind === 'suspendedPendingReinit') {
    throw new UsageError('Cannot send messages while Group is suspended pending reinit')
  }
  if (prior.groupActiveState.kind === 'removedFromGroup') {
    throw new UsageError('Cannot send messages after being removed from group')
  }
  const node = Number(prior.privatePath.leafIndex) * 2
  const leaf = prior.secretTree.leafNodes[node]
  const current = leaf?.handshake.generation ?? 0
  const reservation = prior.handshakeReservation
  if (
    reservation?.epoch === prior.groupContext.epoch &&
    reservation.generation === current &&
    !reservation.consumed
  ) {
    return { prior, next: prior, reservation, onPersisted() {}, onPersistFailed() {} }
  }
  // Every accepted MLS handshake commit moves the epoch. Epoch start is therefore a
  // conservative baseline, even when a receiver refused or missed earlier frames.
  // Cap reservations at the upstream default forward window (200).
  const window =
    context.clientConfig?.keyRetentionConfig?.maximumForwardRatchetSteps ??
    defaultKeyRetentionConfig.maximumForwardRatchetSteps
  const limit = Math.floor(
    Math.min(window, defaultKeyRetentionConfig.maximumForwardRatchetSteps) /
      HANDSHAKE_WINDOW_DIVISOR,
  )
  if (limit < 1) throw new HandshakeWindowConfigError()
  if (current + 1 > limit) throw new HandshakeWindowError()
  if (current >= 0xfffffffe) throw new RangeError('handshake sender generation exhausted')
  let tree: SecretTree
  let consumed: Array<Uint8Array>
  if (leaf == null) {
    // ts-mls does not export leaf derivation. Discard an unsent proposal and retain
    // only its advanced tree, without adding the proposal to the source state.
    const result = await createProposal({
      context,
      state: prior,
      proposal: {
        proposalType: defaultProposalTypes.remove,
        remove: { removed: prior.privatePath.leafIndex },
      },
    })
    tree = result.newState.secretTree
    consumed = result.consumed
  } else {
    const advanced = await advanceSendingRatchet(context, leaf.handshake, current + 1)
    tree = {
      ...prior.secretTree,
      leafNodes: {
        ...prior.secretTree.leafNodes,
        [node]: { ...leaf, handshake: advanced.ratchet },
      },
    }
    consumed = advanced.consumed
  }
  const nextReservation: HandshakeReservation = {
    epoch: prior.groupContext.epoch,
    generation: current + 1,
    consumed: false,
  }
  const next: ClientState = { ...prior, secretTree: tree, handshakeReservation: nextReservation }
  return {
    prior,
    next,
    reservation: nextReservation,
    onPersisted() {
      zeroAll(consumed)
    },
    onPersistFailed() {
      zeroFreshTreeSecrets(prior.secretTree, tree, consumed)
    },
  }
}

export async function consumeHandshake({
  state,
}: {
  state: ClientState
  context: MlsContext
}): Promise<ClientState> {
  const prior = state
  const reservation = prior.handshakeReservation
  const current =
    prior.secretTree.leafNodes[Number(prior.privatePath.leafIndex) * 2]?.handshake.generation
  if (
    reservation == null ||
    reservation.epoch !== prior.groupContext.epoch ||
    reservation.generation !== current
  ) {
    throw new HandshakeReservationError()
  }
  return { ...prior, handshakeReservation: { ...reservation, consumed: true } }
}

export async function exportSecret(params: {
  state: ClientState
  context: MlsContext
  label: string
  exporterContext: Uint8Array
  length: number
}): Promise<Uint8Array> {
  return await mlsExporter(
    params.state.keySchedule.exporterSecret,
    params.label,
    params.exporterContext,
    params.length,
    params.context.cipherSuite,
  )
}
