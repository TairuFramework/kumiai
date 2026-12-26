import { HubChainErrors } from '@kumiai/hub-chain'
import { CodedError } from '@sozai/error'
import { expect, test, vi } from 'vitest'

import { createHostBoundary } from '../src/host-boundary.js'
import { isRecoveryCandidateRefused } from '../src/index.js'

class AuthorityLostError extends CodedError {
  constructor(options?: ErrorOptions) {
    super(
      HubChainErrors.params('RECOVERY_CANDIDATE_REFUSED', {
        ...options,
        message: 'The authority of this recovery is lost',
      }),
    )
    this.name = 'AuthorityLostError'
  }
}

test('a final refusal is recognised through the host boundary', async () => {
  const boundary = createHostBoundary()
  const refusal = new AuthorityLostError({ cause: new Error('no longer a member') })
  const pending = boundary.wrap({
    onAccepted: async () => {
      throw refusal
    },
  })
  const error = await pending.onAccepted().catch((caught: unknown) => caught)
  expect(error).toBe(refusal)
  expect(isRecoveryCandidateRefused(error)).toBe(true)
})

test('a final refusal of another copy of the error library is recognised', async () => {
  vi.resetModules()
  const other = await import('@kumiai/hub-chain')
  expect(other.HubChainErrors).not.toBe(HubChainErrors)
  const error = other.HubChainErrors.create('RECOVERY_CANDIDATE_REFUSED')
  expect(isRecoveryCandidateRefused(error)).toBe(true)
})

test('other errors are not a final refusal', () => {
  const refusal = HubChainErrors.create('RECOVERY_CANDIDATE_REFUSED')
  for (const error of [
    new Error('wrapped', { cause: refusal }),
    new AggregateError([refusal]),
    HubChainErrors.create('LEDGER_ENTRIES_MISSING'),
    { reason: 'RECOVERY_CANDIDATE_REFUSED' },
    null,
  ])
    expect(isRecoveryCandidateRefused(error)).toBe(false)
})
