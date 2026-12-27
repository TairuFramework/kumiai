import { normalizeDID } from '@kokuin/token'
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

export type CommitLostErrorOptions = ErrorOptions & { droppedTokens?: Array<string> }

export class CommitLostError extends CodedError {
  #droppedTokens: Array<string>

  constructor(groupID: string, options: CommitLostErrorOptions = {}) {
    const { droppedTokens = [], ...rest } = options
    super(DeviceErrors.params('COMMIT_LOST', { ...rest, message: `Commit lost: ${groupID}` }))
    this.name = 'CommitLostError'
    this.#droppedTokens = droppedTokens
  }

  get droppedTokens(): Array<string> {
    return this.#droppedTokens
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

const CLOSE_REASONS = {
  ended: 'TUNNEL_ENDED',
  idle: 'TUNNEL_IDLE',
  expired: 'TUNNEL_EXPIRED',
  removed: 'TUNNEL_PEER_REMOVED',
  lapsed: 'TUNNEL_PEER_LAPSED',
  refused: 'TUNNEL_ACCESS_REVOKED',
  missing: 'TUNNEL_FRAME_MISSING',
  overflow: 'TUNNEL_OVERFLOW',
  invalid: 'TUNNEL_FRAME_INVALID',
  peer: 'TUNNEL_PEER_FAILED',
  hub: 'TUNNEL_HUB_LOST',
  stopped: 'TUNNEL_STOPPED',
} as const
const REFUSAL_REASONS = {
  refused: 'TUNNEL_REFUSED',
  busy: 'TUNNEL_BUSY',
  unsupported: 'TUNNEL_UNSUPPORTED',
} as const satisfies Record<TunnelRefusalReason, string>

export type TunnelCloseReason = keyof typeof CLOSE_REASONS

export class TunnelClosedError extends CodedError {
  #detail: TunnelCloseReason

  constructor(detail: TunnelCloseReason, options?: ErrorOptions) {
    super(
      DeviceErrors.params(CLOSE_REASONS[detail], {
        ...options,
        message: `Tunnel closed: ${detail}`,
        data: { detail },
      }),
    )
    this.name = 'TunnelClosedError'
    this.#detail = detail
  }

  get detail(): TunnelCloseReason {
    return this.#detail
  }
}

export class TunnelRefusedError extends CodedError {
  #detail: TunnelRefusalReason

  constructor(detail: TunnelRefusalReason) {
    super(
      DeviceErrors.params(REFUSAL_REASONS[detail], {
        message: `Tunnel refused: ${detail}`,
        data: { detail },
      }),
    )
    this.name = 'TunnelRefusedError'
    this.#detail = detail
  }

  get detail(): TunnelRefusalReason {
    return this.#detail
  }
}

export class TunnelTimeoutError extends CodedError {
  constructor(memberDID: string, options?: ErrorOptions) {
    super(
      DeviceErrors.params('TUNNEL_TIMEOUT', {
        ...options,
        message: `No tunnel to ${memberDID} in time`,
      }),
    )
    this.name = 'TunnelTimeoutError'
  }
}

export class TunnelMemberError extends CodedError {
  #memberDID: string

  constructor(memberDID: string, options?: ErrorOptions) {
    super(
      DeviceErrors.params('MEMBER_UNKNOWN', {
        ...options,
        message: `Not another member of the group: ${memberDID}`,
      }),
    )
    this.name = 'TunnelMemberError'
    this.#memberDID = memberDID
  }

  get memberDID(): string {
    return this.#memberDID
  }
}

export type UnexpectedRemovalsErrorParams = { dids: Array<string>; bans?: Array<string> }

export class UnexpectedRemovalsError extends CodedError {
  #dids: Array<string>
  #bans: Array<string>

  constructor({ dids, bans = [] }: UnexpectedRemovalsErrorParams) {
    const normalised = [...new Set(dids.map(normalizeDID))].sort()
    const normalisedBans = [...new Set(bans.map(normalizeDID))].sort()
    super(
      DeviceErrors.params('UNEXPECTED_REMOVALS', {
        message: 'Removal requires consent for additional devices',
        data: { dids: normalised, bans: normalisedBans },
      }),
    )
    this.name = 'UnexpectedRemovalsError'
    this.#dids = normalised
    this.#bans = normalisedBans
  }

  get bans(): Array<string> {
    return [...this.#bans]
  }

  get dids(): Array<string> {
    return [...this.#dids]
  }
}
