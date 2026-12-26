import type { Now } from '@sozai/runtime'
import {
  type CustomExtension,
  defaultLifetime,
  generateKeyPackageWithKey,
  greaseExtensions,
  type Lifetime,
  makeCustomExtension,
} from 'ts-mls'

import { CAPABILITY_TOKENS_EXTENSION_TYPE, controlCapabilities } from '../anchor.js'
import { readCapability } from '../capability.js'
import {
  advanceTokenSet,
  citedTokenDigests,
  encodeCapabilityTokens,
  resolveToken,
  type TokenLookup,
  tokenSetOf,
} from '../capability-tokens.js'
import type { ControllerBinding } from '../credential.js'
import { createControllerHeadCache } from '../embedded-resolver.js'
import { LeafBindingError } from '../errors.js'
import { resolveMLSContext } from '../group-context.js'
import { leafKeyPair, type MLSIdentity } from '../identity.js'
import { memberRootsOf } from '../member-root.js'
import { registryForLog } from '../registry.js'
import type { GroupOptions, KeyPackageBundle } from '../types.js'
import { verifyLeafCredential } from './authentication.js'
import { makeEngineCredential as makeMLSCredential } from './credential.js'
import { toEngineCapabilities } from './extensions.js'
import { encodePrivatePackage, encodePublicPackage } from './key-package-codec.js'
import { nativeContext } from './native-state.js'

export type AssertBindingAuthorTimeParams = {
  tokens: TokenLookup
  controller?: ControllerBinding
  nowSeconds: number
}

export function assertBindingAuthorTime({
  tokens,
  controller,
  nowSeconds,
}: AssertBindingAuthorTimeParams): void {
  if (controller == null) return
  if (controller.member != null) {
    if (controller.iat == null || !Number.isFinite(controller.iat) || controller.iat > nowSeconds) {
      throw new Error('Membership binding is not valid at authoring time')
    }
    return
  }
  if (controller.capabilityDigest == null) throw new LeafBindingError('controller-mismatch')
  const { iat, exp } = readCapability(
    resolveToken({ digest: controller.capabilityDigest, lookup: tokens }),
  ).payload
  const timestamp = nowSeconds
  if (exp <= timestamp || iat > timestamp) {
    throw new Error('Leaf capability is not valid at authoring time')
  }
}

type BuildBundleParams = {
  identity: MLSIdentity
  options: GroupOptions
  overrides: { extensions?: Array<CustomExtension>; lifetime?: Lifetime }
  nowSeconds: number
}

async function buildBundle({
  identity,
  options,
  overrides,
  nowSeconds,
}: BuildBundleParams): Promise<KeyPackageBundle> {
  const leafKey = leafKeyPair(identity)
  const controllerHeadCache = createControllerHeadCache()
  const lookup = {
    held: new Map<string, string>(),
    carried: tokenSetOf(options.capabilityTokens ?? []),
  }
  const controller = options.controller
  const source = advanceTokenSet({
    ...lookup,
    cited: citedTokenDigests({
      leaves: controller == null ? [] : [{ ...controller, leafKey: leafKey.publicKey }],
      ledger: [],
    }),
  })
  assertBindingAuthorTime({ tokens: lookup, controller, nowSeconds })
  const credential = makeMLSCredential({ identity, controller: options?.controller })
  if (options?.controller != null) {
    const memberRooted = memberRootsOf({
      tokens: lookup,
      binding: options.controller,
      leafDID: identity.id,
    }).some(({ root }) => root.kind === 'member')
    if (memberRooted && options.controllerLog == null)
      throw new LeafBindingError('member-unavailable')
    const registry =
      options.controllerLog != null
        ? await registryForLog({
            controllerHeadCache,
            controller: options.controller.id,
            log: options.controllerLog,
            resolveControllerChain: options.resolveControllerChain,
            crypto: options.crypto,
          })
        : undefined
    await verifyLeafCredential({
      credential,
      signaturePublicKey: leafKey.publicKey,
      deps: {
        controllerHeadCache,
        tokens: () => lookup,
        resolveControllerChain: options.resolveControllerChain,
        crypto: options.crypto,
        judging: () => ({ registry, stage: 'full', mode: 'admit' }),
        directGrantsOnly: () => false,
      },
    })
  }
  const { cipherSuite } = nativeContext(await resolveMLSContext(options))
  const result = await generateKeyPackageWithKey({
    credential,
    signatureKeyPair: {
      signKey: leafKey.privateKey,
      publicKey: leafKey.publicKey,
    },
    cipherSuite,
    capabilities: toEngineCapabilities(options?.capabilities ?? controlCapabilities()),
    extensions: [
      ...(overrides.extensions ?? greaseExtensions({ probabilityPerGreaseValue: 0.1 })),
      makeCustomExtension({
        extensionType: CAPABILITY_TOKENS_EXTENSION_TYPE,
        extensionData: encodeCapabilityTokens([...source.values()]),
      }),
    ],
    ...(overrides.lifetime != null ? { lifetime: overrides.lifetime } : {}),
  })
  return {
    publicPackage: encodePublicPackage(result.publicPackage),
    privatePackage: encodePrivatePackage(result.privatePackage),
    ownerDID: identity.id,
  }
}

export const ORDINARY_KEY_PACKAGE_LIFETIME_DAYS = 30

function ordinaryLifetime(nowSeconds: number): Lifetime {
  return {
    notBefore: BigInt(Math.max(0, nowSeconds - 86_400)),
    notAfter: BigInt(nowSeconds + ORDINARY_KEY_PACKAGE_LIFETIME_DAYS * 86_400),
  }
}

export type CreateKeyPackageBundleParams = {
  identity: MLSIdentity
  now: Now
} & GroupOptions

export async function createKeyPackageBundle({
  identity,
  now,
  ...options
}: CreateKeyPackageBundleParams): Promise<KeyPackageBundle> {
  const nowSeconds = Math.floor(now() / 1000)
  return buildBundle({
    identity,
    options,
    overrides: { lifetime: ordinaryLifetime(nowSeconds) },
    nowSeconds,
  })
}

export const LAST_RESORT_EXTENSION_TYPE = 0x000a

export const LAST_RESORT_LIFETIME_DAYS = 90

function lastResortLifetime(nowSeconds: number): Lifetime {
  return {
    notBefore: BigInt(Math.max(0, nowSeconds - 86_400)),
    notAfter: BigInt(nowSeconds + LAST_RESORT_LIFETIME_DAYS * 86_400),
  }
}

export type CreateLastResortKeyPackageBundleParams = {
  identity: MLSIdentity
  now: Now
} & GroupOptions

export async function createLastResortKeyPackageBundle({
  identity,
  now,
  ...options
}: CreateLastResortKeyPackageBundleParams): Promise<KeyPackageBundle> {
  const nowSeconds = Math.floor(now() / 1000)
  return buildBundle({
    identity,
    options,
    overrides: {
      extensions: [
        ...greaseExtensions({ probabilityPerGreaseValue: 0.1 }),
        makeCustomExtension({
          extensionType: LAST_RESORT_EXTENSION_TYPE,
          extensionData: new Uint8Array(0),
        }),
      ],
      lifetime: lastResortLifetime(nowSeconds),
    },
    nowSeconds,
  })
}

export function defaultKeyPackageLifetime(): Lifetime {
  const lifetime = defaultLifetime()
  return { ...lifetime, notBefore: lifetime.notBefore < 0n ? 0n : lifetime.notBefore }
}
