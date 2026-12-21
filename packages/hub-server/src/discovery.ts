import { MAX_QUOTA_WINDOW_MS } from '@kumiai/hub-protocol'

export type DiscoveryLimits = {
  maxPerSender: number
  maxPerTarget: number
  maxTargetBytes: number
  windowMs: number
}

export const DEFAULT_DISCOVERY_LIMITS: DiscoveryLimits = {
  maxPerSender: 30,
  maxPerTarget: 60,
  maxTargetBytes: 16 * 1024 * 1024,
  windowMs: 60_000,
}

export type DiscoverySenderParams = { senderDID: string; ownerDID: string }

export type DiscoveryOptions = {
  allowSender?: (params: DiscoverySenderParams) => boolean | Promise<boolean>
  limits?: Partial<DiscoveryLimits>
}

type ValidateQuotaLimitParams = { value: number; minimum: number; window: boolean; label: string }

export function validateQuotaLimit(params: ValidateQuotaLimitParams): void {
  if (
    !Number.isSafeInteger(params.value) ||
    params.value < params.minimum ||
    (params.window && params.value > MAX_QUOTA_WINDOW_MS)
  )
    throw new TypeError(`Invalid ${params.label}`)
}
