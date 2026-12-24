import type { TunnelRefusalReason } from '@kumiai/mls'
import { PeerErrors } from '@kumiai/rpc'
import { CodedError } from '@sozai/error'

import { DeviceErrors } from './error-registry.js'

export class DeviceDisposedError extends CodedError {
  constructor() {
    super(DeviceErrors.params('DEVICE_DISPOSED', { message: 'Device is disposed' }))
    this.name = 'DeviceDisposedError'
  }
}

function flattenFailures(errors: Array<unknown>): Array<unknown> {
  return errors.flatMap((error) =>
    error instanceof ShutdownError || error instanceof AggregateError
      ? flattenFailures(error.errors)
      : [error],
  )
}

export class ShutdownError extends CodedError {
  #errors: Array<unknown>

  constructor(message: string, errors: Array<unknown>) {
    super(DeviceErrors.params('SHUTDOWN_FAILED', { message }))
    this.name = 'ShutdownError'
    this.#errors = flattenFailures(errors)
  }

  get errors(): Array<unknown> {
    return this.#errors
  }
}

export class AnchorMismatchError extends CodedError {
  #groupID: string

  constructor(groupID: string) {
    super(DeviceErrors.params('ANCHOR_MISMATCH', { message: `Group anchor differs: ${groupID}` }))
    this.name = 'AnchorMismatchError'
    this.#groupID = groupID
  }

  get groupID(): string {
    return this.#groupID
  }
}

export class HubStoreMismatchError extends CodedError {
  #groupID: string

  constructor(groupID: string) {
    super(
      DeviceErrors.params('HUB_STORE_MISMATCH', { message: `Group hub store differs: ${groupID}` }),
    )
    this.name = 'HubStoreMismatchError'
    this.#groupID = groupID
  }

  get groupID(): string {
    return this.#groupID
  }
}

export class GroupRecordConflictError extends CodedError {
  #groupID: string

  constructor(groupID: string) {
    super(
      DeviceErrors.params('GROUP_RECORD_CONFLICT', {
        message: `Group record conflict: ${groupID}`,
      }),
    )
    this.name = 'GroupRecordConflictError'
    this.#groupID = groupID
  }

  get groupID(): string {
    return this.#groupID
  }
}

export class AnchoredHubChangeError extends CodedError {
  #groupID: string

  constructor(groupID: string) {
    super(
      DeviceErrors.params('HUB_CHANGE_ANCHORED', {
        message: `Cannot change the hub of an anchored group: ${groupID}`,
      }),
    )
    this.name = 'AnchoredHubChangeError'
    this.#groupID = groupID
  }

  get groupID(): string {
    return this.#groupID
  }
}

export class HubChangeUnsupportedError extends CodedError {
  #groupID: string

  constructor(groupID: string) {
    super(
      DeviceErrors.params('HUB_CHANGE_UNSUPPORTED', {
        message: `Group has a controller, or no hub and other members: ${groupID}`,
      }),
    )
    this.name = 'HubChangeUnsupportedError'
    this.#groupID = groupID
  }

  get groupID(): string {
    return this.#groupID
  }
}

export type StoppedCallOptions = { interrupted?: boolean }

export class HubChangingError extends CodedError {
  #groupID: string

  constructor(groupID: string, options: StoppedCallOptions = {}) {
    super(
      DeviceErrors.params(options.interrupted ? 'HUB_CHANGE_INTERRUPTED' : 'HUB_CHANGING', {
        message: `Group hub is changing: ${groupID}`,
      }),
    )
    this.name = 'HubChangingError'
    this.#groupID = groupID
  }

  get groupID(): string {
    return this.#groupID
  }
}

export type HubMovePendingErrorParams = {
  groupID: string
  hubURL: string
  committed?: boolean
  cause?: unknown
}

export class HubMovePendingError extends CodedError {
  #groupID: string
  #hubURL: string

  constructor({ groupID, hubURL, committed, cause }: HubMovePendingErrorParams) {
    super(
      DeviceErrors.params(committed ? 'HUB_MOVE_PENDING' : 'HUB_MOVE_ACTIVE', {
        message: `Group ${groupID} is still moving to ${hubURL}`,
        ...(cause == null ? {} : { cause }),
      }),
    )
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

export type HubUnavailableErrorOptions = ErrorOptions &
  StoppedCallOptions & { outcomeUnknown?: boolean }

export class HubUnavailableError extends CodedError {
  constructor(hubURL: string, options: HubUnavailableErrorOptions = {}) {
    const { outcomeUnknown, interrupted, ...rest } = options
    const message = `Hub unavailable: ${hubURL}`
    super(
      outcomeUnknown
        ? PeerErrors.params('COMMIT_OUTCOME_UNKNOWN', { ...rest, message })
        : DeviceErrors.params(interrupted ? 'HUB_CALL_INTERRUPTED' : 'HUB_UNAVAILABLE', {
            ...rest,
            message,
          }),
    )
    this.name = 'HubUnavailableError'
  }
}

export class HubChainsUnsupportedError extends CodedError {
  constructor(hubURL: string, options?: ErrorOptions) {
    super(
      DeviceErrors.params('HUB_CHAINS_UNSUPPORTED', {
        ...options,
        message: `Hub ${hubURL} does not support chains; use anchored: false`,
      }),
    )
    this.name = 'HubChainsUnsupportedError'
  }
}

export class ControllerSignerMissingError extends CodedError {
  constructor() {
    super(
      DeviceErrors.params('CONTROLLER_SIGNER_MISSING', {
        message: 'Anchored groups require controllerSigner; use anchored: false',
      }),
    )
    this.name = 'ControllerSignerMissingError'
  }
}

export class CommitLostError extends CodedError {
  constructor(groupID: string, options?: ErrorOptions) {
    super(DeviceErrors.params('COMMIT_LOST', { ...options, message: `Commit lost: ${groupID}` }))
    this.name = 'CommitLostError'
  }
}

export class NoHubError extends CodedError {
  override name = 'NoHubError'
  constructor(message = 'Inviting requires a hub') {
    super(DeviceErrors.params('HUB_REQUIRED', { message }))
  }
}
export class UnknownJoinError extends CodedError {
  override name = 'UnknownJoinError'
  constructor() {
    super(
      DeviceErrors.params('JOIN_REQUEST_UNKNOWN', {
        message: 'Unknown, consumed, cancelled or expired join request',
      }),
    )
  }
}
export class GroupForgottenError extends CodedError {
  override name = 'GroupForgottenError'
  constructor(options: StoppedCallOptions = {}) {
    super(
      DeviceErrors.params(options.interrupted ? 'GROUP_FORGET_INTERRUPTED' : 'GROUP_FORGOTTEN', {
        message: 'Group was forgotten',
      }),
    )
  }
}

export class HubAddressMissingError extends CodedError {
  constructor(hubURL: string) {
    super(DeviceErrors.params('HUB_ADDRESS_MISSING', { message: `No address for hub ${hubURL}` }))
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
