import { MLS_CIPHERSUITE_ID, MLS_CIPHERSUITE_NAME } from './engine/ciphersuite-constants.js'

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

export class LeafBindingError extends Error {
  #reason: LeafBindingReason

  constructor(reason: LeafBindingReason, options?: ErrorOptions) {
    super(`Invalid leaf binding: ${reason}`, options)
    this.name = 'LeafBindingError'
    this.#reason = reason
  }

  get reason(): LeafBindingReason {
    return this.#reason
  }
}

export type LeafLapsedReason = 'lapsed'

export type RecoveryKnowledgeReason =
  'revocation' | 'removal' | 'epoch-event' | 'attestation' | 'floor' | 'forked'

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

export class LeafLapsedError extends Error {
  #reason: LeafLapsedReason

  constructor(reason: LeafLapsedReason) {
    super(`Leaf lapsed: ${reason}`)
    this.name = 'LeafLapsedError'
    this.#reason = reason
  }

  get reason(): LeafLapsedReason {
    return this.#reason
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

export class RevokeProofError extends Error {
  #reason: RevokeProofReason

  constructor(reason: RevokeProofReason) {
    super(`Invalid revoke proof: ${reason}`)
    this.name = 'RevokeProofError'
    this.#reason = reason
  }

  get reason(): RevokeProofReason {
    return this.#reason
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

export class GroupStateMismatchError extends Error {
  #field: GroupStateMismatchField

  constructor(field: GroupStateMismatchField) {
    super(`Group state mismatch: ${field}`)
    this.name = 'GroupStateMismatchError'
    this.#field = field
  }

  get field(): GroupStateMismatchField {
    return this.#field
  }

  get code(): 'GROUP_STATE_MISMATCH' {
    return 'GROUP_STATE_MISMATCH'
  }
}

export class StandaloneProposalRefusedError extends Error {
  constructor() {
    super('Standalone Add and Update proposals are refused')
    this.name = 'StandaloneProposalRefusedError'
  }

  get code(): 'STANDALONE_PROPOSAL_REFUSED' {
    return 'STANDALONE_PROPOSAL_REFUSED'
  }
}

export class DecryptSenderMismatchError extends Error {
  constructor() {
    super('Authenticated sender leaf disagrees with decrypted message sender')
    this.name = 'DecryptSenderMismatchError'
  }
}

export class UnsupportedStateVersionError extends Error {
  #version: number

  constructor({ version }: { version: number }) {
    super(`Unsupported ClientState version: ${version}`)
    this.name = 'UnsupportedStateVersionError'
    this.#version = version
  }

  get version(): number {
    return this.#version
  }
  get code(): 'UNSUPPORTED_STATE_VERSION' {
    return 'UNSUPPORTED_STATE_VERSION'
  }
}

export class UnsupportedCredentialError extends Error {
  #credentialType: number

  constructor({ credentialType }: { credentialType: number }) {
    super(`Unsupported KeyPackage credential type: ${credentialType}`)
    this.name = 'UnsupportedCredentialError'
    this.#credentialType = credentialType
  }

  get credentialType(): number {
    return this.#credentialType
  }
  get code(): 'UNSUPPORTED_CREDENTIAL' {
    return 'UNSUPPORTED_CREDENTIAL'
  }
}

export class UnsupportedEngineError extends Error {
  #engineID: number
  #engineFormat: number

  constructor({ engineID, engineFormat }: { engineID: number; engineFormat: number }) {
    super(`Unsupported ClientState engine: ${engineID} / ${engineFormat}`)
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
  get code(): 'UNSUPPORTED_ENGINE' {
    return 'UNSUPPORTED_ENGINE'
  }
}

export class UnsupportedCiphersuiteError extends Error {
  #ciphersuite: number | string

  constructor({ ciphersuite }: { ciphersuite: number | string }) {
    super(
      `Unsupported ciphersuite ${ciphersuite}; only ${MLS_CIPHERSUITE_NAME} (0x${MLS_CIPHERSUITE_ID.toString(16)}) is supported`,
    )
    this.name = 'UnsupportedCiphersuiteError'
    this.#ciphersuite = ciphersuite
  }

  get ciphersuite(): number | string {
    return this.#ciphersuite
  }

  get code(): 'UNSUPPORTED_CIPHERSUITE' {
    return 'UNSUPPORTED_CIPHERSUITE'
  }
}

export type RemovedMemberErrorParams = { groupID: string; memberDID: string }

export class RemovedMemberError extends Error {
  #groupID: string
  #memberDID: string

  constructor({ groupID, memberDID }: RemovedMemberErrorParams) {
    super(`'${memberDID}' was removed from group '${groupID}' and cannot join it again`)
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

  get code(): 'REMOVED_MEMBER' {
    return 'REMOVED_MEMBER'
  }
}
