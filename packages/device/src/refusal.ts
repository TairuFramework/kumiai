import { hasCategory } from '@sozai/error'

import { DeviceErrors } from './error-registry.js'

export function asRefusal(failure: unknown): unknown {
  return hasCategory(failure, 'outcomeUnknown')
    ? DeviceErrors.create('GROUP_PEER_MISSING', {
        message: 'Group has no active peer',
        cause: failure,
      })
    : failure
}
