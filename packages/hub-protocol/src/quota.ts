import type { QuotaCharge } from './types.js'

export const MAX_QUOTA_WINDOW_MS = 3_600_000
export const QUOTA_RETENTION_MS = 7_200_000

export function assertQuotaCharges(charges: Array<QuotaCharge>): void {
  const seen = new Map<string, Set<string>>()

  for (const charge of charges) {
    if (!Number.isSafeInteger(charge.amount) || charge.amount <= 0)
      throw new TypeError('amount must be a positive safe integer')

    if (!Number.isSafeInteger(charge.limit) || charge.limit < 0)
      throw new TypeError('limit must be a non-negative safe integer')

    if (
      !Number.isSafeInteger(charge.windowMs) ||
      charge.windowMs <= 0 ||
      charge.windowMs > MAX_QUOTA_WINDOW_MS
    )
      throw new TypeError('windowMs must be a positive safe integer at most 3600000')

    const keys = seen.get(charge.scope) ?? new Set<string>()
    if (keys.has(charge.key)) throw new TypeError('Repeated quota scope and key')

    keys.add(charge.key)
    seen.set(charge.scope, keys)
  }
}
