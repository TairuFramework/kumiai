import type { AuthenticationService, CredentialWithKey } from 'ts-mls'

import { LeafBindingError } from '../../src/errors.js'

export async function acceptsCredential(
  service: AuthenticationService,
  item: CredentialWithKey,
): Promise<boolean> {
  try {
    return (await service.validateCredentialBatch([[item]])).kind === 'ok'
  } catch (error) {
    if (error instanceof LeafBindingError) return false
    throw error
  }
}
