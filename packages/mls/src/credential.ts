import { CAPABILITY_DIGEST_PATTERN } from '@kokuin/capability'
import type { SignedEvent } from '@kokuin/controller'
import type { CryptoProvider as KokuinCryptoProvider } from '@kokuin/crypto'
import { isPeer4DID, normalizeDID } from '@kokuin/token'

import { tokenSetOf } from './capability-tokens.js'
import { createDIDAuthenticationService } from './engine/authentication.js'
import type { ControllerBeacon } from './registry.js'

export type MemberCredential = {
  id: string
  groupID: string
}

export type ControllerHeadRef = { sequence: number; digest: string }

export type ResolveControllerChain = (params: {
  controllerID: string
  head: ControllerHeadRef
}) => Promise<Array<SignedEvent> | null>

export type ControllerBinding = {
  id: string
  head: ControllerHeadRef
  capabilityDigest?: string
  holderGrantDigest?: string
  member?: { add: string; g: number }
  iat?: number
}

export type MLSCredentialIdentity = {
  v?: 1
  id: string
  longForm?: string
  controller?: ControllerBinding
}

export type GroupMember = {
  leafIndex: number
  id: string
  longForm: string
  controller?: string
  controllerBeacon?: ControllerBeacon
  admission?: string
}

export function parseMLSCredentialIdentity(identity: Uint8Array): MLSCredentialIdentity {
  const text = new TextDecoder().decode(identity)
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (cause) {
    throw new Error('Invalid MLS credential: identity bytes are not valid JSON', { cause })
  }
  if (parsed == null || typeof parsed !== 'object') {
    throw new Error('Invalid MLS credential: identity must be a JSON object')
  }
  const candidate = parsed as Record<string, unknown>
  if ('v' in candidate && candidate.v !== 1) {
    const version =
      candidate.v !== null && typeof candidate.v === 'object' ? 'object' : String(candidate.v)
    throw new Error(`Invalid MLS credential: unsupported identity version ${version}`)
  }
  if (typeof candidate.id !== 'string') {
    throw new Error('Invalid MLS credential: id must be a string')
  }
  if ('longForm' in candidate && typeof candidate.longForm !== 'string') {
    throw new Error('Invalid MLS credential: longForm must be a string when present')
  }
  const result: MLSCredentialIdentity = { id: candidate.id }
  if (typeof candidate.longForm === 'string') {
    if (
      !isPeer4DID(candidate.id) ||
      candidate.longForm === candidate.id ||
      normalizeDID(candidate.longForm) !== candidate.id
    ) {
      throw new Error('Invalid MLS credential: longForm must match the peer:4 id')
    }
    result.longForm = candidate.longForm
  }
  if ('controller' in candidate) {
    const c = candidate.controller
    if (c == null || typeof c !== 'object') {
      throw new Error('Invalid MLS credential: controller must be an object when present')
    }
    const cc = c as Record<string, unknown>
    if ('capability' in cc || 'holderGrant' in cc)
      throw new Error('Invalid MLS credential: legacy token fields')
    if (typeof cc.id !== 'string') {
      throw new Error('Invalid MLS credential: controller.id must be a string')
    }
    if ('capabilityDigest' in cc === 'member' in cc) {
      throw new Error('Invalid MLS credential: controller requires exactly one binding form')
    }
    if (
      'capabilityDigest' in cc &&
      (typeof cc.capabilityDigest !== 'string' ||
        !CAPABILITY_DIGEST_PATTERN.test(cc.capabilityDigest))
    ) {
      throw new Error('Invalid MLS credential: controller.capabilityDigest must be a string')
    }
    let member: ControllerBinding['member']
    if ('member' in cc) {
      const claim = cc.member as Record<string, unknown> | null
      if (
        claim == null ||
        typeof claim !== 'object' ||
        Array.isArray(claim) ||
        Object.keys(claim).length !== 2 ||
        typeof claim.add !== 'string' ||
        claim.add.length === 0 ||
        typeof claim.g !== 'number' ||
        !Number.isSafeInteger(claim.g) ||
        claim.g < 0
      ) {
        throw new Error('Invalid MLS credential: controller.member must be a member claim')
      }
      member = { add: claim.add, g: claim.g }
      if (!('iat' in cc) || 'holderGrantDigest' in cc) {
        throw new Error('Invalid MLS credential: membership requires iat and no holderGrantDigest')
      }
    }
    if ('iat' in cc && (typeof cc.iat !== 'number' || !Number.isFinite(cc.iat))) {
      throw new Error('Invalid MLS credential: controller.iat must be a finite number')
    }
    const head = cc.head as Record<string, unknown> | null
    if (
      'prefix' in cc ||
      head == null ||
      typeof head !== 'object' ||
      Array.isArray(head) ||
      Object.keys(head).length !== 2 ||
      typeof head.sequence !== 'number' ||
      !Number.isSafeInteger(head.sequence) ||
      head.sequence < 0 ||
      typeof head.digest !== 'string' ||
      !/^z[1-9A-HJ-NP-Za-km-z]+$/.test(head.digest)
    ) {
      throw new Error('Invalid MLS credential: controller.head must be a head reference')
    }
    if (
      'holderGrantDigest' in cc &&
      (typeof cc.holderGrantDigest !== 'string' ||
        !CAPABILITY_DIGEST_PATTERN.test(cc.holderGrantDigest))
    ) {
      throw new Error('Invalid MLS credential: controller.holderGrantDigest must be a string')
    }
    result.controller = {
      id: cc.id,
      head: { sequence: head.sequence, digest: head.digest },
      ...(typeof cc.capabilityDigest === 'string' ? { capabilityDigest: cc.capabilityDigest } : {}),
      ...(typeof cc.holderGrantDigest === 'string'
        ? { holderGrantDigest: cc.holderGrantDigest }
        : {}),
      ...(member == null ? {} : { member }),
      ...(typeof cc.iat === 'number' ? { iat: cc.iat } : {}),
    }
  }
  return result
}

export function didFromCredential(identity: Uint8Array): string {
  return normalizeDID(parseMLSCredentialIdentity(identity).id)
}

export type ValidateMemberCredentialParams = {
  resolveControllerChain?: ResolveControllerChain
  tokens: Array<string>
  identity: Uint8Array
  signaturePublicKey: Uint8Array
  crypto?: KokuinCryptoProvider
  yield?: boolean
  deviceDenySet?: () => ReadonlySet<string>
  leafLifetime?: () => number | undefined
  trustedGrantLifetime?: () => number | undefined
  directGrantsOnly: () => boolean
}

export function validateMemberCredential({
  identity,
  tokens,
  signaturePublicKey,
  ...deps
}: ValidateMemberCredentialParams): Promise<boolean> {
  return createDIDAuthenticationService({
    ...deps,
    tokens: () => ({ held: new Map(), carried: tokenSetOf(tokens) }),
  }).validateCredential({ credentialType: 1, identity }, signaturePublicKey)
}
