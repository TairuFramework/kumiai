import { normalizeDID } from '@kokuin/token'
import { type Credential, defaultCredentialTypes, isDefaultCredential } from 'ts-mls'

import { parseMLSCredentialIdentity } from '../credential.js'
import { type MakeMLSCredentialParams, makeMLSCredential } from '../group-credential.js'

export function makeEngineCredential(params: MakeMLSCredentialParams): Credential {
  return { credentialType: defaultCredentialTypes.basic, identity: makeMLSCredential(params) }
}

export function didFromCredential(credential: Credential): string | null {
  if (
    !isDefaultCredential(credential) ||
    credential.credentialType !== defaultCredentialTypes.basic
  ) {
    return null
  }
  try {
    const id = parseMLSCredentialIdentity(credential.identity).id
    return id === '' ? null : normalizeDID(id)
  } catch {
    return null
  }
}
