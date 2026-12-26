import { defineErrors } from '@sozai/error'

export const GroupStateErrors = defineErrors('KM', {
  GROUP_MLS_STATE_MISSING: 'notFound',
  GROUP_STATE_UNCERTAIN: 'unavailable',
  GROUP_HANDLE_CONFLICT: 'conflict',
  GROUP_STATE_STALE: 'conflict',
  GROUP_STATE_PRECONDITION_REFUSED: 'conflict',
  GROUP_HANDLE_BEHIND: 'conflict',
})
