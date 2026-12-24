import { equalBytes } from '@sozai/bytes'

import type { TokenSet } from './capability-tokens.js'
import { parseMLSCredentialIdentity } from './credential.js'
import { type OwnedLeaf, stateLeaf, stateRemoved } from './engine/state-access.js'
import { engineStateFor, type GroupHandle, mutexFor } from './group-handle.js'
import { type IsLapsedParams, isLapsed } from './lifecycle.js'
import { canonicalDID } from './tunnel-encoding.js'
import { TunnelEpochChangedError } from './tunnel-errors.js'
import {
  exportTunnelSecrets,
  incomingTopicID,
  TunnelSecretScope,
  type TunnelSecrets,
} from './tunnel-keys.js'

export type TunnelPeer = {
  did: string
  leafIndex: number
  signatureKey: Uint8Array
}

export type TunnelEpoch = {
  epoch: bigint
  groupID: string
  incomingTopicID: string
  dispose: () => void
}

export type TunnelBinding = {
  groupID: string
  epoch: bigint
  treeHash: Uint8Array
  ownDID: string
}

type EpochState = {
  binding: TunnelBinding
  scope: TunnelSecretScope
  secrets: TunnelSecrets
}

const EPOCH_STATES = new WeakMap<TunnelEpoch, EpochState>()

export function tunnelEpochState(epoch: TunnelEpoch): EpochState {
  const state = EPOCH_STATES.get(epoch)
  if (state == null) throw new Error('Unknown tunnel epoch')
  state.scope.assertLive()
  return state
}

export type ReadTunnelEpochParams = {
  group: GroupHandle
}

export async function readTunnelEpoch({ group }: ReadTunnelEpochParams): Promise<TunnelEpoch> {
  return await mutexFor(group).run(async () => {
    if (stateRemoved(engineStateFor(group))) throw new TunnelEpochChangedError()
    const ownDID = canonicalDID(group.credential.id)
    if (ownDID == null) throw new Error('The group credential names no valid DID')
    const scope = new TunnelSecretScope()
    try {
      const secrets = await exportTunnelSecrets({ group, scope })
      const binding = {
        groupID: group.groupID,
        epoch: group.epoch,
        treeHash: group.treeHash,
        ownDID,
      }
      const epoch: TunnelEpoch = Object.freeze({
        epoch: binding.epoch,
        groupID: binding.groupID,
        incomingTopicID: incomingTopicID({
          topicSecret: secrets.topicSecret,
          epoch: binding.epoch,
          did: ownDID,
        }),
        dispose: () => scope.dispose(),
      })
      EPOCH_STATES.set(epoch, { binding, scope, secrets })
      return epoch
    } catch (error) {
      scope.dispose()
      throw error
    }
  })
}

export function assertTunnelBinding(group: GroupHandle, binding: TunnelBinding): void {
  if (
    group.epoch !== binding.epoch ||
    group.groupID !== binding.groupID ||
    !equalBytes(group.treeHash, binding.treeHash) ||
    stateRemoved(engineStateFor(group))
  )
    throw new TunnelEpochChangedError()
}

export type TunnelPeerLeaf = {
  peer: TunnelPeer
  leaf: OwnedLeaf
}

export function readPeerLeaf(group: GroupHandle, leafIndex: number): TunnelPeerLeaf | null {
  const leaf = stateLeaf(engineStateFor(group), leafIndex)
  if (leaf?.identity == null) return null
  const did = canonicalDID(parseMLSCredentialIdentity(leaf.identity).id)
  if (did == null) return null
  const signatureKey = leaf.signaturePublicKey.slice()
  return { leaf, peer: Object.freeze({ did, leafIndex, signatureKey }) }
}

export type FindPeerLeafParams = {
  group: GroupHandle
  binding: TunnelBinding
  did: string | null
}

export function findPeerLeaf({ group, binding, did }: FindPeerLeafParams): TunnelPeerLeaf | null {
  if (did == null || did === binding.ownDID) return null
  const leafIndex = group.findMemberLeafIndex(did)
  return leafIndex == null ? null : readPeerLeaf(group, leafIndex)
}

export type LapseSnapshot = IsLapsedParams['group']

export function lapseSnapshot(group: GroupHandle, retained?: TokenSet): LapseSnapshot {
  const members = group.members()
  const held = new Map([...(retained ?? []), ...group.capabilityTokens])
  return {
    members: () => members,
    anchor: group.anchor,
    registry: group.registry,
    tokenLookup: () => ({ held, carried: new Map() }),
    resolveControllerChain: group.resolveControllerChain,
    crypto: group.crypto,
  }
}

export type CheckTunnelPeerParams = {
  group: GroupHandle
  peer: TunnelPeer
}

export type TunnelPeerStatus = 'current' | 'gone' | 'lapsed'

export async function checkTunnelPeer({
  group,
  peer,
}: CheckTunnelPeerParams): Promise<TunnelPeerStatus> {
  const held = await mutexFor(group).run(() => {
    if (stateRemoved(engineStateFor(group))) return null
    const current = readPeerLeaf(group, peer.leafIndex)
    return current == null ? null : { ...current, snapshot: lapseSnapshot(group) }
  })
  if (
    held == null ||
    held.peer.did !== peer.did ||
    !equalBytes(held.peer.signatureKey, peer.signatureKey)
  )
    return 'gone'
  return (await isLapsed({ group: held.snapshot, leaf: held.leaf })) ? 'lapsed' : 'current'
}
