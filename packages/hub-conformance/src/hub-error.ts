import { HubErrors } from '@kumiai/hub-protocol'

export function hasHubReason(reason: keyof typeof HubErrors.definitions, message?: string) {
  return (error: unknown) => {
    if (!HubErrors.isDirect(error, reason)) return false
    return message === undefined || (error instanceof Error && error.message === message)
  }
}
