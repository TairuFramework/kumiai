import { normalizeDID, type OwnIdentity } from '@kokuin/token'
import { canonicalStringify } from '@sozai/codec'
import type { ClientState } from 'ts-mls'

import { decodeGroupAnchor } from './anchor.js'
import { verifyLeafCredential } from './authentication.js'
import {
  type ControllerBinding,
  didFromCredential,
  type MemberCredential,
  parseMLSCredentialIdentity,
} from './credential.js'
import { LeafBindingError } from './errors.js'
import { resolveMlsContext } from './group-context.js'
import {
  type CapturedRecoveryGroupInfo,
  createRecoveryRequest,
  openRecoveryGroupInfoFromPublic,
  type PublicRecoveryGroup,
  recoveryLeafForDID,
  SealedGroupInfoError,
} from './recovery.js'
import {
  type OpenedRecoveryVerdict,
  openRecoveryVerdict,
  recoverySignerEligibleFromPublic,
} from './recovery-verdict.js'
import { type DeviceRegistry, denySetOf } from './registry.js'
import type { GroupOptions, YieldOptions } from './types.js'

export type RecoveryTrustInputs = {
  groupID: string
  genesisAnchor: Uint8Array
  signerTree: ClientState['ratchetTree']
  registry: DeviceRegistry
  credential: MemberCredential
  binding: ControllerBinding | null
  ledger: Array<string>
  ciphersuiteName: string
}

export type CreateRecoveryRequestFromTrustParams = YieldOptions & {
  trust: RecoveryTrustInputs
  identity: OwnIdentity
  requestID: string
  deadlineMs?: number
  comparisonEpoch?: number
  options?: GroupOptions
}

export type AuthenticateRecoveryReplyParams = YieldOptions & {
  trust: RecoveryTrustInputs
  sealed: Uint8Array
  requestID: string
  requestKey: Uint8Array
  options: GroupOptions
}

export async function publicRecoveryGroup(
  trust: RecoveryTrustInputs,
  options: GroupOptions,
): Promise<PublicRecoveryGroup> {
  const anchor = decodeGroupAnchor(trust.genesisAnchor)
  if (anchor == null || trust.credential.groupID !== trust.groupID)
    throw new SealedGroupInfoError({
      reason: 'group-mismatch',
      message: 'Invalid retained recovery group binding',
    })
  const context = await resolveMlsContext(
    { ...options, ciphersuiteName: trust.ciphersuiteName },
    anchor,
  )
  return {
    groupID: trust.groupID,
    credential: trust.credential,
    context,
    crypto: options.crypto,
    anchor,
    genesisAnchor: trust.genesisAnchor,
    signerTree: trust.signerTree,
  }
}

async function assertTrustedMember(
  group: PublicRecoveryGroup,
  trust: RecoveryTrustInputs,
  did: string,
  options?: YieldOptions,
): Promise<void> {
  const member = recoveryLeafForDID(group.signerTree, did)
  if (member == null || !('identity' in member.credential))
    throw new SealedGroupInfoError({
      reason: 'unauthenticated',
      message: 'Recovery identity is absent from retained signer tree',
    })
  const parsed = parseMLSCredentialIdentity(member.credential.identity)
  if (group.anchor.controller != null && parsed.controller?.id !== group.anchor.controller)
    throw new SealedGroupInfoError({
      reason: 'unauthenticated',
      message: 'Retained signer has the wrong controller binding',
    })
  // Keep reader exceptions outside the credential verifier's rejection boundary.
  const denied = denySetOf(trust.registry)
  await verifyLeafCredential(member.credential, member.signaturePublicKey, {
    yield: options?.yield,
    crypto: group.crypto,
    deviceDenySet: () => denied,
    judging: () => ({ registry: trust.registry, stage: 'full', mode: 'rejudge' }),
    leafLifetime: () => group.anchor.leafLifetime,
    trustedGrantLifetime: () => group.anchor.trustedGrantLifetime,
  })
}

export async function assertTrustedRecoveryOwner(
  group: PublicRecoveryGroup,
  trust: RecoveryTrustInputs,
  options?: YieldOptions,
): Promise<void> {
  if (trust.registry.devices.get(normalizeDID(trust.credential.id))?.status === 'revoked')
    throw new SealedGroupInfoError({
      reason: 'unauthenticated',
      message: 'Retained recovery owner is denied',
    })
  const owner = recoveryLeafForDID(group.signerTree, trust.credential.id)
  if (owner == null || !('identity' in owner.credential))
    throw new SealedGroupInfoError({
      reason: 'unauthenticated',
      message: 'Retained recovery owner is absent',
    })
  const held = parseMLSCredentialIdentity(owner.credential.identity).controller ?? null
  if (canonicalStringify(held) !== canonicalStringify(trust.binding))
    throw new SealedGroupInfoError({
      reason: 'unauthenticated',
      message: 'Retained recovery owner binding does not match',
    })
  await assertTrustedMember(group, trust, trust.credential.id, options)
}

