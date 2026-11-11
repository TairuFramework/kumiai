import { normalizeDID } from '@kokuin/token'
import type { GroupHandle } from '@kumiai/mls'
import { parseMLSCredentialIdentity } from '@kumiai/mls'
import { fromB64U, toB64U } from '@sozai/codec'
import {
  type Capabilities,
  type Decoder,
  decode,
  defaultExtensionTypes,
  defaultLifetimeConfig,
  type Encoder,
  encode,
  isDefaultExtension,
  type KeyPackage,
  keyPackageDecoder,
  keyPackageEncoder,
  type LeafNode,
  type LeafNodeExtension,
  type LeafNodeKeyPackage,
  leafNodeSources,
  type Signature,
  ValidationError,
} from 'ts-mls'

import { encodeStoredValue } from '../../src/persistence-codec.js'

const {
  leafNodeDecoder,
  leafNodeEncoder,
  verifyLeafNodeSignature,
  verifyLeafNodeSignatureKeyPackage,
} = (await import(new URL('./leafNode.js', import.meta.resolve('ts-mls')).href)) as {
  leafNodeDecoder: Decoder<LeafNode>
  leafNodeEncoder: Encoder<LeafNode>
  verifyLeafNodeSignature(
    leaf: LeafNode,
    groupID: Uint8Array,
    index: number,
    signature: Signature,
  ): Promise<boolean>
  verifyLeafNodeSignatureKeyPackage(
    leaf: LeafNodeKeyPackage,
    signature: Signature,
  ): Promise<boolean>
}
const { verifyKeyPackage } = (await import(
  new URL('./keyPackage.js', import.meta.resolve('ts-mls')).href
)) as { verifyKeyPackage(value: KeyPackage, signature: Signature): Promise<boolean> }

const { extensionsSupportedByCapabilities } = (await import(
  new URL('./extension.js', import.meta.resolve('ts-mls')).href
)) as {
  extensionsSupportedByCapabilities(
    extensions: Array<LeafNodeExtension>,
    capabilities: Capabilities,
  ): boolean
}

export type MemoryLeafCommit = {
  epoch: number
  committerDID: string
  signerDID?: string
  entryIDs: Array<string>
  head?: string
  tag?: string
  branch?: string
  external?: boolean
  adds?: Array<string>
  removes?: Array<string>
  invalidContent?: true
  missingProposal?: true
  keyPackages?: Record<string, string>
  updatedLeaf?: string
  externalLeaf?: string
  externalSignature?: string
}

export const encodeMemoryKeyPackage = (value: KeyPackage) =>
  toB64U(encode(keyPackageEncoder, value))
export const encodeMemoryLeaf = (value: LeafNode) => toB64U(encode(leafNodeEncoder, value))

function leaf(bytes: string): LeafNode {
  if (typeof bytes !== 'string') throw new Error('Invalid memory leaf encoding')
  const value = decode(leafNodeDecoder, fromB64U(bytes))
  if (value === undefined || encodeMemoryLeaf(value) !== bytes)
    throw new Error('Invalid memory leaf')
  return value
}

export function memoryLeafInputs(commit: MemoryLeafCommit) {
  const packages = new Map<string, KeyPackage>()
  if (commit.keyPackages !== undefined) {
    if (
      commit.keyPackages === null ||
      typeof commit.keyPackages !== 'object' ||
      Array.isArray(commit.keyPackages)
    )
      throw new Error('Invalid memory key packages')
    for (const [did, bytes] of Object.entries(commit.keyPackages)) {
      if (typeof bytes !== 'string') throw new Error('Invalid memory key package encoding')
      const value = decode(keyPackageDecoder, fromB64U(bytes))
      if (
        value === undefined ||
        encodeMemoryKeyPackage(value) !== bytes ||
        !('identity' in value.leafNode.credential) ||
        normalizeDID(parseMLSCredentialIdentity(value.leafNode.credential.identity).id) !==
          normalizeDID(did)
      )
        throw new Error('Memory key package identity mismatch')
      packages.set(did, value)
    }
  }
  return {
    packages,
    updated: commit.updatedLeaf === undefined ? undefined : leaf(commit.updatedLeaf),
    external: commit.externalLeaf === undefined ? undefined : leaf(commit.externalLeaf),
  }
}

export function memoryLeafProjection(commit: MemoryLeafCommit): Map<string, LeafNode> {
  const { packages, updated, external } = memoryLeafInputs(commit)
  const result = new Map<string, LeafNode>(
    [...packages].map(([did, value]) => [normalizeDID(did), value.leafNode]),
  )
  for (const value of [updated, external]) {
    if (value === undefined || !('identity' in value.credential)) continue
    result.set(normalizeDID(parseMLSCredentialIdentity(value.credential.identity).id), value)
  }
  return result
}

export function memoryExternalSignatureInput(
  group: GroupHandle,
  commit: MemoryLeafCommit,
): Uint8Array {
  const { tag: _tag, externalSignature: _signature, ...body } = commit
  return encodeStoredValue({
    domain: 'kumiai/test-memory-external/v1',
    groupID: group.groupID,
    authenticator: group.state.keySchedule.epochAuthenticator,
    body,
  })
}

