import {
  createApplicationMessage,
  createProposal,
  defaultKeyRetentionConfig,
  defaultProposalTypes,
  encode,
  mlsExporter,
  mlsMessageEncoder,
  type SecretTree,
  UsageError,
} from 'ts-mls'

import {
  HandshakeReservationError,
  HandshakeWindowConfigError,
  HandshakeWindowError,
} from '../errors.js'
import { type NativeState, nativeContext, nativeState } from './native-state.js'
import { type AdvancedSendingRatchet, advanceSendingRatchet } from './secret-tree.js'
import type { EngineContext, EngineState, HandshakeReservation } from './state.js'

const HANDSHAKE_WINDOW_DIVISOR = 2

function zeroAll(buffers: Array<Uint8Array>): void {
  for (const buffer of buffers) buffer.fill(0)
}

type ZeroFreshTreeSecretsParams = {
  prior: SecretTree
  next: SecretTree
  consumed?: Array<Uint8Array>
}

function zeroFreshTreeSecrets({ prior, next, consumed = [] }: ZeroFreshTreeSecretsParams): void {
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

export function checkCanSendApplicationMessages(state: EngineState): void {
  if (Object.keys(nativeState(state).unappliedProposals).length !== 0) {
    throw new UsageError('Cannot send application message with unapplied proposals')
  }
  if (nativeState(state).groupActiveState.kind === 'suspendedPendingReinit') {
    throw new UsageError('Cannot send messages while Group is suspended pending reinit')
  }
  if (nativeState(state).groupActiveState.kind === 'removedFromGroup') {
    throw new UsageError('Cannot send messages after being removed from group')
  }
}

export function zeroFreshSecrets(prior: EngineState, next: EngineState): void {
  const held = new Set(stateSecrets(nativeState(prior)))
  for (const secret of stateSecrets(nativeState(next))) if (!held.has(secret)) secret.fill(0)
}

export async function encryptApplication(params: {
  state: EngineState
  context: EngineContext
  plaintext: Uint8Array
  authenticatedData: Uint8Array
}): Promise<{ state: EngineState; message: Uint8Array }> {
  const { newState, message, consumed } = await createApplicationMessage({
    context: nativeContext(params.context),
    state: nativeState(params.state),
    message: params.plaintext,
    authenticatedData: params.authenticatedData,
  })
  zeroAll(consumed)
  return { state: newState as NativeState, message: encode(mlsMessageEncoder, message) }
}

export async function advanceSenderGeneration({
  state,
  context,
  to: target,
}: {
  state: EngineState
  context: EngineContext
  to: number
}): Promise<EngineState> {
  checkCanSendApplicationMessages(nativeState(state))
  const node = Number(nativeState(state).privatePath.leafIndex) * 2
  const current = nativeState(state).secretTree.leafNodes[node]?.application.generation ?? 0
  if (target <= current) return nativeState(state)
  const prior = nativeState(state)
  let base = nativeState(prior)
  let retired: Array<Uint8Array> = []
  if (nativeState(prior).secretTree.leafNodes[node] == null) {
    const { newState, consumed } = await createApplicationMessage({
      context: nativeContext(context),
      state: nativeState(prior),
      message: new Uint8Array(),
      authenticatedData: new Uint8Array(),
    })
    base = newState as NativeState
    retired = consumed
  }
  const secretTree = nativeState(base).secretTree
  const leaf = secretTree.leafNodes[node]
  if (leaf == null) throw new Error('unreachable: an encrypt derives the sender leaf')
  let advanced: AdvancedSendingRatchet
  try {
    advanced = await advanceSendingRatchet({
      context: nativeContext(context),
      ratchet: leaf.application,
      target,
    })
  } catch (error) {
    if (base !== prior) zeroFreshSecrets(nativeState(prior), nativeState(base))
    throw error
  }
  const next = {
    ...nativeState(base),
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
  prior: EngineState
  next: EngineState
  reservation: HandshakeReservation
  onPersisted(): void
  onPersistFailed(): void
}

export async function reserveHandshake({
  state,
  context,
  reservation,
}: {
  state: EngineState
  context: EngineContext
  reservation: HandshakeReservation | null
}): Promise<ReservationTransition> {
  const prior = nativeState(state)
  if (nativeState(prior).groupActiveState.kind === 'suspendedPendingReinit') {
    throw new UsageError('Cannot send messages while Group is suspended pending reinit')
  }
  if (nativeState(prior).groupActiveState.kind === 'removedFromGroup') {
    throw new UsageError('Cannot send messages after being removed from group')
  }
  const node = Number(nativeState(prior).privatePath.leafIndex) * 2
  const leaf = nativeState(prior).secretTree.leafNodes[node]
  const current = leaf?.handshake.generation ?? 0
  if (
    reservation?.epoch === nativeState(prior).groupContext.epoch &&
    reservation.generation === current &&
    !reservation.consumed
  ) {
    return {
      prior: nativeState(prior),
      next: nativeState(prior),
      reservation,
      onPersisted() {},
      onPersistFailed() {},
    }
  }

  const window =
    nativeContext(context).clientConfig?.keyRetentionConfig?.maximumForwardRatchetSteps ??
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
    const result = await createProposal({
      context: nativeContext(context),
      state: nativeState(prior),
      proposal: {
        proposalType: defaultProposalTypes.remove,
        remove: { removed: nativeState(prior).privatePath.leafIndex },
      },
    })
    tree = result.newState.secretTree
    consumed = result.consumed
  } else {
    const advanced = await advanceSendingRatchet({
      context: nativeContext(context),
      ratchet: leaf.handshake,
      target: current + 1,
    })
    tree = {
      ...nativeState(prior).secretTree,
      leafNodes: {
        ...nativeState(prior).secretTree.leafNodes,
        [node]: { ...leaf, handshake: advanced.ratchet },
      },
    }
    consumed = advanced.consumed
  }
  const nextReservation: HandshakeReservation = {
    epoch: nativeState(prior).groupContext.epoch,
    generation: current + 1,
    consumed: false,
  }
  const next: EngineState = { ...nativeState(prior), secretTree: tree } as NativeState
  return {
    prior: nativeState(prior),
    next: nativeState(next),
    reservation: nextReservation,
    onPersisted() {
      zeroAll(consumed)
    },
    onPersistFailed() {
      zeroFreshTreeSecrets({ prior: nativeState(prior).secretTree, next: tree, consumed })
    },
  }
}

export async function consumeHandshake({
  state,
  reservation,
}: {
  state: EngineState
  context: EngineContext
  reservation: HandshakeReservation | null
}): Promise<HandshakeReservation> {
  const prior = nativeState(state)
  const current =
    nativeState(prior).secretTree.leafNodes[Number(nativeState(prior).privatePath.leafIndex) * 2]
      ?.handshake.generation
  if (
    reservation == null ||
    reservation.epoch !== nativeState(prior).groupContext.epoch ||
    reservation.generation !== current
  ) {
    throw new HandshakeReservationError()
  }
  return { ...reservation, consumed: true }
}

export async function exportSecret(params: {
  state: EngineState
  context: EngineContext
  label: string
  exporterContext: Uint8Array
  length: number
}): Promise<Uint8Array> {
  return await mlsExporter(
    nativeState(params.state).keySchedule.exporterSecret,
    params.label,
    params.exporterContext,
    params.length,
    nativeContext(params.context).cipherSuite,
  )
}

function treeSecrets(tree: SecretTree): Array<Uint8Array> {
  const secrets = Object.values(tree.intermediateNodes)
  for (const leaf of Object.values(tree.leafNodes))
    for (const ratchet of [leaf.application, leaf.handshake]) {
      secrets.push(ratchet.secret)
      for (const unused of Object.values(ratchet.unusedGenerations))
        secrets.push(unused.key, unused.nonce)
    }
  return secrets
}
function stateSecrets(state: NativeState): Array<Uint8Array> {
  const secrets = [
    ...treeSecrets(state.secretTree),
    ...Object.values(state.keySchedule),
    ...Object.values(state.privatePath.privateKeys),
    state.signaturePrivateKey,
  ]
  for (const historical of state.historicalReceiverData.values())
    secrets.push(
      ...treeSecrets(historical.secretTree),
      historical.senderDataSecret,
      historical.resumptionPsk,
    )
  return secrets
}
