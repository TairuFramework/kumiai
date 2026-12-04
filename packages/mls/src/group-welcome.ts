import { normalizeDID, type OwnIdentity } from '@kokuin/token'
import type { Now } from '@sozai/runtime'
import {
  type ClientState,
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
  type Welcome,
  wireformats,
} from 'ts-mls'

import { decodeGroupAnchor, GROUP_ANCHOR_EXTENSION_TYPE } from './anchor.js'
import { batchAuthService, verifyLeafCredential } from './authentication.js'
import { sanitizeRatchetTree } from './codec.js'
import {
  type ControllerBinding,
  type MemberCredential,
  parseMLSCredentialIdentity,
} from './credential.js'
import { LeafBindingError } from './errors.js'
import { buildLeafCapabilities, resolveMlsContext } from './group-context.js'
import {
  assertBindingAuthorTime,
  defaultKeyPackageLifetime,
  makeMLSCredential,
} from './group-credential.js'
import { buildCommitPolicyContext, GroupHandle } from './group-handle.js'
import { assertHeadMatches, computeHead, readLedgerHead } from './head.js'
import { ledgerEntryDigest, verifyLedgerEntry } from './ledger.js'
import { prepareLifecycleGate, validateWelcomeTree } from './lifecycle.js'
import type { DeviceRegistry } from './registry.js'
import { ROLE_ENTRY_TYPE } from './roster.js'
import type { GroupOptions, Invite, KeyPackageBundle, YieldOptions } from './types.js'

export type ProcessWelcomeResult = {
  group: GroupHandle
  credential: MemberCredential
}

export type ProcessWelcomeParams = YieldOptions & {
  identity: OwnIdentity
  invite: Invite
  welcome: Uint8Array | Welcome
  keyPackageBundle: KeyPackageBundle
  ratchetTree?: unknown
  options?: GroupOptions
}

type JoinGroupParams = Parameters<typeof mlsJoinGroup>[0]

export async function processWelcome(params: ProcessWelcomeParams): Promise<ProcessWelcomeResult> {
  const { identity, invite, welcome, keyPackageBundle, ratchetTree, options } = params
  const context = await resolveMlsContext(options)

  if (normalizeDID(invite.recipientDID) !== normalizeDID(identity.id)) {
    throw new Error('processWelcome: the invite recipient is not this identity')
  }

  let resolvedWelcome: unknown = welcome
  if (welcome instanceof Uint8Array) {
    const decoded = decode(mlsMessageDecoder, welcome)
    if (decoded == null || decoded.wireformat !== wireformats.mls_welcome) {
      throw new Error('processWelcome: expected a framed MLSMessage(Welcome)')
    }
    resolvedWelcome = decoded.welcome
  }

  const sanitizedTree = Array.isArray(ratchetTree) ? sanitizeRatchetTree(ratchetTree) : ratchetTree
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
    welcome: resolvedWelcome as JoinGroupParams['welcome'],
    keyPackage: keyPackageBundle.publicPackage as JoinGroupParams['keyPackage'],
    privateKeys: keyPackageBundle.privatePackage as JoinGroupParams['privateKeys'],
    ...(sanitizedTree != null && {
      ratchetTree: sanitizedTree as JoinGroupParams['ratchetTree'],
    }),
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

  const credential: MemberCredential = {
    id: identity.id,
    groupID: invite.groupID,
  }

  const group = await GroupHandle.create({
    crypto: options?.crypto,
    yield: params.yield,
    state,
    credential,
    context,
    commitPolicy: options?.commitPolicy,
    resolveLedgerEntries: options?.resolveLedgerEntries,
    onLedgerEntries: options?.onLedgerEntries,
  })
  const authenticated = readLedgerHead(group)
  if (authenticated == null) {
    throw new Error('processWelcome: the group has no ledger head extension')
  }
  assertHeadMatches({
    expected: authenticated.head,
    actual: computeHead({
      groupID: invite.groupID,
      entryIDs: invite.ledgerEntries.map(ledgerEntryDigest),
    }),
  })

  if (group.anchor.controller == null) {
    let namesSelf = false
    for (const token of invite.ledgerEntries) {
      const verified = await verifyLedgerEntry({
        token,
        crypto: options?.crypto,
        yield: params.yield,
      })
      if (
        verified?.entry.type === ROLE_ENTRY_TYPE &&
        verified.entry.groupID === invite.groupID &&
        normalizeDID(verified.entry.subject) === normalizeDID(identity.id)
      )
        namesSelf = true
    }
    if (!namesSelf)
      throw new Error('processWelcome: the invite carries no role entry naming this identity')
  }
  await group.applyLedgerEntries(invite.ledgerEntries, params)
  await validateWelcomeTree(group, {
    registry: group.registry,
    stage: 'full',
    mode: 'rejudge',
    yield: params.yield,
  })

  return { group, credential }
}

