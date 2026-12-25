import { normalizeDID } from '@kokuin/token'
import {
  deriveNodeID,
  deriveRendezvousKeyPair,
  encodeSignedHubStatement,
  type HubKeyPair,
  signHubStatement,
  verifyHubStatement,
} from '@kumiai/hub-chain'
import { getHubErrorReason } from '@kumiai/hub-protocol'
import type { HubChainCapability, HubChainInfo, HubPublishParams, LogHub } from '@kumiai/hub-tunnel'
import { createKeyedQueue, onAbort } from '@sozai/async'
import { fromB64U, toB64, toB64U } from '@sozai/codec'
import type { Now } from '@sozai/runtime'

import { RollbackSuspectedError } from './adoption-errors.js'
import type { ProvedPosition } from './adoption-types.js'
import { requestedNodes, sameKey, validateInfo } from './adoption-validation.js'
import type { AnchorSlotQueue } from './anchor-slot.js'
import type { GroupCrypto, HubEpochKey } from './crypto.js'
import { HubActivationError } from './errors.js'
import type { HubGroupIdentity } from './hub-activation.js'
import { InstalledProofUnavailableError } from './proof-readiness.js'
import { isUnansweredLookup } from './unanswered-lookup.js'

export type HubProofManager = {
  checkSaved(position?: ProvedPosition): Promise<void>
  checkedInfo(): Promise<HubChainInfo>
  revision(): number | undefined
  proveInstalled(): Promise<ProvedPosition>
  position(): Promise<ProvedPosition>
  epochProof(): Promise<string>
  rendezvousProof(): Promise<string>
  disarm(): void
  drained(): Promise<void>
}
export type HubProofManagerParams = {
  identity: HubGroupIdentity
  crypto: GroupCrypto
  hub: LogHub
  slots: AnchorSlotQueue
  localDID: string
  now: Now
  signal: AbortSignal
  exportRecoverySecret: () => Promise<Uint8Array>
  onRefused?: (error: unknown) => void
}

