import { isPeer4, type MultiKeyIdentity, type OwnIdentity } from '@kokuin/token'
import type { Now } from '@sozai/runtime'
import {
  type Credential,
  type CustomExtension,
  defaultCredentialTypes,
  defaultLifetime,
  generateKeyPackageWithKey,
  greaseExtensions,
  type Lifetime,
  makeCustomExtension,
} from 'ts-mls'

import { controlCapabilities } from './anchor.js'
import { verifyLeafCredential } from './authentication.js'
import { readCapability } from './capability.js'
import type { ControllerBinding, MLSCredentialIdentity } from './credential.js'
import { LeafBindingError } from './errors.js'
import { resolveMlsContext } from './group-context.js'
import { memberRootsOf } from './member-root.js'
import { registryForLog } from './registry.js'
import type { GroupOptions, KeyPackageBundle } from './types.js'

export type MakeMLSCredentialParams = {
  identity: OwnIdentity | MultiKeyIdentity
  controller?: ControllerBinding
}

export function makeMLSCredential({ identity, controller }: MakeMLSCredentialParams): Credential {
  const id = identity.id
  const isPeer = isPeer4(id)
  const payload: MLSCredentialIdentity = { v: 1, id }
  if (controller != null) payload.controller = controller
  if (isPeer) {
    if (!('longForm' in identity) || typeof identity.longForm !== 'string') {
      throw new Error(
        'peer:4 identity is missing longForm; only identities from createIdentity can be used as MLS members',
      )
    }
    payload.longForm = identity.longForm
  }
  return {
    credentialType: defaultCredentialTypes.basic,
    identity: new TextEncoder().encode(JSON.stringify(payload)),
  }
}

export type AssertBindingAuthorTimeParams = {
  controller?: ControllerBinding
  nowSeconds: number
}

export function assertBindingAuthorTime({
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
  if (controller.capability == null) throw new LeafBindingError('controller-mismatch')
  const { iat, exp } = readCapability(controller.capability).payload
  const timestamp = nowSeconds
  if (exp <= timestamp || iat > timestamp) {
    throw new Error('Leaf capability is not valid at authoring time')
  }
}

async function buildBundle(
  identity: OwnIdentity,
  options: GroupOptions,
  overrides: { extensions?: Array<CustomExtension>; lifetime?: Lifetime },
  nowSeconds: number,
): Promise<KeyPackageBundle> {
  assertBindingAuthorTime({ controller: options?.controller, nowSeconds })
  const credential = makeMLSCredential({ identity, controller: options?.controller })
  if (options?.controller != null) {
    const memberRooted = memberRootsOf({ binding: options.controller, leafDID: identity.id }).some(
      ({ root }) => root.kind === 'member',
    )
    if (memberRooted && options.controllerLog == null)
      throw new LeafBindingError('member-unavailable')
    const registry =
      memberRooted && options.controllerLog != null
        ? await registryForLog({
            controller: options.controller.id,
            log: options.controllerLog,
            crypto: options.crypto,
          })
        : undefined
    await verifyLeafCredential(credential, identity.publicKey, {
      crypto: options.crypto,
      judging: () => ({ registry, stage: 'full', mode: 'admit' }),
    })
  }
  const { cipherSuite } = await resolveMlsContext(options)
  const result = await generateKeyPackageWithKey({
    credential,
    signatureKeyPair: { signKey: identity.privateKey, publicKey: identity.publicKey },
    cipherSuite,
    capabilities: options?.capabilities ?? controlCapabilities(),
    ...(overrides.extensions != null ? { extensions: overrides.extensions } : {}),
    ...(overrides.lifetime != null ? { lifetime: overrides.lifetime } : {}),
  })
  return { ...result, ownerDID: identity.id }
}

export const ORDINARY_KEY_PACKAGE_LIFETIME_DAYS = 30

function ordinaryLifetime(nowSeconds: number): Lifetime {
  return {
    notBefore: BigInt(Math.max(0, nowSeconds - 86_400)),
    notAfter: BigInt(nowSeconds + ORDINARY_KEY_PACKAGE_LIFETIME_DAYS * 86_400),
  }
}

export type CreateKeyPackageBundleParams = {
  identity: OwnIdentity
  now: Now
} & GroupOptions

export async function createKeyPackageBundle({
  identity,
  now,
  ...options
}: CreateKeyPackageBundleParams): Promise<KeyPackageBundle> {
  const nowSeconds = Math.floor(now() / 1000)
  return buildBundle(identity, options, { lifetime: ordinaryLifetime(nowSeconds) }, nowSeconds)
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
  identity: OwnIdentity
  now: Now
} & GroupOptions

export async function createLastResortKeyPackageBundle({
  identity,
  now,
  ...options
}: CreateLastResortKeyPackageBundleParams): Promise<KeyPackageBundle> {
  const nowSeconds = Math.floor(now() / 1000)
  return buildBundle(
    identity,
    options,
    {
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
  )
}

export function defaultKeyPackageLifetime(): Lifetime {
  const lifetime = defaultLifetime()
  return { ...lifetime, notBefore: lifetime.notBefore < 0n ? 0n : lifetime.notBefore }
}
