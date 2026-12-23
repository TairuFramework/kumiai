import type { TunnelRefusalReason } from '@kumiai/mls'

export class DeviceDisposedError extends Error {
  constructor() {
    super('Device is disposed')
    this.name = 'DeviceDisposedError'
  }
}

export class AnchorMismatchError extends Error {
  #groupID: string

  constructor(groupID: string) {
    super(`Group anchor differs: ${groupID}`)
    this.name = 'AnchorMismatchError'
    this.#groupID = groupID
  }

  get groupID(): string {
    return this.#groupID
  }
}

export class HubStoreMismatchError extends Error {
  #groupID: string

  constructor(groupID: string) {
    super(`Group hub store differs: ${groupID}`)
    this.name = 'HubStoreMismatchError'
    this.#groupID = groupID
  }

  get groupID(): string {
    return this.#groupID
  }
}

export class GroupRecordConflictError extends Error {
  #groupID: string

  constructor(groupID: string) {
    super(`Group record conflict: ${groupID}`)
    this.name = 'GroupRecordConflictError'
    this.#groupID = groupID
  }

  get groupID(): string {
    return this.#groupID
  }
}

export class AnchoredHubChangeError extends Error {
  #groupID: string

  constructor(groupID: string) {
    super(`Cannot change the hub of an anchored group: ${groupID}`)
    this.name = 'AnchoredHubChangeError'
    this.#groupID = groupID
  }

  get groupID(): string {
    return this.#groupID
  }
}

export class HubChangeUnsupportedError extends Error {
  #groupID: string

  constructor(groupID: string) {
    super(`Group has a controller, or no hub and other members: ${groupID}`)
    this.name = 'HubChangeUnsupportedError'
    this.#groupID = groupID
  }

  get groupID(): string {
    return this.#groupID
  }
}

export class HubChangingError extends Error {
  #groupID: string

  constructor(groupID: string) {
    super(`Group hub is changing: ${groupID}`)
    this.name = 'HubChangingError'
    this.#groupID = groupID
  }

  get groupID(): string {
    return this.#groupID
  }
}

export type HubMovePendingErrorParams = { groupID: string; hubURL: string; cause?: unknown }

export class HubMovePendingError extends Error {
  #groupID: string
  #hubURL: string

  constructor({ groupID, hubURL, cause }: HubMovePendingErrorParams) {
    super(`Group ${groupID} is still moving to ${hubURL}`, { cause })
    this.name = 'HubMovePendingError'
    this.#groupID = groupID
    this.#hubURL = hubURL
  }

  get groupID(): string {
    return this.#groupID
  }

  get hubURL(): string {
    return this.#hubURL
  }
}

export class HubUnavailableError extends Error {
  constructor(hubURL: string, options?: ErrorOptions) {
    super(`Hub unavailable: ${hubURL}`, options)
    this.name = 'HubUnavailableError'
  }
}

export class HubChainsUnsupportedError extends Error {
  constructor(hubURL: string, options?: ErrorOptions) {
    super(`Hub ${hubURL} does not support chains; use anchored: false`, options)
    this.name = 'HubChainsUnsupportedError'
  }
}

export class ControllerSignerMissingError extends Error {
  constructor() {
    super('Anchored groups require controllerSigner; use anchored: false')
    this.name = 'ControllerSignerMissingError'
  }
}

export class CommitLostError extends Error {
  constructor(groupID: string, options?: ErrorOptions) {
    super(`Commit lost: ${groupID}`, options)
    this.name = 'CommitLostError'
  }
}

export class NoHubError extends Error {
  override name = 'NoHubError'
  constructor(message = 'Inviting requires a hub') {
    super(message)
  }
}
export class UnknownJoinError extends Error {
  override name = 'UnknownJoinError'
  constructor() {
    super('Unknown, consumed, cancelled or expired join request')
  }
}
export class GroupForgottenError extends Error {
  override name = 'GroupForgottenError'
  constructor() {
    super('Group was forgotten')
  }
}

export class HubAddressMissingError extends Error {
  constructor(hubURL: string) {
    super(`No address for hub ${hubURL}`)
    this.name = 'HubAddressMissingError'
  }
}

export type TunnelCloseReason =
  | 'ended'
  | 'idle'
  | 'expired'
  | 'removed'
  | 'lapsed'
  | 'refused'
  | 'missing'
  | 'overflow'
  | 'invalid'
  | 'peer'
  | 'hub'
  | 'stopped'

export class TunnelClosedError extends Error {
  #reason: TunnelCloseReason

  constructor(reason: TunnelCloseReason, options?: ErrorOptions) {
    super(`Tunnel closed: ${reason}`, options)
    this.name = 'TunnelClosedError'
    this.#reason = reason
  }

  get reason(): TunnelCloseReason {
    return this.#reason
  }
}

export class TunnelRefusedError extends Error {
  #reason: TunnelRefusalReason

  constructor(reason: TunnelRefusalReason) {
    super(`Tunnel refused: ${reason}`)
    this.name = 'TunnelRefusedError'
    this.#reason = reason
  }

  get reason(): TunnelRefusalReason {
    return this.#reason
  }
}

export class TunnelTimeoutError extends Error {
  constructor(memberDID: string, options?: ErrorOptions) {
    super(`No tunnel to ${memberDID} in time`, options)
    this.name = 'TunnelTimeoutError'
  }
}

export class TunnelMemberError extends Error {
  #memberDID: string

  constructor(memberDID: string, options?: ErrorOptions) {
    super(`Not another member of the group: ${memberDID}`, options)
    this.name = 'TunnelMemberError'
    this.#memberDID = memberDID
  }

  get memberDID(): string {
    return this.#memberDID
  }
}