export async function assertTrustedRecoverySigner(
  group: PublicRecoveryGroup,
  trust: RecoveryTrustInputs,
  signer: string,
  publicKey?: Uint8Array,
  options?: YieldOptions,
): Promise<void> {
  let signerGroup = group
  if (publicKey !== undefined) {
    const member = recoveryLeafForDID(group.signerTree, signer)
    const first = group.signerTree.findIndex((node) => node?.nodeType === 1 && node.leaf === member)
    const selected = group.signerTree.findIndex(
      (node) =>
        node?.nodeType === 1 &&
        didFromCredential(node.leaf.credential) === normalizeDID(signer) &&
        publicKey.length === node.leaf.signaturePublicKey.length &&
        publicKey.every((byte, index) => byte === node.leaf.signaturePublicKey[index]),
    )
    if (first < 0 || selected < 0)
      throw new SealedGroupInfoError({
        reason: 'unauthenticated',
        message: 'Recovery signing key is absent from retained tree',
      })
    if (first !== selected) {
      // DID-based authority checks must select this key while retaining every member's time floor.
      const signerTree = group.signerTree.slice()
      ;[signerTree[first], signerTree[selected]] = [signerTree[selected], signerTree[first]]
      signerGroup = { ...group, signerTree }
    }
  }
  await assertTrustedMember(signerGroup, trust, signer, options)
  if (
    signerGroup.anchor.controller != null &&
    !(await recoverySignerEligibleFromPublic({
      crypto: signerGroup.crypto,
      yield: options?.yield,
      tree: signerGroup.signerTree,
      anchor: signerGroup.anchor,
      known: trust.registry,
      signer,
    }))
  )
    throw new SealedGroupInfoError({
      reason: 'unauthenticated',
      message: 'Ineligible retained recovery signer',
    })
}

export async function createRecoveryRequestFromTrust(
  params: CreateRecoveryRequestFromTrustParams,
): Promise<{ request: string; requestKey: Uint8Array }> {
  const { trust, identity, requestID } = params
  const group = await publicRecoveryGroup(trust, params.options ?? {})
  const held = await createRecoveryRequest({
    group,
    identity,
    requestID,
    comparisonEpoch: params.comparisonEpoch,
    yield: params.yield,
  })
  return { request: held.request, requestKey: held.ephemeralPrivateKey }
}

export async function authenticateRecoveryReply(
  params: AuthenticateRecoveryReplyParams,
): Promise<CapturedRecoveryGroupInfo | null> {
  const { trust, sealed, requestID, requestKey, options } = params
  // Provider construction and local key faults must not become wire refusals.
  if (requestKey.length !== 32) throw new Error('Invalid retained recovery request key length')
  try {
    const group = await publicRecoveryGroup(trust, options)
    await assertTrustedRecoveryOwner(group, trust, params)
    const reply = await openRecoveryGroupInfoFromPublic({
      group,
      sealed,
      requestID,
      ephemeralPrivateKey: requestKey,
      captured: true,
      yield: params.yield,
    })
    await assertTrustedRecoverySigner(group, trust, reply.signer, undefined, params)
    return reply
  } catch (error) {
    if (error instanceof SealedGroupInfoError || error instanceof LeafBindingError) return null
    throw error
  }
}

export async function openRecoveryVerdictFromTrust(
  params: AuthenticateRecoveryReplyParams,
): Promise<OpenedRecoveryVerdict> {
  const { trust, sealed, requestID, requestKey, options } = params
  const group = await publicRecoveryGroup(trust, options)
  await assertTrustedRecoveryOwner(group, trust, params)
  const opened = await openRecoveryVerdict({
    group,
    sealed,
    requestID,
    ephemeralPrivateKey: requestKey,
    retainedTrust: true,
    yield: params.yield,
  })
  // Controller-less confirmations gain authority from the caller's candidate-derived tuple/tag check.
  if (group.anchor.controller != null || opened.verdict.verdict !== 'confirmed')
    await assertTrustedRecoverySigner(group, trust, opened.signer, undefined, params)
  return opened
}
