import { normalizeDID } from '@kokuin/token'
import {
  type Credential,
  contentTypes,
  decode,
  defaultCredentialTypes,
  defaultProposalTypes,
  encode,
  generateKeyPackageWithKey,
  isDefaultCredential,
  isDefaultProposal,
  type LeafIndex,
  joinGroupWithExtensions as mlsJoinGroup,
  joinGroupExternal as mlsJoinGroupExternal,
  mlsMessageDecoder,
  mlsMessageEncoder,
  nodeTypes,
  proposalOrRefTypes,
  wireformats,
} from 'ts-mls'

import {
  CAPABILITY_TOKENS_EXTENSION_TYPE,
  decodeGroupAnchor,
  GROUP_ANCHOR_EXTENSION_TYPE,
} from '../anchor.js'
import { decodeCapabilityTokens, tokenClosure, tokenSetOf } from '../capability-tokens.js'
import { assertNotRemoved } from '../creator-managed-join.js'
import { parseMLSCredentialIdentity } from '../credential.js'
import type { ControllerHeadResolutionOptions } from '../embedded-resolver.js'
import { LeafBindingError, UnsupportedCiphersuiteError } from '../errors.js'
import { buildLeafCapabilities, resolveMLSContext } from '../group-context.js'
import { defaultKeyPackageLifetime } from '../group-credential.js'
import type { JoinGroupExternalParams } from '../group-welcome.js'
import { leafKeyPair } from '../identity.js'
import { verifyLedgerEntry } from '../ledger.js'
import { type PrepareLifecycleGateParams, prepareLifecycleGate } from '../lifecycle.js'
import { DEVICE_ENTRY_TYPE, type DeviceValue, isDeviceValue } from '../registry.js'
import type { GroupOptions, Invite, KeyPackageBundle, YieldOptions } from '../types.js'
import { batchAuthService, verifyLeafCredential } from './authentication.js'
import { makeEngineCredential as makeMLSCredential } from './credential.js'
import { fromEngineExtensionList, toEngineCapabilities } from './extensions.js'
import { incomingFacts } from './incoming.js'
import { decodePrivatePackage, decodePublicPackage } from './key-package-codec.js'
import { type NativeState, nativeContext, nativeState } from './native-state.js'
import type { EngineContext, EngineState } from './state.js'
import { ownedLeaf } from './state-access.js'
import { MLS_CIPHERSUITE_ID } from './suites.js'

export function assertWelcomeCiphersuite(welcome: Uint8Array): void {
  if (welcome.length < 6) throw new Error('processWelcome: expected a framed MLSMessage(Welcome)')
  const view = new DataView(welcome.buffer, welcome.byteOffset, welcome.byteLength)
  if (view.getUint16(2) !== wireformats.mls_welcome)
    throw new Error('processWelcome: expected a framed MLSMessage(Welcome)')
  const ciphersuite = view.getUint16(4)
  if (ciphersuite !== MLS_CIPHERSUITE_ID) throw new UnsupportedCiphersuiteError({ ciphersuite })
}

export async function joinEngineWelcome(
  params: {
    context: EngineContext
    welcome: Uint8Array
    keyPackageBundle: KeyPackageBundle
    invite: Invite
    options?: GroupOptions
  } & YieldOptions,
) {
  const { context, welcome, keyPackageBundle, invite } = params
  assertWelcomeCiphersuite(welcome)
  const decodedWelcome = mlsMessageDecoder(welcome, 0)
  if (
    decodedWelcome == null ||
    decodedWelcome[1] !== welcome.length ||
    decodedWelcome[0].wireformat !== wireformats.mls_welcome
  ) {
    throw new Error('processWelcome: expected a framed MLSMessage(Welcome)')
  }

  const { state, groupInfoExtensions } = await mlsJoinGroup({
    context: {
      ...nativeContext(context),
      authService: batchAuthService(async () => {
        return true
      }),
    },
    welcome: decodedWelcome[0].welcome,
    keyPackage: decodePublicPackage(keyPackageBundle.publicPackage),
    privateKeys: decodePrivatePackage(keyPackageBundle.privatePackage),
  })

  const extension = groupInfoExtensions.find(
    (item) => item.extensionType === CAPABILITY_TOKENS_EXTENSION_TYPE,
  )
  const capabilityTokens =
    extension?.extensionData instanceof Uint8Array
      ? decodeCapabilityTokens(extension.extensionData)
      : []
  const joinedLeaf = state.ratchetTree[state.privatePath.leafIndex * 2]
  if (
    joinedLeaf?.nodeType !== nodeTypes.leaf ||
    !isDefaultCredential(joinedLeaf.leaf.credential) ||
    joinedLeaf.leaf.credential.credentialType !== defaultCredentialTypes.basic ||
    normalizeDID(parseMLSCredentialIdentity(joinedLeaf.leaf.credential.identity).id) !==
      normalizeDID(invite.recipientDID)
  ) {
    throw new Error('processWelcome: the joined leaf does not name the invite recipient')
  }

  return { state: state as NativeState, capabilityTokens }
}

