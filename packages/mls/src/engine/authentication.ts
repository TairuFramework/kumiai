import {
  assertCapabilityToken,
  assertNonExpired,
  assertValidDelegation,
  assertValidIssuedAt,
  assertValidNotBefore,
  checkCapability,
  hasPermission,
  type Permission,
} from '@kokuin/capability'
import type { SignedEvent } from '@kokuin/controller'
import {
  type CryptoOptions,
  type DIDMethodResolver,
  documentDenied,
  getSignatureInfo,
  isControllerDID,
  isPeer4DID,
  normalizeDID,
  type ResolvedMember,
  signingKeysOf,
  validatePeer4LongForm,
  verifyToken,
} from '@kokuin/token'
import { constantTimeEqual } from '@sozai/bytes'
import {
  type AuthenticationService,
  type Credential,
  type CredentialBatchItem,
  defaultCredentialTypes,
} from 'ts-mls'

import {
  assertCapabilityLifetime,
  assertControllerGrant,
  capabilityKey,
  MAX_LEAF_LIFETIME,
  MAX_TRUSTED_GRANT_LIFETIME,
  MLS_LEAF_ACT,
  MLS_LEAF_RES,
  readCapability,
} from '../capability.js'
import { resolveToken, type TokenLookup } from '../capability-tokens.js'
import { foldChain } from '../controller-log.js'
import type { ControllerHeadRef } from '../credential.js'
import {
  type ControllerBinding,
  type MLSCredentialIdentity,
  parseMLSCredentialIdentity,
} from '../credential.js'
import {
  type ControllerHeadResolutionOptions,
  ControllerHeadUnavailableError,
  createControllerHeadCache,
  createRegistryControllerResolver,
  prefixRelation,
  resolveControllerHead,
} from '../embedded-resolver.js'
import { LeafBindingError } from '../errors.js'
import { epochEventCount, MAX_EPOCH_EVENTS_FOR_LEAVES } from '../history.js'
import {
  effectiveAuthorityOf,
  isUnrecordedMember,
  memberRootStatus,
  memberRootsOf,
} from '../member-root.js'
import {
  type DeviceRegistry,
  denySetOf,
  mayReadmitResetDevice,
  recordedKeyDenials,
  recordedLogOf,
} from '../registry.js'
import { isRemovedManager } from '../removed-manager.js'
import type { YieldOptions } from '../types.js'
import type { LeafCredentialFacts } from './incoming.js'
import { basicCredentialIdentity } from './lifecycle.js'
import { nativeContext } from './native-state.js'
import type { EngineContext } from './state.js'

export { MLS_LEAF_ACT, MLS_LEAF_RES } from '../capability.js'

export const MLS_DEVICES_ACT = 'manage'

export const MLS_DEVICES_RES = 'kumiai/devices'

const EMPTY_DENY: ReadonlySet<string> = new Set()

function matchesLeafKey(parsed: MLSCredentialIdentity, signaturePublicKey: Uint8Array): boolean {
  if (isPeer4DID(parsed.id)) {
    if (parsed.longForm == null) return false
    try {
      const [key] = signingKeysOf({ did: parsed.longForm, relationship: 'authentication' }) ?? []
      return key != null && constantTimeEqual(key.publicKey, signaturePublicKey)
    } catch {
      return false
    }
  }

  try {
    const [, publicKeyFromDID] = getSignatureInfo(parsed.id)
    return constantTimeEqual(publicKeyFromDID, signaturePublicKey)
  } catch {
    return false
  }
}

export type DeferredMember = 'primary' | 'holder'

export type JudgingContext = ControllerHeadResolutionOptions &
  YieldOptions & {
    tokens?: TokenLookup
    registry?: DeviceRegistry
    stage: 'structural' | 'full'
    mode: 'admit' | 'retain' | 'rejudge'
    deferredMembers?: Set<DeferredMember>
  }

export type DIDAuthenticationDependenciesMayKeepDeniedIssuerParams = {
  credential: Credential
  signaturePublicKey: Uint8Array
}

