import { isPeer4, type MultiKeyIdentity, type OwnIdentity } from '@kokuin/token'

import { currentChainSegment } from './controller-log.js'
import type { ControllerBinding, MLSCredentialIdentity } from './credential.js'

export {
  type AssertBindingAuthorTimeParams,
  assertBindingAuthorTime,
  type CreateKeyPackageBundleParams,
  type CreateLastResortKeyPackageBundleParams,
  createKeyPackageBundle,
  createLastResortKeyPackageBundle,
  defaultKeyPackageLifetime,
  LAST_RESORT_EXTENSION_TYPE,
  LAST_RESORT_LIFETIME_DAYS,
  ORDINARY_KEY_PACKAGE_LIFETIME_DAYS,
} from './engine/key-package.js'

export type MakeMLSCredentialParams = {
  identity: OwnIdentity | MultiKeyIdentity
  controller?: ControllerBinding
}

export function makeMLSCredential({ identity, controller }: MakeMLSCredentialParams): Uint8Array {
  const id = identity.id
  const isPeer = isPeer4(id)
  const payload: MLSCredentialIdentity = { v: 1, id }
  if (controller != null)
    payload.controller = { ...controller, prefix: currentChainSegment(controller.prefix) }
  if (isPeer) {
    if (!('longForm' in identity) || typeof identity.longForm !== 'string') {
      throw new Error(
        'peer:4 identity is missing longForm; only identities from createIdentity can be used as MLS members',
      )
    }
    payload.longForm = identity.longForm
  }
  return new TextEncoder().encode(JSON.stringify(payload))
}
