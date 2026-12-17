import {
  audienceConfirmation,
  type CapabilityPayload,
  capabilityDigest,
  hasPermission,
} from '@kokuin/capability'
import { tryDecodeKey } from '@kokuin/controller'
import {
  isSignedToken,
  normalizeDID,
  type SignedToken,
  type SigningIdentity,
  signingKeysOf,
  stringifyToken,
} from '@kokuin/token'
import { equalBytes } from '@sozai/bytes'
import { b64uToJSON } from '@sozai/json'
import type { Now } from '@sozai/runtime'

import { MLS_LEAF_KEY_ALGORITHM } from './engine/suites.js'
import { LeafBindingError } from './errors.js'
import { authorityIdentity } from './identity.js'

export const MLS_LEAF_ACT = 'authenticate'
export const MLS_LEAF_RES = 'kumiai/mls-leaf'

export const MAX_LEAF_LIFETIME = 604800
export const MAX_TRUSTED_GRANT_LIFETIME = 31536000

type LeafCapabilityPayload = CapabilityPayload & {
  iat: number
  exp: number
  nbf?: number
  capDigest?: string
}

export function readCapability(raw: string): SignedToken<LeafCapabilityPayload> {
  const parts = raw.split('.')
  const [header, payload, signature] = parts
  if (parts.length !== 3 || !header || !payload || !signature) {
    throw new Error('Invalid capability encoding')
  }
  const token = {
    header: b64uToJSON(header),
    payload: b64uToJSON(payload),
    signature,
    data: `${header}.${payload}`,
  }
  if (!isSignedToken(token)) throw new Error('Invalid signed capability')
  const claims = token.payload
  if (typeof claims.sub !== 'string' || typeof claims.aud !== 'string') {
    throw new Error('Invalid capability subject or audience')
  }
  for (const part of [claims.act, claims.res]) {
    if (
      typeof part !== 'string' &&
      !(Array.isArray(part) && part.every((value) => typeof value === 'string'))
    ) {
      throw new Error('Invalid capability permission')
    }
  }
  return token as SignedToken<LeafCapabilityPayload>
}

export type CapabilityTimeClaims = { iat?: unknown; exp?: unknown; nbf?: unknown }

export function assertCapabilityLifetime(payload: CapabilityTimeClaims, maximum: number): void {
  const { iat, exp, nbf } = payload
  if (
    typeof iat !== 'number' ||
    !Number.isFinite(iat) ||
    typeof exp !== 'number' ||
    !Number.isFinite(exp) ||
    exp <= iat ||
    exp - iat > maximum ||
    !Number.isFinite(maximum) ||
    maximum <= 0
  ) {
    throw new LeafBindingError('lifetime-cap')
  }
  if (nbf !== undefined && (typeof nbf !== 'number' || !Number.isFinite(nbf))) {
    throw new Error('Invalid capability not-before claim')
  }
}

export function capabilityKey(payload: CapabilityPayload) {
  const cnf = payload.cnf
  if (
    cnf == null ||
    typeof cnf !== 'object' ||
    Object.keys(cnf).length !== 1 ||
    typeof cnf.kid !== 'string'
  ) {
    throw new LeafBindingError('confirmation-invalid')
  }
  const key = tryDecodeKey(cnf.kid)
  if (key == null || key.alg !== MLS_LEAF_KEY_ALGORITHM)
    throw new Error('Invalid capability confirmation key')
  return key
}

export function assertControllerGrant(payload: CapabilityPayload, controllerID: string): void {
  const member = payload.mbr
  if (
    member !== undefined &&
    (member == null ||
      typeof member !== 'object' ||
      Array.isArray(member) ||
      Object.keys(member).length !== 2 ||
      typeof member.add !== 'string' ||
      member.add.length === 0 ||
      !Number.isSafeInteger(member.g) ||
      member.g < 0)
  )
    throw new LeafBindingError('issuer-mismatch')
  if (member === undefined && normalizeDID(payload.iss) !== normalizeDID(controllerID)) {
    throw new LeafBindingError('issuer-mismatch')
  }
  if (normalizeDID(payload.sub) !== normalizeDID(controllerID)) {
    throw new LeafBindingError('subject-mismatch')
  }
}

export type MintLeafCapabilityParams = {
  now: Now
  signer: SigningIdentity
  controllerID: string
  audience: string
  leafKey: Uint8Array
  exp: number
  parent?: string
  member?: { add: string; g: number }
}

