import {
  audienceConfirmation,
  type CapabilityPayload,
  capabilityDigest,
  hasPermission,
} from '@kokuin/capability'
import { tryDecodeKey } from '@kokuin/controller'
import {
  isControllerDID,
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
import { isRecord } from './is-record.js'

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

export function isMemberClaim(value: unknown): value is { add: string; g: number } {
  if (!isRecord(value) || Object.keys(value).length !== 2) return false
  const { add, g } = value
  return (
    typeof add === 'string' &&
    add.length > 0 &&
    typeof g === 'number' &&
    Number.isSafeInteger(g) &&
    g >= 0
  )
}

function decodeCapabilityPart(encoded: string): unknown {
  try {
    return b64uToJSON<unknown>(encoded)
  } catch {
    // biome-ignore lint/style/useErrorCause: the parser's error quotes the input.
    throw new Error('Invalid capability encoding')
  }
}

export function readCapability(raw: string): SignedToken<LeafCapabilityPayload> {
  const parts = raw.split('.')
  const [header, payload, signature] = parts
  if (parts.length !== 3 || !header || !payload || !signature) {
    throw new Error('Invalid capability encoding')
  }
  const token = {
    header: decodeCapabilityPart(header),
    payload: decodeCapabilityPart(payload),
    signature,
    data: `${header}.${payload}`,
  }
  if (!isSignedToken(token)) throw new Error('Invalid signed capability')
  const claims: Record<string, unknown> = token.payload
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
  const { iat, exp, nbf, capDigest, mbr } = claims
  if (
    typeof iat !== 'number' ||
    typeof exp !== 'number' ||
    (nbf !== undefined && typeof nbf !== 'number') ||
    (capDigest !== undefined && typeof capDigest !== 'string') ||
    (capDigest === undefined && mbr !== undefined && !isMemberClaim(mbr))
  ) {
    throw new LeafBindingError('capability-invalid')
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
  if (member !== undefined && !isMemberClaim(member)) throw new LeafBindingError('issuer-mismatch')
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
  if (!isControllerDID(params.controllerID)) {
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

function capabilitySigner(signer: SigningIdentity) {
  return isControllerDID(signer.id)
    ? signer.signToken
    : authorityIdentity(signer).signAuthorityToken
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
      await capabilitySigner(params.signer)({
        embedLongForm: true,
        payload: { ...payload, capDigest: capabilityDigest(params.parent) },
      }),
    )
  }
  return stringifyToken(
    await capabilitySigner(params.signer)({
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
    await capabilitySigner(params.signer)({
      payload: payload,
      embedLongForm: true,
    }),
  )
}
