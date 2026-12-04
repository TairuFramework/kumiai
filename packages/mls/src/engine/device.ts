import { defaultCredentialTypes, isDefaultCredential } from 'ts-mls'

import { decodePublicPackage, type KeyPackageBytes } from './key-package-codec.js'
export function devicePackageIdentity(bytes: KeyPackageBytes): Uint8Array | null {
  const credential = decodePublicPackage(bytes).leafNode.credential
  return isDefaultCredential(credential) &&
    credential.credentialType === defaultCredentialTypes.basic
    ? credential.identity
    : null
}
