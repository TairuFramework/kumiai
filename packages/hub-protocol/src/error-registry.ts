import { defineErrors } from '@sozai/error'

export const HubErrors = defineErrors('KM', {
  NOT_SUBSCRIBED: { category: 'invalid', public: true },
  RETENTION_EXCEEDED: { category: 'invalid', public: true },
  INVALID_PAYLOAD: { category: 'invalid', public: true },
  EPOCH_KEY_MISMATCH: { category: 'invalid', public: true },
  PROOF_REQUIRED: { category: 'invalid', public: true },
  INVALID_STATEMENT: { category: 'invalid', public: true },
  AUTHORIZATION_DENIED: { category: 'denied', public: true },
  TOPIC_DENIED: { category: 'denied', public: true },
  NODE_UNKNOWN: { category: 'notFound', public: true },
  TOPIC_NOT_BOUND: { category: 'notFound', public: true },
  HEAD_MISMATCH: { category: 'conflict', public: true },
  CHAIN_EXISTS: { category: 'conflict', public: true },
  TOPIC_IN_USE: { category: 'conflict', public: true },
  STALE_EPOCH: { category: 'conflict', public: true },
  SUPERSEDED: { category: 'conflict', public: true },
  CONTROLLER_STALE: { category: 'conflict', public: true },
  KEYPACKAGE_QUOTA: { category: 'limited', public: true },
  SUBSCRIPTION_QUOTA: { category: 'limited', public: true },
  KEYPACKAGE_FETCH_LIMIT: { category: 'limited', public: true },
  RATE_LIMITED: { category: 'limited', public: true },
  WAKE_NOT_SUPPORTED: { category: 'unsupported', public: true },
  STALE_VIEW: 'conflict',
})

export type HubErrorReason = Exclude<keyof typeof HubErrors.definitions, 'STALE_VIEW'>
