import {
  encodeMultibase,
  isVerifiedToken,
  normalizeDID,
  type SigningIdentity,
  stringifyToken,
  verifyToken,
} from '@kokuin/token'
import { hmac } from '@noble/hashes/hmac.js'
import { sha256 } from '@noble/hashes/sha2.js'
import type { Now } from '@sozai/runtime'

import { bindingLimitsOf } from './anchor.js'
import { readCapability } from './capability.js'
import { resolveToken } from './capability-tokens.js'
import { foldChain } from './controller-log.js'
import type { ControllerBinding } from './credential.js'
import {
  ControllerHeadUnavailableError,
  createControllerHeadCache,
  resolveControllerHead,
} from './embedded-resolver.js'
import { assertDirectGrant } from './engine/authentication.js'
import { treeView } from './engine/tree.js'
import type { GroupHandle } from './group-handle.js'
import { engineStateFor } from './group-handle.js'
import { authorityIdentity } from './identity.js'
import {
  attestedTreeTime,
  type CommitRejectionReason,
  isCommitRejectionReason,
  leafExpiry,
} from './lifecycle.js'
import { effectiveAuthorityOf, memberRootStatus } from './member-root.js'
import {
  type OpenSealedGroupInfoParams,
  openSealedReply,
  type SealedReplyKind,
  sealToRequest,
  verifyRecoveryRequest,
} from './recovery.js'
import type { DeviceRegistry } from './registry.js'

export type RecoveryRefusalReason = CommitRejectionReason | 'transition'
export type RecoveryVerdict = {
  groupID: string
  requestID: string
  position: string
  commitDigest: string
} & (
  | { verdict: 'confirmed'; epoch: number; tag: string }
  | { verdict: 'superseded' }
  | { verdict: 'refused'; reason: RecoveryRefusalReason }
)
export type OpenedRecoveryVerdict = { signer: string; verdict: RecoveryVerdict }

const utf8 = new TextEncoder()
const VERDICT_TYPE = 'kumiai.recovery-verdict'
const VERDICT_REPLY: SealedReplyKind = {
  hpkeInfo: utf8.encode('kumiai/mls/recovery-verdict/v1'),
  aadDomain: utf8.encode('kumiai/mls/recovery-verdict-aad/v1'),
  version: 1,
  fail: ({ message, options }) => new Error(message, options),
}

function frame(value: string): Uint8Array {
  const bytes = utf8.encode(value)
  const out = new Uint8Array(4 + bytes.length)
  new DataView(out.buffer).setUint32(0, bytes.length, false)
  out.set(bytes, 4)
  return out
}

export type ConfirmationKeyParams = {
  group: GroupHandle
  position: string
  commitDigest: string
}

export async function confirmationKey({
  group,
  position,
  commitDigest,
}: ConfirmationKeyParams): Promise<Uint8Array> {
  const fields = [group.groupID, position, commitDigest].map(frame)
  const context = new Uint8Array(fields.reduce((size, field) => size + field.length, 0))
  let offset = 0
  for (const field of fields) {
    context.set(field, offset)
    offset += field.length
  }
  return await group.exportSecret({ label: 'kumiai.rejoin-confirm', context, length: 32 })
}

export type ConfirmationTagParams = {
  key: Uint8Array
  requestID: string
}

export function confirmationTag({ key, requestID }: ConfirmationTagParams): string {
  return encodeMultibase(hmac(sha256, key, utf8.encode(requestID)))
}

function isRecoveryVerdict(value: unknown): value is RecoveryVerdict {
  if (value == null || typeof value !== 'object') return false
  const v = value as Record<string, unknown>
  if (
    ![v.groupID, v.requestID, v.position, v.commitDigest].every(
      (field) => typeof field === 'string' && field.length > 0,
    )
  )
    return false
  return (
    v.verdict === 'superseded' ||
    (v.verdict === 'confirmed' &&
      Number.isSafeInteger(v.epoch) &&
      (v.epoch as number) >= 0 &&
      typeof v.tag === 'string') ||
    (v.verdict === 'refused' && (v.reason === 'transition' || isCommitRejectionReason(v.reason)))
  )
}

export type SealRecoveryVerdictParams = {
  group: GroupHandle
  identity: SigningIdentity
  request: string
  verdict: RecoveryVerdict
}

export async function sealRecoveryVerdict(params: SealRecoveryVerdictParams): Promise<Uint8Array> {
  const { group, identity, request, verdict } = params
  const verified = await verifyRecoveryRequest({ token: request, crypto: group.crypto })
  if (
    normalizeDID(identity.id) !== normalizeDID(group.credential.id) ||
    !isRecoveryVerdict(verdict) ||
    verdict.groupID !== group.groupID ||
    verdict.groupID !== verified.groupID ||
    verdict.requestID !== verified.requestID
  )
    throw new Error('Recovery verdict does not bind the signed request')
  const token = await authorityIdentity(identity).signAuthorityToken({
    payload: { ...verdict, type: VERDICT_TYPE },
    embedLongForm: true,
  })
  return await sealToRequest({
    kind: VERDICT_REPLY,
    group,
    request,
    plaintext: utf8.encode(stringifyToken(token)),
    requireMember: false,
  })
}

