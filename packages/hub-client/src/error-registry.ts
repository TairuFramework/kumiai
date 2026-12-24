import { defineErrors } from '@sozai/error'

export const HubClientErrors = defineErrors('KM', {
  HUB_STORE_CHANGED: 'conflict',
  HUB_UNREACHABLE: 'unavailable',
  HUB_OPEN_TIMEOUT: 'unavailable',
  HUB_CONNECTION_REPLACED: 'unavailable',
  HUB_REQUEST_INTERRUPTED: 'outcomeUnknown',
})