export type ProcessWelcomeOnceParams = ProcessWelcomeParams & {
  joined: Iterable<string>
}

export async function processWelcomeOnce(
  params: ProcessWelcomeOnceParams,
): Promise<ProcessWelcomeResult | null> {
  const { joined, ...welcomeParams } = params
  const held = new Set(joined)
  const result = await processWelcome(welcomeParams)
  if (held.has(result.group.groupID)) {
    return null
  }
  return result
}

export type JoinGroupExternalParamsBeforeBindingParams = {
  pending: GroupHandle
  source: GroupHandle
}

export type JoinGroupExternalParams = YieldOptions & {
  now: Now
  identity: OwnIdentity
  groupInfo: Uint8Array
  credential: MemberCredential
  resync: true
  ledgerEntries?: Array<string>
  controller?: ControllerBinding
  options?: GroupOptions
  authenticatedData?: Uint8Array
  /** @internal */
  beforeBinding?: (params: JoinGroupExternalParamsBeforeBindingParams) => Promise<void>
}

export type JoinGroupExternalResult = {
  commitMessage: Uint8Array
  group: GroupHandle
  /** @internal */
  sourceTree: ClientState['ratchetTree']
  sourceRegistry: DeviceRegistry
}

export async function joinGroupExternal(
  params: JoinGroupExternalParams,
): Promise<JoinGroupExternalResult> {
  const {
    identity,
    groupInfo: groupInfoBytes,
    credential,
    resync,
    options,
    authenticatedData,
    controller,
    ledgerEntries,
  } = params

  if (normalizeDID(identity.id) !== normalizeDID(credential.id)) {
    throw new Error(
      `joinGroupExternal: identity.id (${identity.id}) must match credential.id (${credential.id}) for resync`,
    )
  }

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

  const keyPackage = await generateKeyPackageWithKey({
    lifetime: defaultKeyPackageLifetime(),
    credential: makeMLSCredential({ identity, controller }),
    signatureKeyPair: { signKey: identity.privateKey, publicKey: identity.publicKey },
    cipherSuite: context.cipherSuite,
    capabilities: buildLeafCapabilities(groupInfo.groupContext.extensions, options?.capabilities),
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

  const group = await GroupHandle.create({
    crypto: options?.crypto,
    yield: params.yield,
    state: newState,
    credential,
    context,
    commitPolicy: options?.commitPolicy,
    resolveLedgerEntries: options?.resolveLedgerEntries,
    onLedgerEntries: options?.onLedgerEntries,
  })

  const ownIndex = newState.privatePath.leafIndex
  const own = newState.ratchetTree[ownIndex * 2]
  const previous = originalCredentials.find(
    ({ credential: candidate }) =>
      isDefaultCredential(candidate) &&
      candidate.credentialType === defaultCredentialTypes.basic &&
      normalizeDID(parseMLSCredentialIdentity(candidate.identity).id) === normalizeDID(identity.id),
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
  const before = await GroupHandle.create({
    crypto: options?.crypto,
    yield: params.yield,
    state: { ...newState, ratchetTree: beforeTree, groupContext: groupInfo.groupContext },
    credential,
    context: await resolveMlsContext(options, anchor),
  })
  if (ledgerEntries != null) {
    await before.bootstrapLedger({ tokens: ledgerEntries, yield: params.yield })
    await group.bootstrapLedger({ tokens: ledgerEntries, yield: params.yield })
  }
  await params.beforeBinding?.({ pending: group, source: before })
  if (anchor.controller != null && controller == null)
    throw new LeafBindingError('floating-refused')
  assertBindingAuthorTime({
    controller: controller,
    nowSeconds: Math.floor(params.now() / 1000),
  })
  const gate = await prepareLifecycleGate({
    yield: params.yield,
    group: before,
    entries: [],
    candidateRegistry: before.registry,
    context: buildCommitPolicyContext(before, {
      baseRoster: before.roster,
      candidateRoster: before.roster,
      entryIDs: [],
      enactedDeviceEntries: [],
    }),
    externalLeaf: own.leaf,
  })
  await gate.check({ kind: 'commit', senderLeafIndex: undefined, proposals })
  await gate.postApply(newState)
  await validateWelcomeTree(group, {
    registry: group.registry,
    stage: 'full',
    mode: 'rejudge',
    yield: params.yield,
  })
  return { commitMessage, group, sourceTree: beforeTree, sourceRegistry: before.registry }
}