export async function joinEngineExternal(
  params: JoinGroupExternalParams & ControllerHeadResolutionOptions,
) {
  const {
    identity,
    groupInfo: groupInfoBytes,
    credential,
    resync,
    options,
    authenticatedData,
    controller,
  } = params
  const message = decode(mlsMessageDecoder, groupInfoBytes)
  if (message == null) {
    throw new Error('Invalid groupInfo: failed to decode MLSMessage')
  }
  if (message.wireformat !== wireformats.mls_group_info) {
    throw new Error(
      `Invalid groupInfo: expected wireformat mls_group_info, got ${String(message.wireformat)}`,
    )
  }

  const { groupInfo } = message
  const ciphersuite = groupInfo.groupContext.cipherSuite
  if (ciphersuite !== MLS_CIPHERSUITE_ID) throw new UnsupportedCiphersuiteError({ ciphersuite })
  const extension = groupInfo.extensions.find(
    (item) => item.extensionType === CAPABILITY_TOKENS_EXTENSION_TYPE,
  )
  const capabilityTokens =
    extension?.extensionData instanceof Uint8Array
      ? decodeCapabilityTokens(extension.extensionData)
      : []

  const offeredGroupID = new TextDecoder().decode(groupInfo.groupContext.groupId)
  if (offeredGroupID !== credential.groupID) {
    throw new Error(
      `joinGroupExternal: groupInfo names group ${offeredGroupID}, not credential.groupID (${credential.groupID})`,
    )
  }

  const anchorExtension = groupInfo.groupContext.extensions.find(
    (extension) => extension.extensionType === GROUP_ANCHOR_EXTENSION_TYPE,
  )
  const anchor =
    anchorExtension?.extensionData instanceof Uint8Array
      ? decodeGroupAnchor(anchorExtension.extensionData)
      : null
  if (anchor == null) throw new Error('joinGroupExternal: the group has no valid anchor')
  if (params.ledgerEntries != null)
    await assertNotRemoved({
      anchor,
      groupID: offeredGroupID,
      ownDID: identity.id,
      extensions: fromEngineExtensionList(groupInfo.groupContext.extensions),
      ledgerEntries: params.ledgerEntries,
      crypto: options?.crypto,
      yield: params.yield,
    })
  const context = await resolveMLSContext(options, anchor)
  const originalCredentials: Array<{ credential: Credential; signaturePublicKey: Uint8Array }> = []
  const joinContext = {
    ...nativeContext(context),
    authService: batchAuthService(async (item) => {
      const { credential: leafCredential, signaturePublicKey } = item
      if (
        !isDefaultCredential(leafCredential) ||
        leafCredential.credentialType !== defaultCredentialTypes.basic
      )
        return false
      const parsed = parseMLSCredentialIdentity(leafCredential.identity)
      if (anchor.controller != null && parsed.controller == null)
        throw new LeafBindingError('floating-refused')
      if (
        anchor.controller != null &&
        parsed.controller != null &&
        normalizeDID(parsed.controller.id) !== normalizeDID(anchor.controller)
      )
        throw new LeafBindingError('controller-mismatch')
      originalCredentials.push({ credential: leafCredential, signaturePublicKey })
      return true
    }),
  }

  const leafKey = leafKeyPair(identity)
  const keyPackage = await generateKeyPackageWithKey({
    lifetime: defaultKeyPackageLifetime(),
    credential: makeMLSCredential({ identity, controller }),
    signatureKeyPair: {
      signKey: leafKey.privateKey,
      publicKey: leafKey.publicKey,
    },
    cipherSuite: nativeContext(context).cipherSuite,
    capabilities: toEngineCapabilities(
      buildLeafCapabilities(
        fromEngineExtensionList(groupInfo.groupContext.extensions),
        options?.capabilities,
      ),
    ),
  })

  const { commit, newState } = await mlsJoinGroupExternal({
    context: joinContext,
    groupInfo,
    keyPackage: keyPackage.publicPackage,
    privateKeys: keyPackage.privatePackage,
    resync,
    ...(authenticatedData != null && { authenticatedData }),
  })

  const carried = tokenSetOf(capabilityTokens)
  const cited = new Set<string>()
  for (const item of originalCredentials) {
    if (
      !isDefaultCredential(item.credential) ||
      item.credential.credentialType !== defaultCredentialTypes.basic
    )
      continue
    const binding = parseMLSCredentialIdentity(item.credential.identity).controller
    if (binding?.capabilityDigest != null) cited.add(binding.capabilityDigest)
    if (binding?.holderGrantDigest != null) cited.add(binding.holderGrantDigest)
  }
  for (const token of params.ledgerEntries ?? []) {
    const verified = await verifyLedgerEntry<DeviceValue>({
      token,
      crypto: options?.crypto,
      yield: params.yield,
    })
    if (verified?.entry.type === DEVICE_ENTRY_TYPE && isDeviceValue(verified.entry.value)) {
      const value = verified.entry.value
      if (value.proof != null) params.controllerHeadCache?.addChainSource(value.proof.chain)
      for (const digest of value.survivors ?? []) cited.add(digest)
    }
  }
  const allowed = new Set(cited)
  for (const digest of cited) {
    if (carried.has(digest)) {
      for (const member of tokenClosure({ digest, lookup: { held: new Map(), carried } }))
        allowed.add(member)
    }
  }
  for (const digest of carried.keys()) {
    if (!allowed.has(digest)) throw new LeafBindingError('capability-invalid')
  }

  for (const item of originalCredentials) {
    await verifyLeafCredential({
      credential: item.credential,
      signaturePublicKey: item.signaturePublicKey,
      deps: {
        controllerHeadCache: params.controllerHeadCache,
        resolveControllerChain: options?.resolveControllerChain,
        tokens: () => ({
          held: new Map(),
          carried: tokenSetOf([...capabilityTokens, ...(options?.capabilityTokens ?? [])]),
        }),
        crypto: options?.crypto,
        yield: params.yield,
        judging: () => ({ stage: 'structural', mode: 'rejudge' }),
        leafLifetime: () =>
          anchor.controller == null ? undefined : (anchor.leafLifetime ?? 86_400),
        trustedGrantLifetime: () =>
          anchor.controller == null ? undefined : (anchor.trustedGrantLifetime ?? 2_592_000),
      },
    })
  }

  const commitMessage = encode(mlsMessageEncoder, commit)

  return {
    capabilityTokens,
    state: newState as NativeState,
    context: nativeContext(context),
    anchor,
    commitMessage,
    prepareSource() {
      const ownIndex = newState.privatePath.leafIndex
      const own = newState.ratchetTree[ownIndex * 2]
      const previous = originalCredentials.find(
        ({ credential: candidate }) =>
          isDefaultCredential(candidate) &&
          candidate.credentialType === defaultCredentialTypes.basic &&
          normalizeDID(parseMLSCredentialIdentity(candidate.identity).id) ===
            normalizeDID(identity.id),
      )
      if (own?.nodeType !== nodeTypes.leaf || previous == null)
        throw new LeafBindingError('identity-change')

      if (commit.publicMessage.content.contentType !== contentTypes.commit)
        throw new Error('Expected external commit')
      const proposals = commit.publicMessage.content.commit.proposals.map((proposal) => {
        if (proposal.proposalOrRefType !== proposalOrRefTypes.proposal)
          throw new Error('Expected inline proposal')
        return { proposal: proposal.proposal, senderLeafIndex: ownIndex as LeafIndex }
      })
      const removed = proposals.find(
        ({ proposal }) =>
          isDefaultProposal(proposal) && proposal.proposalType === defaultProposalTypes.remove,
      )?.proposal
      if (
        removed == null ||
        !isDefaultProposal(removed) ||
        removed.proposalType !== defaultProposalTypes.remove
      )
        throw new Error('Missing replacement target')
      const beforeTree = newState.ratchetTree.slice()
      beforeTree[ownIndex * 2] = undefined
      beforeTree[removed.remove.removed * 2] = { ...own, leaf: { ...own.leaf, ...previous } }

      const sourceState: EngineState = {
        ...(newState as NativeState),
        ratchetTree: beforeTree,
        groupContext: groupInfo.groupContext,
      } as NativeState
      return {
        sourceState: nativeState(sourceState),
        facts: (state: EngineState) =>
          incomingFacts(nativeState(state), {
            kind: 'commit',
            senderLeafIndex: undefined,
            proposals,
          }),
        prepareGate: (params: Omit<PrepareLifecycleGateParams, 'externalLeaf'>) =>
          prepareLifecycleGate({ ...params, externalLeaf: ownedLeaf(own.leaf) }),
      }
    },
  }
}