export type DIDAuthenticationDependencies = ControllerHeadResolutionOptions &
  CryptoOptions &
  YieldOptions & {
    tokens: () => TokenLookup
    deviceDenySet?: () => ReadonlySet<string>
    judging?: () => JudgingContext
    leafLifetime?: () => number | undefined
    trustedGrantLifetime?: () => number | undefined
    directGrantsOnly: () => boolean
    mayKeepDeniedIssuer?: (
      params: DIDAuthenticationDependenciesMayKeepDeniedIssuerParams,
    ) => boolean
  }

function isDenied(denied: ReadonlySet<string>, did: string): boolean {
  return documentDenied({ deny: denied, did })
}

type VerifyPinnedCapabilityParams = ControllerHeadResolutionOptions &
  CryptoOptions &
  YieldOptions & {
    tokens?: TokenLookup
    capability: string
    resolver?: DIDMethodResolver
    stage?: JudgingContext['stage']
    prefix: Array<SignedEvent>
    controllerID: string
    audience: string
    permission: Permission
    leafKey: Uint8Array
    keyDenials?: ReadonlySet<string>
    denySet?: ReadonlySet<string>
    leafLifetime?: number
    trustedGrantLifetime?: number
    directOnly?: boolean
    trustedGrant?: boolean
  }