export async function openRecoveryVerdict(
  params: OpenSealedGroupInfoParams,
): Promise<OpenedRecoveryVerdict> {
  const { group, sealed, requestID, ephemeralPrivateKey } = params
  const plaintext = await openSealedReply({
    kind: VERDICT_REPLY,
    group,
    sealed,
    requestID,
    ephemeralPrivateKey,
  })
  const token = await verifyToken({
    keyPurpose: 'authority',
    crypto: group.crypto,
    token: new TextDecoder().decode(plaintext),
  })
  if (
    !isVerifiedToken(token) ||
    token.payload.type !== VERDICT_TYPE ||
    !isRecoveryVerdict(token.payload) ||
    token.payload.groupID !== group.groupID ||
    token.payload.requestID !== requestID
  )
    throw new Error('Unauthenticated recovery verdict')
  const { groupID, position, commitDigest } = token.payload
  const binding = { groupID, requestID, position, commitDigest }
  const verdict: RecoveryVerdict =
    token.payload.verdict === 'confirmed'
      ? { ...binding, verdict: 'confirmed', epoch: token.payload.epoch, tag: token.payload.tag }
      : token.payload.verdict === 'refused'
        ? { ...binding, verdict: 'refused', reason: token.payload.reason }
        : { ...binding, verdict: 'superseded' }
  return { signer: normalizeDID(token.payload.iss), verdict }
}

export type RecoverySignerEligibleParams = {
  group: GroupHandle
  registry: DeviceRegistry
  signer: string
  now: Now
}

export async function recoverySignerEligible(
  params: RecoverySignerEligibleParams,
): Promise<boolean> {
  const { group, registry, signer } = params
  const nowSeconds = params.now() / 1000
  const controller = group.anchor.controller
  if (controller == null) return false
  const options = {
    resolveControllerChain: group.resolveControllerChain,
    crypto: group.crypto,
    controllerHeadCache: createControllerHeadCache(),
  }
  try {
    const binding = group.bindingOfDID(signer)
    if (binding?.controller !== controller || binding.head == null) return false
    const tokens = group.tokenLookup()
    if (bindingLimitsOf(group.anchor).directGrantsOnly) assertDirectGrant({ binding, tokens })
    const payload =
      binding.member != null || binding.capabilityDigest == null
        ? undefined
        : readCapability(resolveToken({ digest: binding.capabilityDigest, lookup: tokens })).payload
    if (
      registry.devices.get(normalizeDID(signer))?.status === 'revoked' ||
      (payload?.capDigest != null &&
        registry.devices.get(normalizeDID(payload.iss))?.status === 'revoked')
    )
      return false
    const folded = await foldChain({
      did: controller,
      chain: await resolveControllerHead({
        ...options,
        registry,
        controllerID: controller,
        head: binding.head,
      }),
      options,
    })
    const projection = registry.controllers.get(normalizeDID(controller))
    if (!folded.ok || (folded.states.at(-1)?.gen ?? 0) < (projection?.genFloor ?? 0)) return false
    const bound: ControllerBinding = { ...binding, id: controller, head: binding.head }
    const authority = await effectiveAuthorityOf({
      tokens,
      leaf: { did: signer, binding: bound, leafKey: binding.leafKey },
      registry,
      controller,
      ...options,
    })
    if ('status' in authority) return false
    if (binding.member != null && authority.slot === 'membership') {
      const status = await memberRootStatus({
        registry,
        controller,
        root: {
          kind: 'member',
          did: signer,
          add: binding.member.add,
          gen: binding.member.g,
        },
        ...options,
      })
      if (
        status.status !== 'effective' ||
        status.leafKey.length !== binding.leafKey.length ||
        status.leafKey.some((byte, index) => byte !== binding.leafKey[index])
      )
        return false
    }
    const expiry = await leafExpiry({
      tokens: group.tokenLookup(),
      binding: bound,
      registry,
      controller,
      ...options,
    })
    if (expiry == null) return false
    const time = await attestedTreeTime({
      tokens: group.tokenLookup(),
      tree: treeView(engineStateFor(group)),
      registry,
      controllerID: controller,
      ...options,
    })
    return expiry >= Math.max(time, nowSeconds - 300)
  } catch (error) {
    if (error instanceof ControllerHeadUnavailableError) throw error
    return false
  }
}
