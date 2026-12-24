import {
  decodeSignedHubStatement,
  deriveChainID,
  deriveNodeID,
  deriveRendezvousKeyPair,
  type HubKeyPair,
  verifyHubStatement,
} from '@kumiai/hub-chain'
import type { HubChainCapability } from '@kumiai/hub-tunnel'
import { toB64U } from '@sozai/codec'
import { getErrorDetails } from '@sozai/error'

import { sameKey } from './adoption-validation.js'
import type { GroupCrypto, GroupMLS, HubAnchorKeys } from './crypto.js'
import { HubActivationError } from './errors.js'
import type { RegistrationStore } from './registration.js'
import { commitTopic, rendezvousTopic } from './topic.js'
import { createTopicResolver } from './topic-resolver.js'

export async function assertPeerAnchorConfiguration(params: {
  crypto: GroupCrypto
  mls?: GroupMLS
}): Promise<void> {
  if (params.mls == null && (await params.crypto.hubAnchor()) != null) {
    throw new HubActivationError({
      phase: 'configuration',
      cause: 'Anchored crypto requires an MLS commit lane',
    })
  }
}

export type HubGroupIdentity = {
  anchor: HubAnchorKeys
  chainID: string
  commitTag: string
  commitTopicID: string
  rendezvousTag: string
  rendezvousTopicID: string
}

export async function readHubIdentity(params: { mls: GroupMLS }): Promise<HubGroupIdentity | null> {
  const anchor = await params.mls.hubAnchor()
  if (anchor == null) return null
  let secret: Uint8Array | undefined
  try {
    const chainID = deriveChainID(anchor.genesisKey)
    secret = await params.mls.exportRecoverySecret()
    const commitTag = commitTopic(secret)
    const rendezvousTag = rendezvousTopic(secret)
    const resolver = createTopicResolver({ chainID })
    return {
      anchor: {
        genesisKey: anchor.genesisKey.slice(),
        initialControllerKey: anchor.initialControllerKey?.slice() ?? null,
      },
      chainID: toB64U(chainID),
      commitTag,
      commitTopicID: resolver.resolve(commitTag),
      rendezvousTag,
      rendezvousTopicID: resolver.resolve(rendezvousTag),
    }
  } catch (cause) {
    const error = new HubActivationError({ phase: 'genesis', cause })
    throw error
  } finally {
    secret?.fill(0)
  }
}

function isTemporaryReadError(error: unknown): boolean {
  const category = getErrorDetails(error)?.category
  return category === 'unavailable' || category === 'outcomeUnknown'
}

export type RegistrationCoordinator = {
  verify(): Promise<{ rootNodeID: string }>
  drained(): Promise<void>
}

export type RegistrationCoordinatorParams = {
  identity: HubGroupIdentity
  mls: GroupMLS
  crypto: GroupCrypto
  chain: () => HubChainCapability | undefined
  store?: RegistrationStore
  signal: AbortSignal
}

export function createRegistrationCoordinator(
  params: RegistrationCoordinatorParams,
): RegistrationCoordinator {
  const { mls, crypto, store, signal } = params
  const identity: HubGroupIdentity = {
    ...params.identity,
    anchor: {
      genesisKey: params.identity.anchor.genesisKey.slice(),
      initialControllerKey: params.identity.anchor.initialControllerKey?.slice() ?? null,
    },
  }
  let pending: Promise<{ rootNodeID: string }> | undefined

  const verify = async (): Promise<{ rootNodeID: string }> => {
    signal.throwIfAborted()
    const chain = params.chain()
    const audience = chain?.audience
    if (chain == null || !audience) {
      throw new HubActivationError({
        phase: 'configuration',
        cause: 'Anchored admission requires authenticated chain capability',
      })
    }
    const check = () => {
      signal.throwIfAborted()
      if (params.chain() !== chain || chain.audience !== audience) {
        throw new HubActivationError({
          phase: 'configuration',
          cause: 'Chain capability changed during admission',
        })
      }
    }
    let stored: Uint8Array | null
    try {
      stored = (await store?.get())?.slice() ?? null
    } catch (cause) {
      const error = new HubActivationError({ phase: 'registration', cause })
      throw error
    }
    check()
    const bytes = stored ?? (await chain.info({ chainID: identity.chainID })).genesis
    check()
    let secret: Uint8Array | undefined
    let rendezvous: HubKeyPair | undefined
    let rootNodeID: string
    let isTemporary = false
    const readEpoch = async (): Promise<number> => {
      try {
        return await mls.readEpoch()
      } catch (error) {
        isTemporary = isTemporaryReadError(error)
        throw error
      }
    }
    try {
      const genesis = verifyHubStatement({
        signed: decodeSignedHubStatement(bytes),
        publicKey: identity.anchor.genesisKey,
        kind: 'genesis',
      })
      secret = await mls.exportRecoverySecret()
      check()
      rendezvous = deriveRendezvousKeyPair(secret)
      if (
        !sameKey(genesis.chainID, deriveChainID(identity.anchor.genesisKey)) ||
        toB64U(genesis.chainID) !== identity.chainID ||
        !sameKey(genesis.initialControllerKey, identity.anchor.initialControllerKey) ||
        !sameKey(genesis.rendezvousKey, rendezvous.publicKey) ||
        genesis.commitTag !== identity.commitTag ||
        genesis.commitTag !== commitTopic(secret) ||
        genesis.rendezvousTag !== identity.rendezvousTag ||
        genesis.rendezvousTag !== rendezvousTopic(secret)
      ) {
        throw new Error('Genesis differs from authenticated MLS identity')
      }
      const epoch = await readEpoch()
      check()
      if (epoch <= genesis.rootEpoch) {
        const key = await crypto.hubEpochKey()
        check()
        if (
          epoch !== genesis.rootEpoch ||
          key.epoch !== epoch ||
          !sameKey(key.publicKey, genesis.rootKey)
        ) {
          throw new Error('Genesis root differs from initial MLS epoch')
        }
      }
      rootNodeID = toB64U(deriveNodeID({ chainID: genesis.chainID, publicKey: genesis.rootKey }))
    } catch (cause) {
      check()
      const error = new HubActivationError({ phase: 'genesis', cause, isTemporary })
      throw error
    } finally {
      secret?.fill(0)
      rendezvous?.secretKey.fill(0)
    }
    check()
    if (stored != null) {
      let result: { chainID: string }
      try {
        result = await chain.register({
          genesisKey: identity.anchor.genesisKey.slice(),
          genesis: stored.slice(),
        })
      } catch (cause) {
        check()
        const error = new HubActivationError({ phase: 'registration', cause })
        throw error
      }
      check()
      if (result.chainID !== identity.chainID) {
        throw new HubActivationError({
          phase: 'registration',
          cause: 'Registration returned a different chain ID',
        })
      }
      try {
        await store?.clear()
      } catch (cause) {
        const error = new HubActivationError({ phase: 'registration', cause })
        throw error
      }
      check()
    }
    return { rootNodeID }
  }

  return {
    verify() {
      if (pending != null) return pending
      pending = verify().finally(() => {
        pending = undefined
      })
      return pending
    },
    async drained() {
      await Promise.allSettled(pending == null ? [] : [pending])
    },
  }
}