async function verifyPinnedCapability(params: VerifyPinnedCapabilityParams): Promise<void> {
  if (
    !isControllerDID(params.controllerID) ||
    !(
      await foldChain({
        did: params.controllerID,
        chain: params.prefix,
        options: {
          yield: params.yield,
          controllerHeadCache: params.controllerHeadCache,
          crypto: params.crypto,
        },
      })
    ).ok
  ) {
    throw new LeafBindingError('controller-mismatch')
  }
  const token = readCapability(params.capability)
  const payload = token.payload
  if (payload.cap !== undefined) throw new LeafBindingError('capability-invalid')
  const ceiling = params.trustedGrant ? MAX_TRUSTED_GRANT_LIFETIME : MAX_LEAF_LIFETIME
  const lifetime = params.trustedGrant ? params.trustedGrantLifetime : params.leafLifetime
  assertCapabilityLifetime(payload, Math.min(lifetime ?? ceiling, ceiling))
  if (normalizeDID(payload.sub) !== normalizeDID(params.controllerID)) {
    throw new LeafBindingError('subject-mismatch')
  }
  if (normalizeDID(payload.aud) !== normalizeDID(params.audience)) {
    throw new LeafBindingError('audience-mismatch')
  }
  if (!hasPermission({ expected: params.permission, granted: payload }))
    throw new LeafBindingError('permission-denied')
  const leafKey = capabilityKey(payload)
  if (!constantTimeEqual(leafKey.publicKey, params.leafKey)) {
    throw new LeafBindingError('confirmation-invalid')
  }
  const denySet = params.denySet ?? EMPTY_DENY
  const base =
    params.resolver ??
    createRegistryControllerResolver({
      controllerHeadCache: params.controllerHeadCache,
      controllerID: params.controllerID,
      prefix: params.prefix,
      yield: params.yield,
      crypto: params.crypto,
    }).frozen()
  const resolver = {
    ...base,
    async resolveDenySet(did: string): Promise<ReadonlySet<string>> {
      await base.resolveDenySet?.(did)
      return denySet
    },
  }
  const check = async (claims: typeof payload) => {
    if (params.stage === 'structural') return
    await checkCapability({
      yield: params.yield,
      crypto: params.crypto,
      permission: params.permission,
      payload: claims,
      atTime: payload.iat,
      methods: [resolver],
      resolver: (did) => {
        const document = [params.audience, payload.iss].find(
          (candidate) =>
            isPeer4DID(candidate) && normalizeDID(candidate) === did && candidate !== did,
        )
        return document == null ? undefined : validatePeer4LongForm(document).doc
      },
      maxDepth: 1,
      maxMemberGrantLifetime: MAX_TRUSTED_GRANT_LIFETIME,
    })
  }
  if (payload.capDigest === undefined) {
    assertControllerGrant(payload, params.controllerID)
    const verified = await verifyToken({
      keyPurpose: 'authority',
      yield: params.yield,
      crypto: params.crypto,
      token: params.capability,
      methods: [resolver],
      historic: true,
      atTime: payload.iat,
      allowUnsigned: false,
    })
    assertCapabilityToken(verified)
    if (
      params.stage !== 'structural' &&
      normalizeDID(verified.payload.iss) === normalizeDID(params.controllerID) &&
      params.keyDenials?.has(verified.header.kid ?? '')
    )
      throw new LeafBindingError('denied-issuer')
    await check(payload)
    return
  }
  if (params.directOnly) throw new LeafBindingError('chain-depth')
  if (params.tokens == null) throw new LeafBindingError('capability-missing')
  const parentRaw = resolveToken({ digest: payload.capDigest, lookup: params.tokens })
  const parent = readCapability(parentRaw)
  if (parent.payload.capDigest !== undefined || parent.payload.cap !== undefined)
    throw new LeafBindingError('chain-depth')
  assertControllerGrant(parent.payload, params.controllerID)
  assertCapabilityLifetime(
    parent.payload,
    Math.min(params.trustedGrantLifetime ?? MAX_TRUSTED_GRANT_LIFETIME, MAX_TRUSTED_GRANT_LIFETIME),
  )
  capabilityKey(parent.payload)
  if (normalizeDID(payload.iss) !== normalizeDID(parent.payload.aud)) {
    throw new LeafBindingError('issuer-mismatch')
  }
  if (normalizeDID(payload.aud) === normalizeDID(payload.iss)) {
    throw new LeafBindingError('self-issued')
  }
  if (payload.exp > parent.payload.exp) throw new LeafBindingError('child-outlives-parent')
  if (params.stage !== 'structural' && isDenied(denySet, payload.iss))
    throw new LeafBindingError('denied-issuer')
  const child = await verifyToken({
    keyPurpose: 'authority',
    token: params.capability,
    crypto: params.crypto,
    yield: params.yield,
    methods: [resolver],
    historic: true,
    atTime: payload.iat,
    allowUnsigned: false,
  })
  const [issuerKey] =
    signingKeysOf({ did: child.payload.iss, relationship: 'assertionMethod' }) ?? []
  if (issuerKey == null) throw new LeafBindingError('signature-invalid')
  assertNonExpired({ payload: payload, atTime: payload.iat })
  assertValidIssuedAt({ payload: payload, atTime: payload.iat })
  assertValidNotBefore({ payload: payload, atTime: payload.iat })
  const verifiedParent = await verifyToken({
    keyPurpose: 'authority',
    yield: params.yield,
    crypto: params.crypto,
    token: parentRaw,
    atTime: payload.iat,
    methods: [resolver],
    historic: true,
    allowUnsigned: false,
  })
  assertCapabilityToken(verifiedParent)
  if (
    params.stage !== 'structural' &&
    normalizeDID(verifiedParent.payload.iss) === normalizeDID(params.controllerID) &&
    params.keyDenials?.has(verifiedParent.header.kid ?? '')
  )
    throw new LeafBindingError('denied-issuer')
  assertValidDelegation({ from: verifiedParent.payload, to: payload, atTime: payload.iat })

  if (normalizeDID(payload.iss) === normalizeDID(payload.sub)) await check(parent.payload)
  await check({ ...payload, cap: parentRaw })
}

function withoutIssuer(denied: ReadonlySet<string>, capability: string): ReadonlySet<string> {
  const issuer = normalizeDID(readCapability(capability).payload.iss)
  return new Set([...denied].filter((did) => normalizeDID(did) !== issuer))
}

export type AssertDirectGrantParams = {
  binding: Pick<ControllerBinding, 'member' | 'capabilityDigest'>
  tokens: TokenLookup
}

export function assertDirectGrant({ binding, tokens }: AssertDirectGrantParams): void {
  if (binding.member != null) return
  if (binding.capabilityDigest == null) throw new LeafBindingError('controller-mismatch')
  const capability = resolveToken({ digest: binding.capabilityDigest, lookup: tokens })
  if (readCapability(capability).payload.capDigest !== undefined)
    throw new LeafBindingError('chain-depth')
}