function validateLeafCapabilities(group: GroupHandle, value: LeafNode): void {
  for (const extension of group.state.groupContext.extensions) {
    if (
      !isDefaultExtension(extension) ||
      extension.extensionType !== defaultExtensionTypes.required_capabilities
    )
      continue
    const required = extension.extensionData
    if (
      !required.credentialTypes.every((id) => value.capabilities.credentials.includes(id)) ||
      !required.extensionTypes.every((id) => value.capabilities.extensions.includes(id)) ||
      !required.proposalTypes.every((id) => value.capabilities.proposals.includes(id))
    )
      throw new ValidationError('LeafNode does not support required capabilities')
  }
  if (!extensionsSupportedByCapabilities(value.extensions, value.capabilities))
    throw new ValidationError('LeafNode contains extension not listed in capabilities')
}

export async function verifyMemoryLeafInputs(
  group: GroupHandle,
  commit: MemoryLeafCommit,
  phase: 'header' | 'receive' = 'receive',
) {
  const inputs = memoryLeafInputs(commit)
  const signature = group.context.cipherSuite.signature
  const adds = commit.adds ?? []
  if (
    new Set(adds.map(normalizeDID)).size !== adds.length ||
    inputs.packages.size !== adds.length ||
    [...inputs.packages.keys()].some((did) => !adds.includes(did))
  )
    throw new Error('Memory Add requires exact key packages')
  const removed = new Set((commit.removes ?? []).map(normalizeDID))
  const retained = group.listMembers().filter(({ id }) => !removed.has(normalizeDID(id)))
  const keys = new Set<string>()
  const signatureKeys = new Set<string>()
  for (const [did, value] of inputs.packages) {
    if (retained.some(({ id }) => normalizeDID(id) === normalizeDID(did)))
      throw new Error('Memory Add already in group')
    const key = toB64U(value.leafNode.hpkePublicKey)
    const signatureKey = toB64U(value.leafNode.signaturePublicKey)
    if (keys.has(key) || signatureKeys.has(signatureKey))
      throw new Error('Duplicate memory Add key')
    keys.add(key)
    signatureKeys.add(signatureKey)
    for (const node of group.state.ratchetTree) {
      if (node?.nodeType === 2 && toB64U(node.parent.hpkePublicKey) === key)
        throw new Error('Duplicate memory parent key')
      if (node?.nodeType !== 1) continue
      const id =
        'identity' in node.leaf.credential
          ? parseMLSCredentialIdentity(node.leaf.credential.identity).id
          : undefined
      if (id !== undefined && removed.has(normalizeDID(id))) continue
      if (
        toB64U(node.leaf.hpkePublicKey) === key ||
        toB64U(node.leaf.signaturePublicKey) === signatureKey
      )
        throw new Error('Duplicate memory leaf key')
      if (
        !node.leaf.capabilities.credentials.includes(value.leafNode.credential.credentialType) ||
        !value.leafNode.capabilities.credentials.includes(node.leaf.credential.credentialType)
      )
        throw new Error('Unsupported memory leaf credential')
    }
    validateLeafCapabilities(group, value.leafNode)
    if (toB64U(value.initKey) === key) throw new Error('Invalid memory key package init key')
    const now = BigInt(Math.floor(Date.now() / 1000))
    if (
      value.version !== group.state.groupContext.version ||
      value.cipherSuite !== group.context.cipherSuite.id ||
      ((group.context.clientConfig?.lifetimeConfig ?? defaultLifetimeConfig)
        .validateLifetimeOnReceive &&
        (value.leafNode.lifetime.notBefore > now || value.leafNode.lifetime.notAfter < now)) ||
      !(await verifyLeafNodeSignatureKeyPackage(value.leafNode, signature)) ||
      !(await verifyKeyPackage(value, signature))
    )
      throw new Error('Invalid signed memory key package')
  }
  if (inputs.updated !== undefined) {
    const index = group.findMemberLeafIndex(commit.committerDID)
    if (
      index === undefined ||
      !('identity' in inputs.updated.credential) ||
      normalizeDID(parseMLSCredentialIdentity(inputs.updated.credential.identity).id) !==
        normalizeDID(commit.committerDID) ||
      inputs.updated.leafNodeSource === leafNodeSources.key_package ||
      !(await verifyLeafNodeSignature(
        inputs.updated,
        group.state.groupContext.groupId,
        index,
        signature,
      ))
    )
      throw new Error('Invalid signed memory path leaf')
    if (phase === 'receive') validateLeafCapabilities(group, inputs.updated)
  }
  if (commit.external === true) {
    const value = inputs.external
    if (
      value === undefined ||
      !('identity' in value.credential) ||
      normalizeDID(parseMLSCredentialIdentity(value.credential.identity).id) !==
        normalizeDID(commit.committerDID) ||
      typeof commit.externalSignature !== 'string' ||
      !(await signature.verify(
        value.signaturePublicKey,
        memoryExternalSignatureInput(group, commit),
        fromB64U(commit.externalSignature),
      ))
    )
      throw new Error('Invalid memory external signature')
    const existing = group.findMemberLeafIndex(commit.committerDID)
    const occupied = new Set(
      group
        .listMembers()
        .filter(({ id }) => normalizeDID(id) !== normalizeDID(commit.committerDID))
        .map(({ leafIndex }) => leafIndex),
    )
    let index = 0
    while (occupied.has(index)) index++
    const valid =
      value.leafNodeSource === leafNodeSources.key_package
        ? await verifyLeafNodeSignatureKeyPackage(value as LeafNodeKeyPackage, signature)
        : await verifyLeafNodeSignature(value, group.state.groupContext.groupId, index, signature)
    if (existing === undefined || !valid) throw new Error('Invalid signed memory external leaf')
    if (phase === 'receive') validateLeafCapabilities(group, value)
  } else if (inputs.external !== undefined || commit.externalSignature !== undefined) {
    throw new Error('Unexpected memory external proof')
  }
  return inputs
}
