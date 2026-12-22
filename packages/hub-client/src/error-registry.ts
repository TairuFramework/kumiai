import { defineErrors } from '@sozai/error'

export const HubClientErrors = defineErrors('KM', {
  HUB_STORE_CHANGED: 'conflict',
})
