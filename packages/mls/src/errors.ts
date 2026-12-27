import { CodedError } from '@sozai/error'

import { MLS_CIPHERSUITE_ID, MLS_CIPHERSUITE_NAME } from './engine/ciphersuite-constants.js'
import { MLSErrors } from './error-registry.js'

export type LeafBindingReason =
  | 'capability-missing'
  | 'capability-invalid'
  | 'missing-holder-evidence'
  | 'holder-evidence-mismatch'
  | 'issuer-mismatch'
  | 'audience-mismatch'
  | 'permission-denied'
  | 'signature-invalid'
  | 'confirmation-invalid'
  | 'subject-mismatch'
  | 'chain-depth'
  | 'self-issued'
  | 'child-outlives-parent'
  | 'denied-issuer'
  | 'denied-id'
  | 'renewal-order'
  | 'lifetime-cap'
  | 'generation-floor'
  | 'identity-change'
  | 'controller-mismatch'
  | 'floating-refused'
  | 'history-horizon'
  | 'member-removed'
  | 'member-unavailable'
  | 'epoch-cap'

export class LeafBindingError extends CodedError {
  #detail: LeafBindingReason

  constructor(reason: LeafBindingReason, options?: ErrorOptions) {
    super(
      MLSErrors.params('LEAF_BINDING_INVALID', {
        ...options,
        message: `Invalid leaf binding: ${reason}`,
        data: { detail: reason },
      }),
    )
    this.name = 'LeafBindingError'
    this.#detail = reason
  }

  get detail(): LeafBindingReason {
    return this.#detail
  }
}

export type LeafLapsedReason = 'lapsed'

export type RecoveryKnowledgeReason =
  'leave' | 'revocation' | 'removal' | 'epoch-event' | 'attestation' | 'floor' | 'forked'

export class RecoveryKnowledgeError extends Error {
  #reason: RecoveryKnowledgeReason

  constructor(reason: RecoveryKnowledgeReason) {
    super(`Recovery drops known lifecycle knowledge: ${reason}`)
    this.name = 'RecoveryKnowledgeError'
    this.#reason = reason
  }

  get reason(): RecoveryKnowledgeReason {
    return this.#reason
  }
}

export class LeafLapsedError extends CodedError {
  #detail: LeafLapsedReason

  constructor(reason: LeafLapsedReason) {
    super(
      MLSErrors.params('LEAF_LAPSED', {
        message: `Leaf lapsed: ${reason}`,
        data: { detail: reason },
      }),
    )
    this.name = 'LeafLapsedError'
    this.#detail = reason
  }

  get detail(): LeafLapsedReason {
    return this.#detail
  }
}

export type RevokeProofReason =
  | 'no-rev'
  | 'wrong-controller'
  | 'not-authority-signed'
  | 'not-endorsed'
  | 'generation-floor'
  | 'too-large'
  | 'detached'
  | 'needs-reset'
  | 'time-regression'
  | 'effects-mismatch'
  | 'removes-mismatch'

export class RevokeProofError extends CodedError {
  #detail: RevokeProofReason

  constructor(reason: RevokeProofReason, options?: ErrorOptions) {
    super(
      MLSErrors.params('REVOKE_PROOF_INVALID', {
        ...options,
        message: `Invalid revoke proof: ${reason}`,
        data: { detail: reason },
      }),
    )
    this.name = 'RevokeProofError'
    this.#detail = reason
  }

  get detail(): RevokeProofReason {
    return this.#detail
  }
}

export class HandshakeWindowError extends Error {
  constructor() {
    super('Handshake sender generation reached the safe receiver window for this epoch')
    this.name = 'HandshakeWindowError'
  }
}

export class HandshakeWindowConfigError extends Error {
  constructor() {
    super('Handshake receiver window must be at least 2')
    this.name = 'HandshakeWindowConfigError'
  }
}

export class HandshakeReservationError extends Error {
  constructor() {
    super('No matching handshake reservation for the current epoch and generation')
    this.name = 'HandshakeReservationError'
  }
}

export class ClientStateReservationError extends Error {
  constructor() {
    super(
      'Handshake reservation must match the state epoch and not exceed its own handshake ratchet',
    )
    this.name = 'ClientStateReservationError'
  }
}

export type GroupStateMismatchField =
  'groupID' | 'epoch' | 'treeHash' | 'leafIndex' | 'reservation' | 'serializedEpoch' | 'ciphersuite'

