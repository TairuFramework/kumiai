import {
  type CryptoOptions,
  createSigningIdentityForDID,
  type DIDString,
  type OwnIdentity,
} from '@kokuin/token'
import { nodeTypes } from 'ts-mls'

import type { ClientState } from '../codec.js'
import type { ControllerBinding } from '../credential.js'
import { parseMLSCredentialIdentity } from '../credential.js'
import { LeafBindingError } from '../errors.js'
import { verifyLeafCredential } from './authentication.js'
import { makeEngineCredential } from './credential.js'
import { fromEngineExtensionList } from './extensions.js'
import { type EngineLeaf, type LeafFacts, leafFacts } from './incoming.js'
import { leafAt, replaceTreeLeaf } from './lifecycle.js'
import { toPendingProposals } from './proposals.js'
import type { MlsContext } from './receive.js'
import type { PrivateCommitFrame } from './sender-data.js'
import { readSenderLeafIndex } from './sender-data.js'
import type { TreeView } from './tree.js'
import { treeView } from './tree.js'

export type OwnedLeaf = LeafFacts & {
  verify: (options: Parameters<typeof verifyLeafCredential>[2]) => Promise<void>
}

export function ownedLeaf(leaf: EngineLeaf): OwnedLeaf {
  const copy = structuredClone(leaf)
  return {
    ...leafFacts(copy),
    verify: async (options) => {
      await verifyLeafCredential(copy.credential, copy.signaturePublicKey, options)
    },
  }
}

export function stateLeaf(state: ClientState, index: number): OwnedLeaf | undefined {
  const leaf = leafAt(state.ratchetTree, index)
  return leaf == null ? undefined : ownedLeaf(leaf)
}

export function ownLeaf(state: ClientState): OwnedLeaf | undefined {
  return stateLeaf(state, state.privatePath.leafIndex)
}

export function stateLeaves(state: ClientState): Array<{ leafIndex: number; leaf: OwnedLeaf }> {
  return state.ratchetTree.flatMap((node, index) =>
    node?.nodeType === nodeTypes.leaf ? [{ leafIndex: index / 2, leaf: ownedLeaf(node.leaf) }] : [],
  )
}

export function stateSummary(state: ClientState) {
  return {
    groupID: state.groupContext.groupId.slice(),
    epoch: state.groupContext.epoch,
    treeHash: state.groupContext.treeHash.slice(),
  }
}

export function stateRemoved(state: ClientState): boolean {
  return state.groupActiveState.kind === 'removedFromGroup'
}

export function statePendingProposals(state: ClientState) {
  return toPendingProposals(state.unappliedProposals)
}

export function stateWithPending(state: ClientState, pending?: ClientState): ClientState {
  return { ...state, unappliedProposals: pending?.unappliedProposals ?? {} }
}

export function stateWithLeaf(state: ClientState, index: number, leaf: EngineLeaf): ClientState {
  const tree = state.ratchetTree.slice()
  replaceTreeLeaf(tree, index, leaf)
  return { ...state, ratchetTree: tree }
}

export type OwnedTree = { leaves: Array<OwnedLeaf | undefined> }

export function stateLeafTree(state: ClientState): OwnedTree {
  return {
    leaves: Array.from({ length: Math.ceil(state.ratchetTree.length / 2) }, (_, index) =>
      stateLeaf(state, index),
    ),
  }
}

export function ownedTreeView(tree: OwnedTree): TreeView {
  let leafCount = tree.leaves.length
  while (leafCount > 0 && tree.leaves[leafCount - 1] == null) leafCount--
  return {
    leafCount,
    leaf(index) {
      if (!Number.isInteger(index) || index < 0 || index >= leafCount)
        throw new RangeError('Leaf index out of range')
      const leaf = tree.leaves[index]
      if (leaf == null) return null
      if (leaf.identity == null) throw new Error('Expected basic leaf credential')
      return {
        leafIndex: index,
        identity: leaf.identity.slice(),
        signaturePublicKey: leaf.signaturePublicKey.slice(),
        lifetime: leaf.lifetime == null ? null : { ...leaf.lifetime },
      }
    },
    *leaves() {
      for (let i = 0; i < leafCount; i++) {
        const leaf = this.leaf(i)
        if (leaf != null) yield leaf
      }
    },
  }
}

export function replacedTreeView(tree: OwnedTree, index: number, leaf: EngineLeaf): TreeView {
  const leaves = tree.leaves.slice()
  leaves[index] = ownedLeaf(leaf)
  return ownedTreeView({ leaves })
}

export function candidateIdentity(
  state: ClientState,
  index: number,
  identity: OwnIdentity,
  controller: ControllerBinding,
) {
  const old = leafAt(state.ratchetTree, index)
  if (old == null) throw new LeafBindingError('identity-change')
  const leaf = {
    ...old,
    signaturePublicKey: identity.publicKey,
    credential: makeEngineCredential({ identity, controller }),
  }
  return {
    old: ownedLeaf(old),
    leaf: ownedLeaf(leaf),
    preview: () => treeView(stateWithLeaf(state, index, leaf)),
  }
}

export function ownSigningIdentity(state: ClientState, options: CryptoOptions) {
  const leaf = ownLeaf(state)
  if (leaf?.identity == null) throw new LeafBindingError('identity-change')
  const parsed = parseMLSCredentialIdentity(leaf.identity)
  return createSigningIdentityForDID({
    id: (parsed.longForm ?? parsed.id) as DIDString,
    privateKey: state.signaturePrivateKey,
    crypto: options.crypto,
  })
}

export async function applicationSenderFacts(
  state: ClientState,
  context: MlsContext,
  application: PrivateCommitFrame,
) {
  const historical = state.historicalReceiverData.get(application.epoch)
  const leafIndex = await readSenderLeafIndex(
    context,
    historical?.senderDataSecret ?? state.keySchedule.senderDataSecret,
    application,
  )
  return {
    leafIndex,
    tree: stateLeafTree({ ...state, ratchetTree: historical?.ratchetTree ?? state.ratchetTree }),
    extensions: fromEngineExtensionList(
      (historical?.groupContext ?? state.groupContext).extensions,
    ),
  }
}

export function treeViewForLegacy(tree: ClientState['ratchetTree']): TreeView {
  return ownedTreeView({
    leaves: Array.from({ length: Math.ceil(tree.length / 2) }, (_, index) => {
      const leaf = leafAt(tree, index)
      return leaf == null ? undefined : ownedLeaf(leaf)
    }),
  })
}

export function stateEpoch(state: ClientState): bigint {
  return state.groupContext.epoch
}
export function stateMemberCount(state: ClientState): number {
  return state.ratchetTree.filter((node) => node?.nodeType === nodeTypes.leaf).length
}
export function hasPendingProposals(state: ClientState): boolean {
  return Object.keys(state.unappliedProposals).length > 0
}
