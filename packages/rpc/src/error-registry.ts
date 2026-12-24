import { defineErrors } from '@sozai/error'

export const PeerErrors = defineErrors('KM', {
  APP_OUTBOX_FULL: 'limited',
  APP_ENTRY_TOO_LARGE: 'invalid',
  FRAME_TOO_LARGE: 'invalid',
  SEND_NOT_ADMISSIBLE: 'denied',
  COMMIT_COMPANION_MALFORMED: 'invalid',
  FRAME_EPOCH_MISMATCH: 'conflict',
  APP_FRAME_STORAGE_FAILED: 'unavailable',
  RECOVERY_REQUIRED: 'conflict',
  RECOVERY_INTERRUPTED: 'outcomeUnknown',
  COMMIT_DEADLINE: 'unavailable',
  COMMIT_OUTCOME_UNKNOWN: 'outcomeUnknown',
  HUB_ACTIVATION_FAILED: 'internal',
  HUB_ACTIVATION_INTERRUPTED: 'conflict',
  HUB_ACTIVATION_OUTCOME_UNKNOWN: 'outcomeUnknown',
  HUB_ACTIVATION_UNAVAILABLE: 'unavailable',
  RECOVERY_POSITION_MISSING: 'internal',
  LOG_CLOSED: 'conflict',
  LOG_NOT_CLOSED: 'invalid',
  CLOSED_LOG_UNSETTLED: 'internal',
})
