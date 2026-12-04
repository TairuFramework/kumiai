import { normalizeDID } from '@kokuin/token'
import { type Credential, defaultCredentialTypes, isDefaultCredential } from 'ts-mls'

import { parseMLSCredentialIdentity } from '../credential.js'
import { type MakeMLSCredentialParams, makeMLSCredential } from '../group-credential.js'

export function makeEngineCredential(params: MakeMLSCredentialParams): Credential {
  return { credentialType: defaultCredentialTypes.basic, identity: makeMLSCredential(params) }
}

/**
 * The normalized DID an MLS leaf credential names, or `null` when it names none.
 *
 * Total by contract. The receive-side commit policy calls this on a leaf inside an untrusted
 * commit, and `defaultCommitPolicy` is pure and total — a malformed credential must read as
 * "no DID", never throw past the policy boundary. Every rejection `parseMLSCredentialIdentity`
 * raises collapses to `null` here: non-JSON bytes, a non-object value, an unsupported `v`, a
 * non-string `id`, a non-string `longForm`.
 *
 * `credentialType !== basic` does not narrow on its own: `CredentialCustom.credentialType` is a
 * bare `number`, so the compiler cannot rule it out. ts-mls's own guard can.
 *
 * An empty `id` names no DID and returns `null`.
 * Syntax is not validated. An identity naming an arbitrary non-empty string returns that string, which no
 * roster grants — a lookup miss, and deliberately distinct from a credential that names nothing.
 */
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
