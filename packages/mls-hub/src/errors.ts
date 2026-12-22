import { EnkakuErrors } from '@enkaku/protocol'
import { HubErrors } from '@kumiai/hub-protocol'
import { formatErrorCode, getErrorDetails } from '@sozai/error'
import { Result } from '@sozai/result'

export type HubCallStage = 'status' | 'upload'

export type HubRetryableErrorParams = {
  stage: HubCallStage
  cause: unknown
}

export class HubRetryableError extends Error {
  override name = 'HubRetryableError'
  #stage: HubCallStage

  constructor({ stage, cause }: HubRetryableErrorParams) {
    super(
      `mls-hub: the hub could not complete the ${stage} request${codeSuffix(cause)}; retry later`,
      { cause },
    )
    this.#stage = stage
  }

  get stage(): HubCallStage {
    return this.#stage
  }
}

export type HubRefusedErrorParams = {
  stage: HubCallStage
  cause: unknown
}

export class HubRefusedError extends Error {
  override name = 'HubRefusedError'
  #stage: HubCallStage

  constructor({ stage, cause }: HubRefusedErrorParams) {
    super(`mls-hub: the hub refused the ${stage} request${codeSuffix(cause)}`, { cause })
    this.#stage = stage
  }

  get stage(): HubCallStage {
    return this.#stage
  }
}

function codeSuffix(error: unknown): string {
  const details = getErrorDetails(error)
  return details == null ? '' : ` (${formatErrorCode(details)})`
}

export function toRetryableOrThrow(error: unknown, stage: HubCallStage): HubRetryableError {
  if (
    HubErrors.isDirect(error, 'AUTHORIZATION_DENIED', 'TOPIC_DENIED', 'INVALID_PAYLOAD') ||
    EnkakuErrors.isDirect(
      error,
      'ACCESS_DENIED',
      'TOKEN_EXPIRED',
      'MESSAGE_TOO_LARGE',
      'INVALID_MESSAGE',
    )
  ) {
    throw new HubRefusedError({ stage, cause: error })
  }
  return new HubRetryableError({ stage, cause: error })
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