export type MintTrustedGrantParams = Omit<MintLeafCapabilityParams, 'parent'>

function issuingPayload(params: MintTrustedGrantParams, maximum: number) {
  if (!params.controllerID.startsWith('did:kokuin:')) {
    throw new LeafBindingError('controller-mismatch')
  }
  const iat = Math.floor(params.now() / 1000)
  assertCapabilityLifetime({ iat, exp: params.exp }, maximum)
  const cnf = audienceConfirmation({ alg: MLS_LEAF_KEY_ALGORITHM, publicKey: params.leafKey })
  capabilityKey({
    iss: params.signer.id,
    sub: params.controllerID,
    aud: params.audience,
    act: MLS_LEAF_ACT,
    res: MLS_LEAF_RES,
    cnf,
  })
  return {
    sub: params.controllerID,
    aud: params.audience,
    act: MLS_LEAF_ACT,
    res: MLS_LEAF_RES,
    cnf,
    iat,
    exp: params.exp,
    ...(params.member == null ? {} : { mbr: params.member }),
  }
}

export async function mintLeafCapability(params: MintLeafCapabilityParams): Promise<string> {
  const payload = issuingPayload(params, MAX_LEAF_LIFETIME)
  if (normalizeDID(params.audience) === normalizeDID(params.signer.id)) {
    throw new LeafBindingError('self-issued')
  }
  if (params.parent == null) {
    if (params.member == null) {
      assertControllerGrant({ ...payload, iss: params.signer.id }, params.controllerID)
    }
  } else {
    const parent = readCapability(params.parent)
    if (parent.payload.capDigest !== undefined || parent.payload.cap !== undefined)
      throw new LeafBindingError('chain-depth')
    assertControllerGrant(parent.payload, params.controllerID)
    if (
      !hasPermission({
        expected: { act: MLS_LEAF_ACT, res: MLS_LEAF_RES },
        granted: parent.payload,
      })
    ) {
      throw new Error('Parent does not grant leaf authentication')
    }
    assertCapabilityLifetime(parent.payload, MAX_TRUSTED_GRANT_LIFETIME)
    if (normalizeDID(parent.payload.aud) !== normalizeDID(params.signer.id)) {
      throw new LeafBindingError('issuer-mismatch')
    }
    const key = capabilityKey(parent.payload)
    const [write] =
      signingKeysOf({
        did:
          'longForm' in params.signer && typeof params.signer.longForm === 'string'
            ? params.signer.longForm
            : params.signer.id,
        relationship: 'authentication',
      }) ?? []
    if (write == null || !equalBytes(key.publicKey, write.publicKey)) {
      throw new LeafBindingError('issuer-mismatch')
    }
    if (payload.exp > parent.payload.exp) throw new LeafBindingError('child-outlives-parent')
    if (
      parent.payload.iat > payload.iat ||
      parent.payload.exp < payload.iat ||
      (parent.payload.nbf != null && parent.payload.nbf > payload.iat)
    ) {
      throw new Error('Parent capability is not valid at issuance')
    }
    return stringifyToken(
      await (params.signer.id.startsWith('did:kokuin:')
        ? params.signer.signToken
        : authorityIdentity(params.signer).signAuthorityToken)({
        embedLongForm: true,
        payload: { ...payload, capDigest: capabilityDigest(params.parent) },
      }),
    )
  }
  return stringifyToken(
    await (params.signer.id.startsWith('did:kokuin:')
      ? params.signer.signToken
      : authorityIdentity(params.signer).signAuthorityToken)({
      payload: payload,
      embedLongForm: true,
    }),
  )
}

export async function mintTrustedGrant(params: MintTrustedGrantParams): Promise<string> {
  const payload = issuingPayload(params, MAX_TRUSTED_GRANT_LIFETIME)
  if (normalizeDID(params.audience) === normalizeDID(params.signer.id)) {
    throw new LeafBindingError('self-issued')
  }
  if (params.member == null) {
    assertControllerGrant({ ...payload, iss: params.signer.id }, params.controllerID)
  }
  return stringifyToken(
    await (params.signer.id.startsWith('did:kokuin:')
      ? params.signer.signToken
      : authorityIdentity(params.signer).signAuthorityToken)({
      payload: payload,
      embedLongForm: true,
    }),
  )
}
