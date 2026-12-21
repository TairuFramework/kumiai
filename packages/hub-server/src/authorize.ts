export type AuthorizeRequest =
  | {
      action: 'publish'
      did: string
      topicID: string
      retain: 'log' | 'mailbox'
      payloadSize: number
    }
  | { action: 'subscribe'; did: string; topicID: string; retention?: number }
  | { action: 'unsubscribe'; did: string; topicID: string }
  | { action: 'topic/fetch'; did: string; topicID: string }
  | { action: 'keypackage/upload'; did: string; count: number; lastResort?: boolean }
  | { action: 'keypackage/fetch'; did: string; targetDID: string; count: number }
  | { action: 'keypackage/status'; did: string }
  | { action: 'wake/register'; did: string; kind: string; expiresAt?: number }
  | { action: 'wake/unregister'; did: string }
  | { action: 'receive'; did: string }
  | { action: 'receive/deliver'; did: string; topicID: string }

export type AuthorizeDecision =
  | boolean
  | { allow: boolean; reason?: string; code?: string; retryAfterMs?: number }

export type AuthorizeHook = (
  req: AuthorizeRequest,
) => AuthorizeDecision | Promise<AuthorizeDecision>

export function normalizeAuthorizeDecision(decision: AuthorizeDecision): {
  allow: boolean
  reason?: string
} {
  return typeof decision === 'boolean' ? { allow: decision } : decision
}
