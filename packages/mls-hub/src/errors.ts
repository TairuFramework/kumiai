import { ErrorCodes } from '@enkaku/protocol'
import { HUB_ERROR_CODES, type HubErrorCode, hubErrorCodeOf } from '@kumiai/hub-protocol'
import { Result } from '@sozai/result'

export type HubCallStage = 'status' | 'upload'

export type HubRetryableErrorParams = {
  stage: HubCallStage
  code: string | null
  cause: unknown
}

export class HubRetryableError extends Error {
  override name = 'HubRetryableError'
  #code: string | null
  #stage: HubCallStage

  constructor({ stage, code, cause }: HubRetryableErrorParams) {
    super(
      `mls-hub: the hub could not complete the ${stage} request${code == null ? '' : ` (${code})`}; retry later`,
      { cause },
    )
    this.#code = code
    this.#stage = stage
  }

  get code(): string | null {
    return this.#code
  }

  get stage(): HubCallStage {
    return this.#stage
  }
}

export type HubRefusedErrorParams = {
  stage: HubCallStage
  code: string
  cause: unknown
}

export class HubRefusedError extends Error {
  override name = 'HubRefusedError'
  #code: string
  #stage: HubCallStage

  constructor({ stage, code, cause }: HubRefusedErrorParams) {
    super(`mls-hub: the hub refused the ${stage} request (${code})`, { cause })
    this.#code = code
    this.#stage = stage
  }

  get code(): string {
    return this.#code
  }

  get stage(): HubCallStage {
    return this.#stage
  }
}

const REFUSED_CODES: ReadonlySet<string> = new Set<string>([
  HUB_ERROR_CODES.authorizationDenied,
  HUB_ERROR_CODES.topicDenied,
  HUB_ERROR_CODES.invalidPayload,
  ErrorCodes.ACCESS_DENIED,
  ErrorCodes.MESSAGE_TOO_LARGE,
  ErrorCodes.INVALID_MESSAGE,
])

const CODE_BY_NAME: Readonly<Record<string, HubErrorCode>> = {
  AuthorizationDeniedError: HUB_ERROR_CODES.authorizationDenied,
  TopicDeniedError: HUB_ERROR_CODES.topicDenied,
  HeadMismatchError: HUB_ERROR_CODES.headMismatch,
  InvalidPayloadError: HUB_ERROR_CODES.invalidPayload,
  KeyPackageFetchLimitError: HUB_ERROR_CODES.keyPackageFetchLimit,
  KeyPackageQuotaExceededError: HUB_ERROR_CODES.keyPackageQuota,
  NotSubscribedError: HUB_ERROR_CODES.notSubscribed,
  RateLimitedError: HUB_ERROR_CODES.rateLimited,
  RetentionExceededError: HUB_ERROR_CODES.retentionExceeded,
  SubscriptionQuotaExceededError: HUB_ERROR_CODES.subscriptionQuota,
}

function codeOf(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code
  if (typeof code === 'string') return code
  const byClass = hubErrorCodeOf(error)
  if (byClass != null) return byClass
  return error instanceof Error ? (CODE_BY_NAME[error.name] ?? null) : null
}

export function toRetryableOrThrow(error: unknown, stage: HubCallStage): HubRetryableError {
  const code = codeOf(error)
  if (code != null && REFUSED_CODES.has(code)) {
    throw new HubRefusedError({ stage, code, cause: error })
  }
  return new HubRetryableError({ stage, code, cause: error })
}

export type AttemptParams<T> = {
  stage: HubCallStage
  call: () => Promise<T>
  pruneNow: () => Promise<void>
}

export const attempt = async <T>({
  stage,
  call,
  pruneNow,
}: AttemptParams<T>): Promise<Result<T, HubRetryableError>> => {
  try {
    return Result.ok(await call())
  } catch (error) {
    try {
      await pruneNow()
    } catch {}
    return Result.error(toRetryableOrThrow(error, stage))
  }
}
