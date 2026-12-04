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
import { toEngineCapabilities } from './engine/extensions.js'
import { encodePrivatePackage, encodePublicPackage } from './engine/key-package-codec.js'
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

/**
 * Shared key-package construction. An invitee leaf must advertise the control extension types or
 * ts-mls refuses to add it to an anchored group. An explicit `options.capabilities` override still
 * wins.
 *
 * `extensions` is left genuinely absent (not passed as `undefined`) when the caller supplies none,
 * so `generateKeyPackageWithKey`'s own `params.extensions ?? greaseExtensions(...)` default still
 * applies for the ordinary path.
 */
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
    capabilities: toEngineCapabilities(options?.capabilities ?? controlCapabilities()),
    // Omitted entirely for the ordinary path, so ts-mls applies its own defaults.
    ...(overrides.extensions != null ? { extensions: overrides.extensions } : {}),
    ...(overrides.lifetime != null ? { lifetime: overrides.lifetime } : {}),
  })
  return {
    publicPackage: encodePublicPackage(result.publicPackage),
    privatePackage: encodePrivatePackage(result.privatePackage),
    ownerDID: identity.id,
  }
}

/**
 * How long an ordinary, single-use key package stays valid, in days.
 *
 * Pinned here rather than left to ts-mls's `defaultLifetime()` (~15 days): the top-up
 * cadence `@kumiai/mls-hub`'s pool is built around is this number, and the upstream
 * default can move under a patch bump. 30 sits well under the 4-month `maximumTotalLifetime` ts-mls
 * declares, and makes a weekly top-up comfortable rather than marginal.
 */
export const ORDINARY_KEY_PACKAGE_LIFETIME_DAYS = 30

/** Back-dated a day, as ts-mls's own default is, so peer clock skew cannot invalidate a fresh package. */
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

/** Generate a key package for joining groups. */
export async function createKeyPackageBundle({
  identity,
  now,
  ...options
}: CreateKeyPackageBundleParams): Promise<KeyPackageBundle> {
  const nowSeconds = Math.floor(now() / 1000)
  return buildBundle(identity, options, { lifetime: ordinaryLifetime(nowSeconds) }, nowSeconds)
}

/**
 * The `last_resort` KeyPackage extension from draft-ietf-mls-extensions (NOT RFC 9420, which has
 * no such extension). Its presence marks a key package as reusable by design; its data is empty.
 *
 * Needs no entry in the leaf's capabilities, so `controlCapabilities()` is unaffected: RFC 9420's
 * capabilities rule binds leaf-node extensions and this one is KeyPackage-only, and neither draft
 * -05 (which this value matches) nor -08 adds an advertisement clause.
 *
 * Draft -08 moved the feature to MLS Component Type `0x00000004` inside `app_data_dictionary`, but
 * `0x000A` is what deployed implementations ship (OpenMLS `main`: `ExtensionType::LastResort => 10`).
 * Anyone migrating must revisit `controlCapabilities()`, because -08 *does* ask clients to advertise
 * `app_data_dictionary` support. See `docs/reference/reserved-namespaces.md`.
 */
export const LAST_RESORT_EXTENSION_TYPE = 0x000a

/**
 * How long a last-resort key package stays valid, in days.
 *
 * ts-mls's own `defaultLifetime()` is ~15 days, which is right for a single-use package but wrong
 * for a standing availability floor: the slot would go full-but-dead a fortnight after upload, and
 * the failure is silent in the worst way — the hub keeps serving the expired package and every Add
 * fails at the *inviter*, who checks the lifetime when building the commit.
 *
 * 90 days sits under the 4-month `maximumTotalLifetime` ts-mls declares (currently unenforced, but
 * designing above a declared ceiling is a bet against a future release).
 *
 * **This is a rotation deadline, not a solution.** A host must re-upload before it elapses, or the
 * floor disappears exactly when it is needed.
 */
export const LAST_RESORT_LIFETIME_DAYS = 90

/** Back-dated a day, as ts-mls's own default is, so peer clock skew cannot invalidate a fresh package. */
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

/**
 * Generate a reusable last-resort key package for joining groups.
 *
 * A hub may serve this one repeatedly without consuming it, so the owner stays addable to a group
 * even after their ordinary single-use packages have been drained. Upload it through the hub's
 * last-resort slot, never through the ordinary pool.
 *
 * **The caller must retain `privatePackage` after processing a Welcome** rather than deleting it
 * as it would for an ordinary bundle: the same package can be handed to another inviter later.
 * `@kumiai/mls` never owns private packages — `processWelcome` takes the bundle as a parameter —
 * so nothing here can enforce that for you.
 *
 * **The caller must also re-upload before {@link LAST_RESORT_LIFETIME_DAYS} elapses.** The package
 * carries an MLS lifetime, and an inviter validates it when building the Add — so an unrotated
 * package stops working while the hub still reports the slot as full and keeps serving it. Both
 * obligations fail the same way: silently, and precisely when the floor is needed.
 */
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
      // Supplying `extensions` at all suppresses ts-mls's own default of
      // `greaseExtensions(defaultGreaseConfig)`. `defaultGreaseConfig` is not exported, so its 0.1
      // probability is restated here — dropping the spread would silently cost the stack its GREASE.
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

/** Avoid uint64 wraparound when the wall clock is less than one day after the epoch. */
export function defaultKeyPackageLifetime(): Lifetime {
  const lifetime = defaultLifetime()
  return { ...lifetime, notBefore: lifetime.notBefore < 0n ? 0n : lifetime.notBefore }
}