export class GroupStateMismatchError extends CodedError {
  #field: GroupStateMismatchField

  constructor(field: GroupStateMismatchField) {
    super(MLSErrors.params('GROUP_STATE_MISMATCH', { message: `Group state mismatch: ${field}` }))
    this.name = 'GroupStateMismatchError'
    this.#field = field
  }

  get field(): GroupStateMismatchField {
    return this.#field
  }
}

export class StandaloneProposalRefusedError extends CodedError {
  constructor() {
    super(
      MLSErrors.params('STANDALONE_PROPOSAL_REFUSED', {
        message: 'Standalone Add and Update proposals are refused',
      }),
    )
    this.name = 'StandaloneProposalRefusedError'
  }
}

export class DecryptSenderMismatchError extends Error {
  constructor() {
    super('Authenticated sender leaf disagrees with decrypted message sender')
    this.name = 'DecryptSenderMismatchError'
  }
}

export class UnsupportedStateVersionError extends CodedError {
  #version: number

  constructor({ version }: { version: number }) {
    super(
      MLSErrors.params('UNSUPPORTED_STATE_VERSION', {
        message: `Unsupported ClientState version: ${version}`,
      }),
    )
    this.name = 'UnsupportedStateVersionError'
    this.#version = version
  }

  get version(): number {
    return this.#version
  }
}

export class UnsupportedCredentialError extends CodedError {
  #credentialType: number

  constructor({ credentialType }: { credentialType: number }) {
    super(
      MLSErrors.params('UNSUPPORTED_CREDENTIAL', {
        message: `Unsupported KeyPackage credential type: ${credentialType}`,
      }),
    )
    this.name = 'UnsupportedCredentialError'
    this.#credentialType = credentialType
  }

  get credentialType(): number {
    return this.#credentialType
  }
}

export class UnsupportedEngineError extends CodedError {
  #engineID: number
  #engineFormat: number

  constructor({ engineID, engineFormat }: { engineID: number; engineFormat: number }) {
    super(
      MLSErrors.params('UNSUPPORTED_ENGINE', {
        message: `Unsupported ClientState engine: ${engineID} / ${engineFormat}`,
      }),
    )
    this.name = 'UnsupportedEngineError'
    this.#engineID = engineID
    this.#engineFormat = engineFormat
  }

  get engineID(): number {
    return this.#engineID
  }
  get engineFormat(): number {
    return this.#engineFormat
  }
}

export class UnsupportedCiphersuiteError extends CodedError {
  #ciphersuite: number | string

  constructor({ ciphersuite }: { ciphersuite: number | string }) {
    super(
      MLSErrors.params('UNSUPPORTED_CIPHERSUITE', {
        message: `Unsupported ciphersuite ${ciphersuite}; only ${MLS_CIPHERSUITE_NAME} (0x${MLS_CIPHERSUITE_ID.toString(16)}) is supported`,
      }),
    )
    this.name = 'UnsupportedCiphersuiteError'
    this.#ciphersuite = ciphersuite
  }

  get ciphersuite(): number | string {
    return this.#ciphersuite
  }
}

export type RemovedMemberErrorParams = { groupID: string; memberDID: string }

export class RemovedMemberError extends CodedError {
  #groupID: string
  #memberDID: string

  constructor({ groupID, memberDID }: RemovedMemberErrorParams) {
    super(
      MLSErrors.params('REMOVED_MEMBER', {
        message: `'${memberDID}' was removed from group '${groupID}' and cannot join it again`,
      }),
    )
    this.name = 'RemovedMemberError'
    this.#groupID = groupID
    this.#memberDID = memberDID
  }

  get groupID(): string {
    return this.#groupID
  }

  get memberDID(): string {
    return this.#memberDID
  }
}

export type LeaveEntryReason =
  | 'controller-required'
  | 'malformed'
  | 'subject-mismatch'
  | 'issuer-unbound'
  | 'already-leaving'
  | 'unknown-leave'
  | 'closed-leave'
  | 'transition-mismatch'

export class LeaveEntryError extends CodedError {
  #detail: LeaveEntryReason

  constructor(reason: LeaveEntryReason, options?: ErrorOptions) {
    super(
      MLSErrors.params('LEAVE_ENTRY_INVALID', {
        ...options,
        message: `Invalid leave entry: ${reason}`,
        data: { detail: reason },
      }),
    )
    this.name = 'LeaveEntryError'
    this.#detail = reason
  }

  get detail(): LeaveEntryReason {
    return this.#detail
  }
}
