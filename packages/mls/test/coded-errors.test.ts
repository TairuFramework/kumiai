import { CodedError, isPublicError } from '@sozai/error'
import { expect, test } from 'vitest'

import {
  CommitRejectedError,
  ControllerHeadUnavailableError,
  GroupStateMismatchError,
  LeafBindingError,
  LeafLapsedError,
  MissingLedgerEntriesError,
  RevokeProofError,
  StandaloneProposalRefusedError,
  TunnelDisposedError,
  TunnelEpochChangedError,
  TunnelMessageError,
  UnsupportedCiphersuiteError,
  UnsupportedCredentialError,
  UnsupportedEngineError,
  UnsupportedStateVersionError,
} from '../src/index.js'

test.each([
  {
    error: new ControllerHeadUnavailableError(),
    name: 'ControllerHeadUnavailableError',
    reason: 'CONTROLLER_HEAD_UNAVAILABLE',
    code: 'KM08',
    message: 'controller-head-unavailable',
    fields: {},
  },
  {
    error: new LeafBindingError('denied-id'),
    name: 'LeafBindingError',
    reason: 'LEAF_BINDING_INVALID',
    code: 'KM02',
    message: 'Invalid leaf binding: denied-id',
    fields: { detail: 'denied-id' },
  },
  {
    error: new LeafLapsedError('lapsed'),
    name: 'LeafLapsedError',
    reason: 'LEAF_LAPSED',
    code: 'KM02',
    message: 'Leaf lapsed: lapsed',
    fields: { detail: 'lapsed' },
  },
  {
    error: new RevokeProofError('detached'),
    name: 'RevokeProofError',
    reason: 'REVOKE_PROOF_INVALID',
    code: 'KM02',
    message: 'Invalid revoke proof: detached',
    fields: { detail: 'detached' },
  },
  {
    error: new CommitRejectedError({ proposals: [], senderLeafIndex: 3 }),
    name: 'CommitRejectedError',
    reason: 'COMMIT_REJECTED',
    code: 'KM02',
    message: 'Commit rejected by group commit policy',
    fields: { detail: 'policy', proposals: [], senderLeafIndex: 3 },
  },
  {
    error: new GroupStateMismatchError('epoch'),
    name: 'GroupStateMismatchError',
    reason: 'GROUP_STATE_MISMATCH',
    code: 'KM02',
    message: 'Group state mismatch: epoch',
    fields: { field: 'epoch' },
  },
  {
    error: new StandaloneProposalRefusedError(),
    name: 'StandaloneProposalRefusedError',
    reason: 'STANDALONE_PROPOSAL_REFUSED',
    code: 'KM02',
    message: 'Standalone Add and Update proposals are refused',
    fields: {},
  },
  {
    error: new TunnelMessageError('seal'),
    name: 'TunnelMessageError',
    reason: 'TUNNEL_MESSAGE_INVALID',
    code: 'KM02',
    message: 'Tunnel message refused: seal',
    fields: { detail: 'seal' },
  },
  {
    error: new TunnelEpochChangedError(),
    name: 'TunnelEpochChangedError',
    reason: 'TUNNEL_EPOCH_CHANGED',
    code: 'KM06',
    message: 'The group is not at the epoch of this tunnel attempt',
    fields: {},
  },
  {
    error: new TunnelDisposedError(),
    name: 'TunnelDisposedError',
    reason: 'TUNNEL_DISPOSED',
    code: 'KM10',
    message: 'Tunnel keys are disposed',
    fields: {},
  },
  {
    error: new UnsupportedStateVersionError({ version: 7 }),
    name: 'UnsupportedStateVersionError',
    reason: 'UNSUPPORTED_STATE_VERSION',
    code: 'KM11',
    message: 'Unsupported ClientState version: 7',
    fields: { version: 7 },
  },
  {
    error: new UnsupportedCredentialError({ credentialType: 8 }),
    name: 'UnsupportedCredentialError',
    reason: 'UNSUPPORTED_CREDENTIAL',
    code: 'KM11',
    message: 'Unsupported KeyPackage credential type: 8',
    fields: { credentialType: 8 },
  },
  {
    error: new UnsupportedEngineError({ engineID: 2, engineFormat: 3 }),
    name: 'UnsupportedEngineError',
    reason: 'UNSUPPORTED_ENGINE',
    code: 'KM11',
    message: 'Unsupported ClientState engine: 2 / 3',
    fields: { engineID: 2, engineFormat: 3 },
  },
  {
    error: new UnsupportedCiphersuiteError({ ciphersuite: 9 }),
    name: 'UnsupportedCiphersuiteError',
    reason: 'UNSUPPORTED_CIPHERSUITE',
    code: 'KM11',
    message:
      'Unsupported ciphersuite 9; only MLS_256_XWING_AES256GCM_SHA512_Ed25519 (0xf00d) is supported',
    fields: { ciphersuite: 9 },
  },
  {
    error: new MissingLedgerEntriesError(['a', 'b']),
    name: 'MissingLedgerEntriesError',
    reason: 'LEDGER_ENTRIES_MISSING',
    code: 'KM06',
    message: 'ledger entries could not be resolved: a, b',
    fields: { ids: ['a', 'b'] },
  },
])(
  '$name preserves its fields and stays internal',
  ({ error, name, reason, code, message, fields }) => {
    expect(error).toBeInstanceOf(CodedError)
    expect(error).toMatchObject({ name, reason, code, message, ...fields })
    expect(error.data).toStrictEqual(
      'detail' in fields ? { reason, detail: fields.detail } : { reason },
    )
    expect(isPublicError(error)).toBe(false)
    expect(error).not.toHaveProperty('cause')
    if (!('detail' in fields)) expect(error).not.toHaveProperty('detail')
  },
)

test('keeps the original cause', () => {
  const cause = new Error('original')
  expect(new LeafBindingError('denied-id', { cause }).cause).toBe(cause)
})