export type CheckHolderEvidenceParams = {
  tokens: TokenLookup
  parsed: MLSCredentialIdentity
  signaturePublicKey: Uint8Array
  trustedGrantLifetime?: number
}

export function checkHolderEvidence({
  tokens,
  parsed,
  signaturePublicKey,
  trustedGrantLifetime = MAX_TRUSTED_GRANT_LIFETIME,
}: CheckHolderEvidenceParams): string | undefined {
  const binding = parsed.controller
  if (binding == null) return
  if (binding.member != null) return
  if (binding.capabilityDigest == null) throw new LeafBindingError('controller-mismatch')
  const leafPayload = readCapability(
    resolveToken({ digest: binding.capabilityDigest, lookup: tokens }),
  ).payload
  if (leafPayload.capDigest === undefined) {
    if (binding.holderGrantDigest != null) throw new LeafBindingError('holder-evidence-mismatch')
    return
  }
  if (binding.holderGrantDigest == null) throw new LeafBindingError('missing-holder-evidence')
  try {
    const grant = readCapability(
      resolveToken({ digest: binding.holderGrantDigest, lookup: tokens }),
    ).payload
    assertControllerGrant(grant, binding.id)
    assertCapabilityLifetime(grant, Math.min(trustedGrantLifetime, MAX_TRUSTED_GRANT_LIFETIME))
    if (
      grant.capDigest !== undefined ||
      grant.iat > leafPayload.iat ||
      grant.exp <= leafPayload.iat ||
      (grant.nbf != null && grant.nbf > leafPayload.iat) ||
      normalizeDID(grant.aud) !== normalizeDID(parsed.id) ||
      !constantTimeEqual(capabilityKey(grant).publicKey, signaturePublicKey) ||
      !hasPermission({ expected: { act: MLS_LEAF_ACT, res: MLS_LEAF_RES }, granted: grant })
    )
      throw new LeafBindingError('holder-evidence-mismatch')
  } catch (cause) {
    if (
      cause instanceof LeafBindingError &&
      cause.detail === 'lifetime-cap' &&
      readCapability(resolveToken({ digest: binding.holderGrantDigest, lookup: tokens })).payload
        .mbr != null
    )
      throw cause
    const error = new LeafBindingError('holder-evidence-mismatch')
    error.cause = cause
    throw error
  }
  return resolveToken({ digest: binding.holderGrantDigest, lookup: tokens })
}

export type HasHolderEvidenceParams = {
  tokens: TokenLookup
  parsed: MLSCredentialIdentity
  signaturePublicKey: Uint8Array
  denied: ReadonlySet<string>
  trustedGrantLifetime?: number
}

export function hasHolderEvidence({
  tokens,
  parsed,
  signaturePublicKey,
  denied,
  trustedGrantLifetime,
}: HasHolderEvidenceParams): boolean {
  const binding = parsed.controller
  if (binding == null || binding.member != null || isDenied(denied, parsed.longForm ?? parsed.id))
    return false
  if (binding.capabilityDigest == null) throw new LeafBindingError('controller-mismatch')
  try {
    if (
      readCapability(resolveToken({ digest: binding.capabilityDigest, lookup: tokens })).payload
        .capDigest === undefined
    )
      return false
    return checkHolderEvidence({ tokens, parsed, signaturePublicKey, trustedGrantLifetime }) != null
  } catch {
    return false
  }
}

export type VerifyLeafCredentialParams = {
  credential: Credential
  signaturePublicKey: Uint8Array
  deps: DIDAuthenticationDependencies
}

