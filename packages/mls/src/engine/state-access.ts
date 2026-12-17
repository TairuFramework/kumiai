import { type CryptoOptions, createSigningIdentityForDID, type DIDString } from '@kokuin/token'
import { nodeTypes } from 'ts-mls'

import { CAPABILITY_TOKENS_EXTENSION_TYPE } from '../anchor.js'
import { decodeCapabilityTokens } from '../capability-tokens.js'
import { type ControllerBinding, parseMLSCredentialIdentity } from '../credential.js'
import { LeafBindingError, UnsupportedCiphersuiteError } from '../errors.js'
import { leafKeyPair, type MLSIdentity } from '../identity.js'
import type { GroupExtension } from '../types.js'
import { type VerifyLeafCredentialParams, verifyLeafCredential } from './authentication.js'
import { makeEngineCredential } from './credential.js'
import { fromEngineExtensionList } from './extensions.js'
import { type EngineLeaf, type LeafFacts, leafFacts } from './incoming.js'
import { decodePublicPackage, type KeyPackageBytes } from './key-package-codec.js'
import { leafAt, replaceTreeLeaf } from './lifecycle.js'
import { type NativeState, nativeContext, nativeState } from './native-state.js'
import { toPendingProposals } from './proposals.js'
import { type PrivateCommitFrame, readSenderLeafIndex } from './sender-data.js'
import type { EngineContext, EngineState } from './state.js'
import { MLS_CIPHERSUITE_ID, MLS_CIPHERSUITE_NAME } from './suites.js'
import { type TreeView, treeView } from './tree.js'

export type OwnedLeaf = LeafFacts & {
  verify: (options: VerifyLeafCredentialParams['deps']) => Promise<void>
}

export function ownedLeaf(leaf: EngineLeaf): OwnedLeaf {
  const copy = structuredClone(leaf)
  return {
    ...leafFacts(copy),
    verify: async (options) => {
      await verifyLeafCredential({
        credential: copy.credential,
        signaturePublicKey: copy.signaturePublicKey,
        deps: options,
      })
    },
  }
}

export function stateLeaf(state: EngineState, index: number): OwnedLeaf | undefined {
  const leaf = leafAt(nativeState(state).ratchetTree, index)
  return leaf == null ? undefined : ownedLeaf(leaf)
}

export function ownLeaf(state: EngineState): OwnedLeaf | undefined {
  return stateLeaf(nativeState(state), nativeState(state).privatePath.leafIndex)
}

export function stateLeaves(state: EngineState): Array<{ leafIndex: number; leaf: OwnedLeaf }> {
  return nativeState(state).ratchetTree.flatMap((node, index) =>
    node?.nodeType === nodeTypes.leaf ? [{ leafIndex: index / 2, leaf: ownedLeaf(node.leaf) }] : [],
  )
}

export function stateSummary(state: EngineState) {
  return {
    groupID: nativeState(state).groupContext.groupId.slice(),
    epoch: nativeState(state).groupContext.epoch,
    treeHash: nativeState(state).groupContext.treeHash.slice(),
  }
}

export function stateRemoved(state: EngineState): boolean {
  return nativeState(state).groupActiveState.kind === 'removedFromGroup'
}

export function statePendingProposals(state: EngineState) {
  return toPendingProposals(nativeState(state).unappliedProposals)
}

export function stateWithPending(state: EngineState, pending?: EngineState): EngineState {
  return {
    ...nativeState(state),
    unappliedProposals: pending == null ? {} : nativeState(pending).unappliedProposals,
  } as NativeState
}

export type StateWithLeafParams = {
  state: EngineState
  index: number
  leaf: EngineLeaf
}

export function stateWithLeaf({ state, index, leaf }: StateWithLeafParams): EngineState {
  const tree = nativeState(state).ratchetTree.slice()
  replaceTreeLeaf({ tree, index, leaf })
  return { ...nativeState(state), ratchetTree: tree } as NativeState
}

export type OwnedTree = { leaves: Array<OwnedLeaf | undefined> }

