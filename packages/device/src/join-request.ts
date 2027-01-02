import { normalizeDID } from '@kokuin/token'
import { parseMLSCredentialIdentity, readKeyPackageInfo } from '@kumiai/mls'

import { decodeRequest } from './envelope.js'
import { DeviceErrors } from './error-registry.js'

export type JoinRequestDetails = { recipient: string; leafKey: Uint8Array; expiresAt: number }

export function readJoinRequest(request: Uint8Array): JoinRequestDetails {
  try {
    const { identity, notAfter, signaturePublicKey } = readKeyPackageInfo(decodeRequest(request))
    return {
      recipient: normalizeDID(parseMLSCredentialIdentity(identity).id),
      leafKey: signaturePublicKey,
      expiresAt: Number(notAfter) * 1000,
    }
  } catch (cause) {
    throw DeviceErrors.create('ENVELOPE_MALFORMED', { message: 'Invalid join request', cause })
  }
}