export async function verifyLeafCredential({
  credential,
  signaturePublicKey,
  deps,
}: VerifyLeafCredentialParams): Promise<void> {
  if (credential.credentialType !== defaultCredentialTypes.basic) {
    throw new Error('Unsupported MLS credential type')
  }
  const parsed = parseMLSCredentialIdentity((credential as { identity: Uint8Array }).identity)
  if (!matchesLeafKey(parsed, signaturePublicKey)) throw new LeafBindingError('identity-change')
  const judging: JudgingContext = deps.judging?.() ?? { stage: 'full', mode: 'admit' }
  const registry = judging.registry
  const structural = judging.stage === 'structural'
  const tokens = deps.tokens()
  const options = {
    yield: deps.yield,
    crypto: deps.crypto,
    tokens,
    resolveControllerChain: deps.resolveControllerChain,
    controllerHeadCache:
      deps.controllerHeadCache ?? judging.controllerHeadCache ?? createControllerHeadCache(),
  }
  const denied = structural
    ? EMPTY_DENY
    : (deps.deviceDenySet?.() ?? (registry == null ? EMPTY_DENY : denySetOf(registry)))
  if (
    isDenied(denied, parsed.longForm ?? parsed.id) &&
    (registry == null || !(await mayReadmitResetDevice({ registry, parsed, options })))
  )
    throw new LeafBindingError('denied-id')

  const denySet = isDenied(denied, parsed.longForm ?? parsed.id)
    ? new Set([...denied].filter((did) => normalizeDID(did) !== normalizeDID(parsed.id)))
    : denied
  const binding = parsed.controller
  if (binding == null) return
  if (
    !structural &&
    registry != null &&
    (await isRemovedManager({ registry, controller: binding.id, did: parsed.id, ...options }))
  )
    throw new LeafBindingError('member-removed')
  if (deps.directGrantsOnly()) assertDirectGrant({ binding, tokens })
  const prefix = await resolveControllerHead({
    ...options,
    controllerID: binding.id,
    head: binding.head,
    registry,
  })
  if (!structural && registry != null) {
    const folded = await foldChain({ did: binding.id, chain: prefix, options })
    if (!folded.ok) throw new LeafBindingError('controller-mismatch')
    if (
      (folded.states.at(-1)?.gen ?? 0) <
      (registry.controllers.get(normalizeDID(binding.id))?.genFloor ?? 0)
    )
      throw new LeafBindingError('generation-floor')
  }
  try {
    const keyDenials =
      !structural &&
      registry != null &&
      deps.mayKeepDeniedIssuer?.({ credential, signaturePublicKey }) !== true
        ? await recordedKeyDenials({ registry, controllerID: binding.id, ...options })
        : EMPTY_DENY
    if (
      keyDenials.size > 0 &&
      documentDenied({ deny: keyDenials, did: parsed.longForm ?? parsed.id })
    )
      throw new LeafBindingError('denied-id')
    const roots = memberRootsOf({ tokens, binding, leafDID: parsed.id })
    const primary = roots[0]
    const checkEpochCap = async () => {
      if (judging.mode !== 'admit' || primary?.root.kind !== 'member' || registry == null) return
      const log = recordedLogOf({ registry, controller: binding.id })
      if (log != null && (await epochEventCount({ log, ...options })) > MAX_EPOCH_EVENTS_FOR_LEAVES)
        throw new LeafBindingError('epoch-cap')
    }
    if (!structural && registry == null && roots.some(({ root }) => root.kind === 'member'))
      throw new LeafBindingError('controller-mismatch')
    const missing = new Set<DeferredMember>()
    if (
      !structural &&
      registry != null &&
      judging.mode === 'admit' &&
      judging.deferredMembers != null
    ) {
      for (const { slot, root } of roots) {
        if (
          await isUnrecordedMember({ registry, controller: binding.id, root, prefix, ...options })
        )
          missing.add(slot === 'holder' ? 'holder' : 'primary')
      }
    }
    const recordDeferred = () => {
      for (const slot of missing) judging.deferredMembers?.add(slot)
    }
    const frozen = createRegistryControllerResolver({
      controllerHeadCache: options.controllerHeadCache,
      controllerID: binding.id,
      prefix,
      registry: structural ? undefined : registry,
      yield: deps.yield,
      crypto: deps.crypto,
    }).frozen()
    if (binding.member != null) {
      if (
        !isControllerDID(binding.id) ||
        !(await foldChain({ did: binding.id, chain: prefix, options })).ok
      )
        throw new LeafBindingError('controller-mismatch')
      if (structural) return
      if (registry == null) throw new LeafBindingError('controller-mismatch')
      const root = primary?.root
      if (root == null) throw new LeafBindingError('member-unavailable')
      if (missing.has('primary')) {
        await checkEpochCap()
        recordDeferred()
        return
      }
      const status = await memberRootStatus({ registry, controller: binding.id, root, ...options })
      if (status.status === 'removed') {
        if (judging.mode === 'admit') throw new LeafBindingError('member-removed')
        const authority = await effectiveAuthorityOf({
          leaf: { did: parsed.id, binding, leafKey: signaturePublicKey },
          registry,
          controller: binding.id,
          ...options,
        })
        if (!('root' in authority)) throw new LeafBindingError('member-removed')
        const substitute =
          authority.slot === 'holder'
            ? binding.holderGrantDigest == null
              ? undefined
              : resolveToken({ digest: binding.holderGrantDigest, lookup: tokens })
            : registry.controllers
                .get(normalizeDID(binding.id))
                ?.survivorGrants.get(normalizeDID(parsed.id))
        if (substitute == null) throw new LeafBindingError('member-removed')
        await verifyPinnedCapability({
          controllerHeadCache: options.controllerHeadCache,
          yield: deps.yield,
          crypto: deps.crypto,
          capability: substitute,
          keyDenials,
          resolver: frozen,
          prefix,
          controllerID: binding.id,
          audience: parsed.longForm ?? parsed.id,
          permission: { act: MLS_LEAF_ACT, res: MLS_LEAF_RES },
          leafKey: signaturePublicKey,
          denySet,
          directOnly: true,
          trustedGrant: true,
          trustedGrantLifetime: deps.trustedGrantLifetime?.(),
        })
        return
      }
      const unavailable = () => {
        if (judging.mode !== 'retain') throw new LeafBindingError('member-unavailable')
      }
      const projection = registry.controllers.get(normalizeDID(binding.id))
      if (
        status.status !== 'effective' ||
        prefixRelation({ recorded: projection?.recordedLog, prefix }) !== 'contained'
      ) {
        unavailable()
        return
      }
      let member: ResolvedMember | undefined
      try {
        member = await frozen.resolveMember?.({
          subject: binding.id,
          member: { did: parsed.id, add: binding.member.add, gen: binding.member.g },
        })
      } catch {
        unavailable()
        return
      }
      if (member == null) {
        unavailable()
        return
      }
      if (!constantTimeEqual(member.leafKey.publicKey, signaturePublicKey))
        throw new LeafBindingError('confirmation-invalid')
      await checkEpochCap()
      return
    }
    if (binding.capabilityDigest == null) throw new LeafBindingError('controller-mismatch')
    const common = {
      controllerHeadCache: options.controllerHeadCache,
      keyDenials,
      tokens,
      yield: deps.yield,
      crypto: deps.crypto,
      prefix,
      controllerID: binding.id,
      audience: parsed.longForm ?? parsed.id,
      permission: { act: MLS_LEAF_ACT, res: MLS_LEAF_RES },
      leafKey: signaturePublicKey,
      resolver: frozen,
      leafLifetime: deps.leafLifetime?.(),
      trustedGrantLifetime: deps.trustedGrantLifetime?.(),
    }
    const verifyHolder = async (capability: string, stage: JudgingContext['stage']) => {
      try {
        await verifyPinnedCapability({
          ...common,
          capability,
          stage,
          denySet,
          directOnly: true,
          trustedGrant: true,
        })
      } catch (cause) {
        if (
          cause instanceof LeafBindingError &&
          (cause.detail === 'lifetime-cap' || cause.detail === 'denied-issuer')
        )
          throw cause
        const error = new LeafBindingError('holder-evidence-mismatch')
        error.cause = cause
        throw error
      }
    }

    await verifyPinnedCapability({
      ...common,
      capability: resolveToken({ digest: binding.capabilityDigest, lookup: tokens }),
      stage: 'structural',
    })
    const holderGrant = checkHolderEvidence({
      tokens,
      parsed,
      signaturePublicKey,
      trustedGrantLifetime: common.trustedGrantLifetime,
    })
    if (holderGrant != null) await verifyHolder(holderGrant, 'structural')
    if (structural) return
    await checkEpochCap()
    if (missing.size > 0) {
      const capability = resolveToken({ digest: binding.capabilityDigest, lookup: tokens })
      const { capDigest } = readCapability(capability).payload
      const evidence = [
        capability,
        ...(capDigest == null ? [] : [resolveToken({ digest: capDigest, lookup: tokens })]),
        ...(holderGrant == null ? [] : [holderGrant]),
      ]
      if (evidence.some((token) => isDenied(denySet, readCapability(token).payload.iss)))
        throw new LeafBindingError('denied-issuer')
    }

    if (primary?.root.kind === 'member' && !missing.has('primary')) {
      const status =
        registry == null
          ? { status: 'unavailable' as const }
          : await memberRootStatus({
              registry,
              controller: binding.id,
              root: primary.root,
              ...options,
            })
      if (judging.mode === 'admit') {
        if (status.status === 'removed') throw new LeafBindingError('member-removed')
        if (status.status === 'unavailable') throw new LeafBindingError('member-unavailable')
      }
      const projection = registry?.controllers.get(normalizeDID(binding.id))
      const unavailable =
        status.status === 'unavailable' ||
        (status.status !== 'removed' &&
          prefixRelation({ recorded: projection?.recordedLog, prefix }) !== 'contained')
      if (unavailable) {
        if (judging.mode === 'retain') return
        throw new LeafBindingError('member-unavailable')
      }
      if (registry == null) throw new LeafBindingError('member-unavailable')
      const authority = await effectiveAuthorityOf({
        leaf: {
          did: parsed.id,
          binding: missing.has('holder') ? { ...binding, holderGrantDigest: undefined } : binding,
          leafKey: signaturePublicKey,
        },
        registry,
        controller: binding.id,
        ...options,
      })
      if ('status' in authority) {
        if (authority.status === 'unavailable' && judging.mode === 'retain') return
        throw new LeafBindingError(
          authority.status === 'removed' ? 'member-removed' : 'member-unavailable',
        )
      }
      if (authority.slot === 'holder' || authority.slot === 'survivor') {
        const substitute =
          authority.slot === 'holder'
            ? holderGrant
            : projection?.survivorGrants.get(normalizeDID(parsed.id))
        if (substitute == null) throw new LeafBindingError('member-removed')
        await verifyHolder(substitute, 'full')
        return
      }
    }

    const leafDenySet =
      deps.mayKeepDeniedIssuer?.({ credential, signaturePublicKey }) &&
      hasHolderEvidence({
        tokens,
        parsed,
        signaturePublicKey,
        denied: denySet,
        trustedGrantLifetime: common.trustedGrantLifetime,
      })
        ? withoutIssuer(denySet, resolveToken({ digest: binding.capabilityDigest, lookup: tokens }))
        : denySet
    if (!missing.has('primary'))
      await verifyPinnedCapability({
        ...common,
        capability: resolveToken({ digest: binding.capabilityDigest, lookup: tokens }),
        denySet: leafDenySet,
      })
    if (holderGrant != null && !missing.has('holder')) {
      const holder = roots.find(({ slot }) => slot === 'holder')
      if (holder?.root.kind === 'member' && registry != null) {
        const status = await memberRootStatus({
          registry,
          controller: binding.id,
          root: holder.root,
          ...options,
        })
        if (missing.has('primary') && status.status === 'removed')
          throw new LeafBindingError('member-removed')
        if (
          status.status === 'unavailable' ||
          (status.status !== 'removed' &&
            prefixRelation({
              recorded: registry.controllers.get(normalizeDID(binding.id))?.recordedLog,
              prefix,
            }) !== 'contained')
        ) {
          if (judging.mode === 'retain') return
          throw new LeafBindingError('member-unavailable')
        }
      }
      await verifyHolder(holderGrant, 'full')
    }
    recordDeferred()
  } catch (error) {
    if (error instanceof LeafBindingError || error instanceof ControllerHeadUnavailableError)
      throw error
    const rejection = new LeafBindingError('signature-invalid')
    rejection.cause = error
    throw rejection
  }
}

