import { CodedError, hasCategory } from '@sozai/error'

import { PeerErrors } from './error-registry.js'
import { isInvalidHubReply } from './unanswered-lookup.js'

export type UnknownOutcomeReason = 'COMMIT_OUTCOME_UNKNOWN' | 'RECOVERY_INTERRUPTED'

export function leavesOutcomeOpen(error: unknown): boolean {
  return hasCategory(error, 'unavailable') || isInvalidHubReply(error)
}

export function asUnknownOutcome(error: unknown, reason: UnknownOutcomeReason): unknown {
  return leavesOutcomeOpen(error)
    ? PeerErrors.create(reason, {
        message: error instanceof Error ? error.message : String(error),
        cause: error,
      })
    : error
}

export class PeerDisposedError extends Error {
  override name = 'PeerDisposedError'
}

export function asDisposed(error: unknown, reason: UnknownOutcomeReason): PeerDisposedError {
  return new PeerDisposedError('Peer is disposed', { cause: asUnknownOutcome(error, reason) })
}

export class LogClosedError extends CodedError {
  override name = 'LogClosedError'
  constructor(message = '', options?: ErrorOptions) {
    super(PeerErrors.params('LOG_CLOSED', { ...options, message }))
  }
}

export class PeerRemovedError extends Error {
  override name = 'PeerRemovedError'
}

export class CommitBuildHooksError extends Error {
  constructor() {
    super('GroupMLS must implement prepareCommitBuild and commitBuildFramed together')
    this.name = 'CommitBuildHooksError'
  }
}

export class AppOutboxFullError extends CodedError {
  override name = 'AppOutboxFullError'
  constructor(message = '', options?: ErrorOptions) {
    super(PeerErrors.params('APP_OUTBOX_FULL', { ...options, message }))
  }
}

export class AppEntryTooLargeError extends CodedError {
  override name = 'AppEntryTooLargeError'
  constructor(message = '', options?: ErrorOptions) {
    super(PeerErrors.params('APP_ENTRY_TOO_LARGE', { ...options, message }))
  }
}

export class SendNotAdmissibleError extends CodedError {
  override name = 'SendNotAdmissibleError'
  #detail: 'lapsed'

  constructor(reason: 'lapsed', options?: ErrorOptions) {
    super(
      PeerErrors.params('SEND_NOT_ADMISSIBLE', {
        ...options,
        message: `Send is not admissible: ${reason}`,
        data: { detail: reason },
      }),
    )
    this.#detail = reason
  }

  get detail(): 'lapsed' {
    return this.#detail
  }
}

export type HubActivationErrorParams = {
  phase: 'configuration' | 'registration' | 'genesis' | 'proof' | 'binding'
  cause: unknown
  interrupted?: boolean
  isTemporary?: boolean
}

function activationReason({ cause, interrupted, isTemporary }: HubActivationErrorParams) {
  if (interrupted) return 'HUB_ACTIVATION_INTERRUPTED'
  if (hasCategory(cause, 'outcomeUnknown')) return 'HUB_ACTIVATION_OUTCOME_UNKNOWN'
  return isTemporary || hasCategory(cause, 'unavailable')
    ? 'HUB_ACTIVATION_UNAVAILABLE'
    : 'HUB_ACTIVATION_FAILED'
}

export class HubActivationError extends CodedError {
  override name = 'HubActivationError'
  #phase: HubActivationErrorParams['phase']
  #isTemporary: boolean

  constructor(params: HubActivationErrorParams) {
    super(
      PeerErrors.params(activationReason(params), {
        message: `Hub activation failed during ${params.phase}: ${String(params.cause)}`,
        data: { phase: params.phase },
        cause: params.cause,
      }),
    )
    this.#phase = params.phase
    this.#isTemporary = params.isTemporary === true
  }

  get phase(): HubActivationErrorParams['phase'] {
    return this.#phase
  }

  get isTemporary(): boolean {
    return this.#isTemporary
  }
}
