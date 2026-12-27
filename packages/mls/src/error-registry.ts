import { defineErrors } from '@sozai/error'

export const MLSErrors = defineErrors('KM', {
  CONTROLLER_HEAD_UNAVAILABLE: 'unavailable',
  LEAF_BINDING_INVALID: 'invalid',
  LEAF_LAPSED: 'invalid',
  REMOVED_MEMBER: 'denied',
  REVOKE_PROOF_INVALID: 'invalid',
  COMMIT_REJECTED: 'invalid',
  GROUP_STATE_MISMATCH: 'invalid',
  ENCRYPTION_RESTRICTED: 'invalid',
  STANDALONE_PROPOSAL_REFUSED: 'invalid',
  UNSUPPORTED_STATE_VERSION: 'unsupported',
  UNSUPPORTED_CREDENTIAL: 'unsupported',
  UNSUPPORTED_ENGINE: 'unsupported',
  UNSUPPORTED_CIPHERSUITE: 'unsupported',
  TUNNEL_MESSAGE_INVALID: 'invalid',
  TUNNEL_EPOCH_CHANGED: 'conflict',
  TUNNEL_DISPOSED: 'cancelled',
  ANCHOR_APP_INVALID: 'invalid',
  ANCHOR_APP_MISMATCH: 'invalid',
  LEAVE_ENTRY_INVALID: 'invalid',
  LAST_MEMBER_CANNOT_LEAVE: 'conflict',
})