export async function verifyManagementCapability(
  params: ControllerHeadResolutionOptions &
    CryptoOptions &
    YieldOptions & {
      capability?: string
      head: ControllerHeadRef
      registry?: DeviceRegistry
      controllerID: string
      audience: string
      leafKey: Uint8Array
    },
): Promise<boolean> {
  if (params.capability == null) return false
  try {
    if (
      params.registry != null &&
      (await isRemovedManager({
        ...params,
        registry: params.registry,
        controller: params.controllerID,
        did: params.audience,
      }))
    )
      return false
    if (readCapability(params.capability).payload.mbr != null) return false
    const options = {
      ...params,
      controllerHeadCache: params.controllerHeadCache ?? createControllerHeadCache(),
    }
    const prefix = await resolveControllerHead(options)
    await verifyPinnedCapability({
      prefix,
      ...options,
      capability: params.capability,
      permission: { act: MLS_DEVICES_ACT, res: MLS_DEVICES_RES },
      directOnly: true,
    })
    return true
  } catch (error) {
    if (error instanceof ControllerHeadUnavailableError) throw error
    return false
  }
}

export function batchAuthService(
  validate: (item: CredentialBatchItem) => Promise<boolean>,
  batchSize = 32,
): AuthenticationService {
  return {
    batchSize,
    async validateCredentialBatch(batches) {
      for (const batch of batches) {
        for (const item of batch) {
          if (!(await validate(item)))
            return { kind: 'error', error: 'Could not validate credential' }
        }
      }
      return { kind: 'ok' }
    },
  }
}

