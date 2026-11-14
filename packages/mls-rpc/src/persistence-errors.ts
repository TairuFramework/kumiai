import type { GroupKey } from './persistence-types.js'

export {
  GroupControlUnsettledError,
  InvalidAppEntryError,
  SpentSetCorruptError,
  StorageOutcomeUnknownError,
} from '@kumiai/rpc'

export class SubmissionFenceError extends Error {
  override name = 'SubmissionFenceError'
}

export class GroupStateConflictError extends Error {
  override name = 'GroupStateConflictError'
}

export class KeyRetentionRangeError extends RangeError {
  override name = 'KeyRetentionRangeError'
}

export class RegistrySourceMovedError extends GroupStateConflictError {
  override name = 'RegistrySourceMovedError'
}

export class GroupStateUncertainError extends Error {
  override name = 'GroupStateUncertainError'
}

export class DisplacedGroupHandleError extends Error {
  override name = 'DisplacedGroupHandleError'
}

export class RegistryRetiringError extends Error {
  override name = 'RegistryRetiringError'
  #key: GroupKey

  constructor(params: { key: GroupKey }) {
    super(`Registry key is retiring: ${params.key.groupID}/${params.key.incarnation}`)
    this.#key = { ...params.key }
  }

  get key(): GroupKey {
    return { ...this.#key }
  }
}

export class RegistryRetireHookError extends Error {
  override name = 'RegistryRetireHookError'
}

export class OutboxReplacementError extends Error {
  override name = 'OutboxReplacementError'
}

export class NonRootProviderError extends Error {
  override name = 'NonRootProviderError'
}

export class PersistencePhaseError extends Error {
  override name = 'PersistencePhaseError'
}

export class ReentrantOwnershipError extends Error {
  override name = 'ReentrantOwnershipError'
}

export type GroupUnavailableReason =
  | 'absent'
  | 'deleted'
  | 'state-unreadable'
  | 'recovery-unavailable'
  | 'invalid'
  | 'restore-pending'

export class GroupUnavailableError extends Error {
  override name = 'GroupUnavailableError'
  #reason: GroupUnavailableReason

  constructor(params: { reason: GroupUnavailableReason; cause?: unknown }) {
    super(`Group unavailable: ${params.reason}`, { cause: params.cause })
    this.#reason = params.reason
  }

  get reason(): GroupUnavailableReason {
    return this.#reason
  }
}

export class BackupRestoreDeclarationError extends Error {
  override name = 'BackupRestoreDeclarationError'

  constructor(cause: unknown) {
    super(
      'Backup restore declaration was not confirmed. Retry declareRestoredFromBackup() before device use, including after reopening or restarting.',
      { cause },
    )
  }
}

export type RegistryResyncRefusalReason =
  | 'fork-halted'
  | 'spent-set-corrupt'
  | 'recovery-unavailable'
  | 'malformed'
  | 'unaccepted'
  | 'source'
  | 'candidate'
  | 'tuple'
  | 'ineligible'

export class RegistryResyncRefusedError extends Error {
  override name = 'RegistryResyncRefusedError'
  #reason: RegistryResyncRefusalReason

  constructor(params: { reason: RegistryResyncRefusalReason; cause?: unknown }) {
    super(`Registry resync refused: ${params.reason}`, { cause: params.cause })
    this.#reason = params.reason
  }

  get reason(): RegistryResyncRefusalReason {
    return this.#reason
  }
}

export type SeedAdmissionRefusalReason =
  | 'package-consumed'
  | 'spent'
  | 'fork-halted'
  | 'replace-required'
  | 'invalid-active-metadata'
  | 'unavailable'
  | 'invalid-genesis'
  | 'invalid-package-use'
  | 'successor-tombstone'

export class SeedAdmissionRefusedError extends Error {
  override name = 'SeedAdmissionRefusedError'
  #reason: SeedAdmissionRefusalReason

  constructor(params: { reason: SeedAdmissionRefusalReason; cause?: unknown }) {
    super(`Seed admission refused: ${params.reason}`, { cause: params.cause })
    this.#reason = params.reason
  }

  get reason(): SeedAdmissionRefusalReason {
    return this.#reason
  }
}

export class RegistryRecoveryReplacementError extends Error {
  override name = 'RegistryRecoveryReplacementError'
}

export class ForkReportRefusedError extends Error {
  override name = 'ForkReportRefusedError'
  #reason: 'key' | 'epoch' | 'authenticator'

  constructor(params: { reason: 'key' | 'epoch' | 'authenticator' }) {
    super(`Fork report refused: ${params.reason}`)
    this.#reason = params.reason
  }

  get reason(): 'key' | 'epoch' | 'authenticator' {
    return this.#reason
  }
}

export class ManualRecoveryUnavailableError extends Error {
  override name = 'ManualRecoveryUnavailableError'
}
