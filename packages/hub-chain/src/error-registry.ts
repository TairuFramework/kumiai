import { defineErrors } from '@sozai/error'

export const HubChainErrors = defineErrors('KM', {
  HUB_STATEMENT_INVALID: 'invalid',
  LEDGER_ENTRIES_MISSING: 'conflict',
  RECOVERY_CANDIDATE_REFUSED: 'denied',
})