export function createDIDAuthenticationService(
  deps: DIDAuthenticationDependencies,
): AuthenticationService & {
  validateCredential(credential: Credential, key: Uint8Array): Promise<boolean>
} {
  const validate = async (credential: Credential, signaturePublicKey: Uint8Array) => {
    try {
      await verifyLeafCredential({ credential, signaturePublicKey, deps })
      return true
    } catch (error) {
      if (error instanceof LeafBindingError || error instanceof ControllerHeadUnavailableError)
        throw error
      return false
    }
  }
  return {
    ...batchAuthService((item) => validate(item.credential, item.signaturePublicKey)),
    async validateCredential(credential: Credential, signaturePublicKey: Uint8Array) {
      try {
        return await validate(credential, signaturePublicKey)
      } catch (error) {
        if (error instanceof LeafBindingError) return false
        throw error
      }
    },
  }
}

export function credentialContext(
  context: EngineContext,
  validate: (item: {
    leaf: LeafCredentialFacts & {
      verify: (options: VerifyLeafCredentialParams['deps']) => Promise<void>
    }
    previous?: LeafCredentialFacts
    validate: (context: EngineContext) => Promise<boolean>
  }) => Promise<boolean>,
): EngineContext {
  const scoped = {
    ...nativeContext(context),
    authService: batchAuthService(async (item) =>
      validate({
        leaf: {
          identity: basicCredentialIdentity(item.credential) ?? null,
          signaturePublicKey: item.signaturePublicKey.slice(),
          verify: async (options) => {
            await verifyLeafCredential({
              credential: item.credential,
              signaturePublicKey: item.signaturePublicKey,
              deps: options,
            })
          },
        },
        previous:
          item.oldCredential == null
            ? undefined
            : {
                identity: basicCredentialIdentity(item.oldCredential.credential) ?? null,
                signaturePublicKey: item.oldCredential.signaturePublicKey.slice(),
              },
        validate: async (judged) =>
          (await nativeContext(judged).authService.validateCredentialBatch([[item]])).kind === 'ok',
      }),
    ),
  }
  return scoped
}