export function stateLeafTree(state: EngineState): OwnedTree {
  return {
    leaves: Array.from(
      { length: Math.ceil(nativeState(state).ratchetTree.length / 2) },
      (_, index) => stateLeaf(nativeState(state), index),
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

export type ReplacedTreeViewParams = {
  tree: OwnedTree
  index: number
  leaf: OwnedLeaf
}

export function replacedTreeView({ tree, index, leaf }: ReplacedTreeViewParams): TreeView {
  const leaves = tree.leaves.slice()
  leaves[index] = leaf
  return ownedTreeView({ leaves })
}

export type CandidateIdentityParams = {
  state: EngineState
  index: number
  identity: MLSIdentity
  controller: ControllerBinding
}

export function candidateIdentity({ state, index, identity, controller }: CandidateIdentityParams) {
  const old = leafAt(nativeState(state).ratchetTree, index)
  if (old == null) throw new LeafBindingError('identity-change')
  const leaf = {
    ...old,
    signaturePublicKey: leafKeyPair(identity).publicKey,
    credential: makeEngineCredential({ identity, controller }),
  }
  return {
    old: ownedLeaf(old),
    leaf: ownedLeaf(leaf),
    preview: () => treeView(stateWithLeaf({ state: nativeState(state), index, leaf })),
  }
}

export function ownSigningIdentity(state: EngineState, options: CryptoOptions) {
  const leaf = ownLeaf(nativeState(state))
  if (leaf?.identity == null) throw new LeafBindingError('identity-change')
  const parsed = parseMLSCredentialIdentity(leaf.identity)
  return createSigningIdentityForDID({
    id: (parsed.longForm ?? parsed.id) as DIDString,
    alg: 'EdDSA',
    publicKey: leaf.signaturePublicKey,
    privateKey: nativeState(state).signaturePrivateKey,
    crypto: options.crypto,
  })
}

export type ApplicationSenderFactsParams = {
  state: EngineState
  context: EngineContext
  application: PrivateCommitFrame
}

export async function applicationSenderFacts({
  state,
  context,
  application,
}: ApplicationSenderFactsParams) {
  const historical = nativeState(state).historicalReceiverData.get(application.epoch)
  const leafIndex = await readSenderLeafIndex({
    context: nativeContext(context),
    senderDataSecret:
      historical?.senderDataSecret ?? nativeState(state).keySchedule.senderDataSecret,
    pm: application,
  })
  return {
    leafIndex,
    tree: stateLeafTree({
      ...nativeState(state),
      ratchetTree: historical?.ratchetTree ?? nativeState(state).ratchetTree,
    } as NativeState),
    extensions: fromEngineExtensionList(
      (historical?.groupContext ?? nativeState(state).groupContext).extensions,
    ),
  }
}

export function stateEpoch(state: EngineState): bigint {
  return nativeState(state).groupContext.epoch
}
export function stateMemberCount(state: EngineState): number {
  return nativeState(state).ratchetTree.filter((node) => node?.nodeType === nodeTypes.leaf).length
}
export function hasPendingProposals(state: EngineState): boolean {
  return Object.keys(nativeState(state).unappliedProposals).length > 0
}

export function stateCiphersuiteID(state: EngineState): number {
  return nativeState(state).groupContext.cipherSuite
}

export function stateCiphersuiteName(state: EngineState): string {
  const ciphersuite = stateCiphersuiteID(state)
  if (ciphersuite !== MLS_CIPHERSUITE_ID) throw new UnsupportedCiphersuiteError({ ciphersuite })
  return MLS_CIPHERSUITE_NAME
}

export function packageLeaf(bytes: KeyPackageBytes): OwnedLeaf {
  return ownedLeaf(decodePublicPackage(bytes).leafNode)
}

export function packageTokens(bytes: KeyPackageBytes): Array<string> {
  const extension = decodePublicPackage(bytes).extensions.find(
    (item) => item.extensionType === CAPABILITY_TOKENS_EXTENSION_TYPE,
  )
  return extension?.extensionData instanceof Uint8Array
    ? decodeCapabilityTokens(extension.extensionData)
    : []
}

export function retainedEpochs(state: EngineState): Array<bigint> {
  return [...nativeState(state).historicalReceiverData.keys()]
}

export type HistoricalTokenContext = {
  tree: TreeView
  extensions: Array<GroupExtension>
}

export function historicalTokenContext(
  state: EngineState,
  epoch: bigint,
): HistoricalTokenContext | undefined {
  const historical = nativeState(state).historicalReceiverData.get(epoch)
  if (historical == null) return undefined
  return {
    tree: treeView({ ...nativeState(state), ratchetTree: historical.ratchetTree } as NativeState),
    extensions: fromEngineExtensionList(historical.groupContext.extensions),
  }
}
