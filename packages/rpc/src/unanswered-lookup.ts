import { RequestTimeoutError } from '@enkaku/client'
import { ErrorCodes } from '@enkaku/protocol'
import { HUB_ERROR_CODES, hubErrorCodeOf } from '@kumiai/hub-protocol'

const UNANSWERED_CODES = new Set<unknown>([
  ErrorCodes.HANDLER_ERROR,
  ErrorCodes.CONTROLLER_LIMIT,
  ErrorCodes.HANDLER_LIMIT,
  ErrorCodes.TIMEOUT,
  ErrorCodes.REQUEST_ABORTED,
])

export function isUnansweredLookup(error: unknown): boolean {
  const code = hubErrorCodeOf(error)
  if (code != null) return code === HUB_ERROR_CODES.rateLimited
  if (error instanceof RequestTimeoutError) return true
  if (!(error instanceof Error)) return false
  if ('code' in error) return UNANSWERED_CODES.has(error.code)
  return error.name === 'Error'
}