export function createHubProofManager(params: HubProofManagerParams): HubProofManager {
  const { crypto, hub, slots, signal } = params
  const identity = structuredClone(params.identity)
  const requesterDID = normalizeDID(params.localDID)
  const queue = createKeyedQueue<string>()
  const work = new Set<Promise<unknown>>()
  let generation = 0
  let invalidation = 0
  let armed: ProvedPosition | undefined
  const waiting = new Set<() => void>()
  const wake = () => {
    for (const resolve of [...waiting]) resolve()
  }
  onAbort(signal, wake)
  const isWaiting = (version: number) => armed == null && generation === version
  const wait = (version: number, subscription: AbortSignal) => {
    subscription.throwIfAborted()
    signal.throwIfAborted()
    if (!isWaiting(version)) return Promise.resolve()
    return new Promise<void>((resolve) => {
      const done = () => {
        waiting.delete(done)
        detach()
        resolve()
      }
      waiting.add(done)
      const detach = onAbort(subscription, done)
    })
  }
  const unavailable = (cause?: string) => {
    const version = generation
    return new InstalledProofUnavailableError({
      wait: (subscription) => wait(version, subscription),
      isPending: () => !signal.aborted && isWaiting(version),
      cause,
    })
  }
  const fail = (cause: string): never => {
    throw new HubActivationError({ phase: 'proof', cause })
  }
  const disarm = () => {
    invalidation++
    generation++
    armed = undefined
    wake()
  }
  const context = ({ rendezvous = false, retryable = false } = {}) => {
    signal.throwIfAborted()
    const chain = hub.chain
    if (chain == null || !chain.audience) return fail('Missing authenticated chain capability')
    const audience = normalizeDID(chain.audience)
    const version = rendezvous ? invalidation : generation
    const check = () => {
      signal.throwIfAborted()
      if (hub.chain !== chain || normalizeDID(chain.audience) !== audience)
        fail('Proof context changed')
      if ((rendezvous ? invalidation : generation) !== version) {
        if (retryable) {
          throw unavailable('Proof context changed')
        }
        fail('Proof context changed')
      }
    }
    return { chain, audience, check }
  }
  const installed = async (
    chain: HubChainCapability,
    check: () => void,
  ): Promise<{ key: HubEpochKey; position: ProvedPosition }> => {
    const key = structuredClone(await crypto.hubEpochKey())
    check()
    if (key.epoch !== crypto.epoch()) fail('Installed epoch changed')
    return {
      key,
      position: {
        audience: normalizeDID(chain.audience),
        chainID: identity.chainID,
        nodeID: toB64U(
          deriveNodeID({ chainID: fromB64U(identity.chainID), publicKey: key.publicKey }),
        ),
        epoch: key.epoch,
      },
    }
  }
  const checkInstalled = async (key: HubEpochKey, check: () => void) => {
    const current = await crypto.hubEpochKey()
    check()
    if (
      current.epoch !== key.epoch ||
      crypto.epoch() !== key.epoch ||
      !sameKey(current.publicKey, key.publicKey)
    )
      fail('Installed key changed during proof')
  }
  const track = <TResult>(operation: () => Promise<TResult>): Promise<TResult> => {
    const pending = operation()
    work.add(pending)
    void pending.then(
      () => work.delete(pending),
      () => work.delete(pending),
    )
    return pending
  }
  const lookupSaved = async ({
    position,
    required,
    onUnanswered,
  }: {
    position?: ProvedPosition
    required?: boolean
    onUnanswered?: () => void
  }): Promise<HubChainInfo | undefined> => {
    const { chain, audience, check } = context()
    await hub.connectionGate?.ready()
    check()
    const saved = position ?? (await slots.load())?.proved
    check()
    const node =
      saved == null ||
      normalizeDID(saved.audience) !== audience ||
      saved.chainID !== identity.chainID
        ? undefined
        : saved
    if (node == null && !required) return
    let requesting = true
    try {
      const info = await chain.info({
        chainID: identity.chainID,
        ...(node == null ? {} : { nodes: [node.nodeID] }),
      })
      requesting = false
      check()
      validateInfo(info, identity.anchor.genesisKey)
      if (node != null && requestedNodes(info, [node.nodeID]).get(node.nodeID)?.state === null)
        throw new RollbackSuspectedError(node)
      return info
    } catch (error) {
      check()
      if (node != null && getHubErrorReason(error) === 'NODE_UNKNOWN') {
        const rollback = new RollbackSuspectedError(node)
        rollback.cause = error
        throw rollback
      }
      if (requesting && isUnansweredLookup(error)) onUnanswered?.()
      throw error
    }
  }
  const signEpoch = async (proofParams: {
    key: HubEpochKey
    position: ProvedPosition
    check: () => void
  }) => {
    const issuedAt = Math.floor(params.now() / 1000)
    const signed = await crypto.signHubProof({
      audience: proofParams.position.audience,
      requesterDID,
      chainID: fromB64U(identity.chainID),
      issuedAt,
    })
    proofParams.check()
    await checkInstalled(proofParams.key, proofParams.check)
    proofParams.check()
    const proof = verifyHubStatement({
      signed: signed.signed,
      publicKey: proofParams.key.publicKey,
      kind: 'proof',
    })
    if (
      signed.epoch !== proofParams.key.epoch ||
      toB64U(signed.node) !== proofParams.position.nodeID ||
      toB64U(proof.node) !== proofParams.position.nodeID ||
      toB64U(proof.chainID) !== identity.chainID ||
      proof.audience !== proofParams.position.audience ||
      proof.requesterDID !== requesterDID ||
      proof.issuedAt !== issuedAt
    )
      fail('Signature differs from installed proof')
    return encodeSignedHubStatement(signed.signed)
  }
  const queuedLookup = (lookup: { position?: ProvedPosition; required?: boolean }) => {
    const token = invalidation
    return track(() =>
      queue.run('proof', async () => {
        if (token !== invalidation) fail('Proof context changed')
        let answered = true
        try {
          return await lookupSaved({
            ...lookup,
            onUnanswered: () => {
              answered = false
            },
          })
        } catch (error) {
          if (answered && token === invalidation) {
            disarm()
            params.onRefused?.(error)
          }
          throw error
        }
      }),
    )
  }
  return {
    checkSaved: async (position) => {
      await queuedLookup({ position })
    },
    checkedInfo: async () =>
      (await queuedLookup({ required: true })) ?? fail('Missing chain information'),
    revision: () => (armed == null ? undefined : generation),
    proveInstalled: () => {
      const token = invalidation
      return track(() =>
        queue.run('proof', async () => {
          if (token !== invalidation) fail('Proof context changed')
          generation++
          armed = undefined
          const { chain, check } = context()
          await lookupSaved({})
          check()
          const { key, position } = await installed(chain, check)
          check()
          const proof = await signEpoch({ key, position, check })
          check()
          const result = await chain.prove({ proof })
          check()
          await checkInstalled(key, check)
          check()
          if (
            result.node !== position.nodeID ||
            typeof result.live !== 'boolean' ||
            (result.adoptedChild !== null &&
              (typeof result.adoptedChild !== 'string' ||
                !/^[A-Za-z0-9_-]{43}$/.test(result.adoptedChild)))
          )
            fail('Hub did not prove the installed node')
          await slots.mutate({ kind: 'proved', proved: position })
          check()
          await checkInstalled(key, check)
          check()
          armed = structuredClone(position)
          wake()
          return position
        }),
      )
    },
    position: () =>
      track(async () => {
        const { chain, check } = context()
        const { position } = await installed(chain, check)
        check()
        return position
      }),
    epochProof: () =>
      track(async () => {
        const { chain, check } = context({ retryable: true })
        const saved = armed
        if (saved == null) {
          throw unavailable()
        }
        const { key, position } = await installed(chain, check)
        check()
        if (
          position.nodeID !== saved.nodeID ||
          position.epoch !== saved.epoch ||
          position.audience !== saved.audience
        )
          return fail('Armed proof differs from installed position')
        const proof = await signEpoch({ key, position, check })
        check()
        return toB64(proof)
      }),
    rendezvousProof: () =>
      track(async () => {
        const { audience, check } = context({ rendezvous: true })
        let secret: Uint8Array | undefined
        let rendezvous: HubKeyPair | undefined
        try {
          secret = await params.exportRecoverySecret()
          check()
          rendezvous = deriveRendezvousKeyPair(secret)
          const signed = signHubStatement({
            statement: {
              kind: 'rendezvousProof',
              audience,
              requesterDID,
              chainID: fromB64U(identity.chainID),
              issuedAt: Math.floor(params.now() / 1000),
            },
            secretKey: rendezvous.secretKey,
          })
          check()
          return toB64(encodeSignedHubStatement(signed))
        } finally {
          secret?.fill(0)
          rendezvous?.secretKey.fill(0)
        }
      }),
    disarm,
    async drained() {
      while (work.size > 0) await Promise.allSettled([...work])
      await slots.drained()
    },
  }
}

export function hubPublicationProof(params: {
  identity: HubGroupIdentity
  proofs: HubProofManager
  request: HubPublishParams
}) {
  return params.request.topicID === params.identity.rendezvousTopicID ||
    (params.request.topicID === params.identity.commitTopicID &&
      params.request.transition?.rotation != null &&
      params.request.transition.delegation != null)
    ? params.proofs.rendezvousProof
    : params.proofs.epochProof
}
