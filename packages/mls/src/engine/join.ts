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
  joinGroup as mlsJoinGroup,
  joinGroupExternal as mlsJoinGroupExternal,
  mlsMessageDecoder,
  mlsMessageEncoder,
  nodeTypes,
  proposalOrRefTypes,
  wireformats,
} from 'ts-mls'

import { decodeGroupAnchor, GROUP_ANCHOR_EXTENSION_TYPE } from '../anchor.js'
import { parseMLSCredentialIdentity } from '../credential.js'
import { LeafBindingError } from '../errors.js'
import { buildLeafCapabilities, resolveMlsContext } from '../group-context.js'
import { defaultKeyPackageLifetime } from '../group-credential.js'
import type { JoinGroupExternalParams } from '../group-welcome.js'
import type { PrepareLifecycleGateParams } from '../lifecycle.js'
import { prepareLifecycleGate } from '../lifecycle.js'
import type { GroupOptions, Invite, KeyPackageBundle, YieldOptions } from '../types.js'
import { batchAuthService, verifyLeafCredential } from './authentication.js'
import { makeEngineCredential as makeMLSCredential } from './credential.js'
import { fromEngineExtensionList, toEngineCapabilities } from './extensions.js'
import { incomingFacts } from './incoming.js'
import { decodePrivatePackage, decodePublicPackage } from './key-package-codec.js'
import type { EngineContext, EngineState } from './state.js'

export async function joinEngineWelcome(
  params: {
    context: EngineContext
    welcome: Uint8Array
    keyPackageBundle: KeyPackageBundle
    invite: Invite
    options?: GroupOptions
  } & YieldOptions,
) {
  const { context, welcome, keyPackageBundle, invite, options } = params
  const decodedWelcome = mlsMessageDecoder(welcome, 0)
  if (
    decodedWelcome == null ||
    decodedWelcome[1] !== welcome.length ||
    decodedWelcome[0].wireformat !== wireformats.mls_welcome
  ) {
    throw new Error('processWelcome: expected a framed MLSMessage(Welcome)')
  }

  const state = await mlsJoinGroup({
    context: {
      ...context,
      authService: batchAuthService(async (item) => {
        const { credential, signaturePublicKey } = item
        await verifyLeafCredential(credential, signaturePublicKey, {
          crypto: options?.crypto,
          yield: params.yield,
          judging: () => ({ stage: 'structural', mode: 'rejudge' }),
        })
        return true
      }),
    },
    welcome: decodedWelcome[0].welcome,
    keyPackage: decodePublicPackage(keyPackageBundle.publicPackage),
    privateKeys: decodePrivatePackage(keyPackageBundle.privatePackage),
  })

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

  return { state: state as EngineState }
}

export async function joinEngineExternal(params: JoinGroupExternalParams) {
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
  // Discriminated-union narrow via the literal wireformat tag — no cast needed.
  const { groupInfo } = message

  // A resync must target the group this credential names. The returned handle reports
  // `credential.groupID` whatever group it joins, so without this a caller steered onto
  // a GroupInfo for another group would hold a handle that lies about its identity.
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
  const context = await resolveMlsContext(options, anchor)
  const originalCredentials: Array<{ credential: Credential; signaturePublicKey: Uint8Array }> = []
  const joinContext = {
    ...context,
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
      await verifyLeafCredential(leafCredential, signaturePublicKey, {
        crypto: options?.crypto,
        yield: params.yield,
        judging: () => ({ stage: 'structural', mode: 'rejudge' }),
        leafLifetime: () =>
          anchor.controller == null ? undefined : (anchor.leafLifetime ?? 86_400),
        trustedGrantLifetime: () =>
          anchor.controller == null ? undefined : (anchor.trustedGrantLifetime ?? 2_592_000),
      })
      originalCredentials.push({ credential: leafCredential, signaturePublicKey })
      return true
    }),
  }

  // The rejoining leaf must advertise every GroupContext extension the group uses, or
  // ts-mls rejects the external join. Derive them from the GroupInfo being resynced
  // against, honoring an explicit capabilities override.
  const keyPackage = await generateKeyPackageWithKey({
    lifetime: defaultKeyPackageLifetime(),
    credential: makeMLSCredential({ identity, controller }),
    signatureKeyPair: { signKey: identity.privateKey, publicKey: identity.publicKey },
    cipherSuite: context.cipherSuite,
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

  const commitMessage = encode(mlsMessageEncoder, commit)

  return {
    state: newState as EngineState,
    context,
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
      // Only the replaced leaf's credential and key affect the lifecycle predicates.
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
        ...(newState as EngineState),
        ratchetTree: beforeTree,
        groupContext: groupInfo.groupContext,
      }
      return {
        sourceState,
        facts: (state: EngineState) =>
          incomingFacts(state, {
            kind: 'commit',
            senderLeafIndex: undefined,
            proposals,
          }),
        prepareGate: (params: Omit<PrepareLifecycleGateParams, 'externalLeaf'>) =>
          prepareLifecycleGate({ ...params, externalLeaf: own.leaf }),
      }
    },
  }
}
