import { defineErrors } from '@sozai/error'

export const TunnelErrors = defineErrors('KM', {
  FRAME_EXPIRED: 'invalid',
  FRAME_DUPLICATE: 'invalid',
  FRAME_RETIRED: 'invalid',
})
