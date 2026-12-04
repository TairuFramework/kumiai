import type { SignedEvent } from '@kokuin/controller'
import type { CryptoProvider as KokuinCryptoProvider } from '@kokuin/crypto'
import { normalizeDID } from '@kokuin/token'

import { createDIDAuthenticationService } from './engine/authentication.js'
import type { ControllerBeacon } from './registry.js'

export type MemberCredential = {
  id: string
  groupID: string
}

export type ControllerBinding = {
  id: string
  prefix: Array<SignedEvent>
  capability?: string
  holderGrant?: string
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
    result.longForm = candidate.longForm
  }
  if ('controller' in candidate) {
    const c = candidate.controller
    if (c == null || typeof c !== 'object') {
      throw new Error('Invalid MLS credential: controller must be an object when present')
    }
    const cc = c as Record<string, unknown>
    if (typeof cc.id !== 'string') {
      throw new Error('Invalid MLS credential: controller.id must be a string')
    }
    if ('capability' in cc === 'member' in cc) {
      throw new Error('Invalid MLS credential: controller requires exactly one binding form')
    }
    if ('capability' in cc && typeof cc.capability !== 'string') {
      throw new Error('Invalid MLS credential: controller.capability must be a string')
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
      if (!('iat' in cc) || 'holderGrant' in cc) {
        throw new Error('Invalid MLS credential: membership requires iat and no holderGrant')
      }
    }
    if ('iat' in cc && (typeof cc.iat !== 'number' || !Number.isFinite(cc.iat))) {
      throw new Error('Invalid MLS credential: controller.iat must be a finite number')
    }
    if (!Array.isArray(cc.prefix)) {
      throw new Error('Invalid MLS credential: controller.prefix must be an array')
    }
    if ('holderGrant' in cc && typeof cc.holderGrant !== 'string') {
      throw new Error('Invalid MLS credential: controller.holderGrant must be a string')
    }
    result.controller = {
      id: cc.id,
      prefix: cc.prefix as Array<SignedEvent>,
      ...(typeof cc.capability === 'string' ? { capability: cc.capability } : {}),
      ...(typeof cc.holderGrant === 'string' ? { holderGrant: cc.holderGrant } : {}),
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
  identity: Uint8Array
  signaturePublicKey: Uint8Array
  crypto?: KokuinCryptoProvider
  yield?: boolean
  deviceDenySet?: () => ReadonlySet<string>
  leafLifetime?: () => number | undefined
  trustedGrantLifetime?: () => number | undefined
}

export function validateMemberCredential({
  identity,
  signaturePublicKey,
  ...deps
}: ValidateMemberCredentialParams): Promise<boolean> {
  return createDIDAuthenticationService(deps).validateCredential(
    { credentialType: 1, identity },
    signaturePublicKey,
  )
}
