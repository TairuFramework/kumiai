import { HubErrors } from '@kumiai/hub-protocol'
import { isPublicError } from '@sozai/error'

type Reason = keyof typeof HubErrors.definitions

export function hasWireHubReason(reason: Reason, message?: string) {
  const { code } = HubErrors.params(reason)
  return (error: unknown) =>
    error instanceof Error &&
    'code' in error &&
    error.code === code &&
    HubErrors.isDirect(error, reason) &&
    (message === undefined || error.message === message)
}

export function hasHubReason(reason: Reason, message?: string) {
  const matches = hasWireHubReason(reason, message)
  const definition = HubErrors.definitions[reason]
  const requiresPublic = typeof definition === 'object' && definition.public
  return (error: unknown) => matches(error) && (!requiresPublic || isPublicError(error))
}
