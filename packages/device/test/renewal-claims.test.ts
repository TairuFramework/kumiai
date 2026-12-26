import { expect, test } from 'vitest'

import {
  createRenewalClaims,
  type RenewalEvidence,
  type RenewalStored,
} from '../src/renewal-claims.js'

const record = new Uint8Array([1])
const error = new Error('build or storage failed')
const empty: RenewalStored = { entry: null, receipts: [], refused: [], installedPublishID: null }

test.each([
  { evidence: { state: 'installed' }, stored: empty, decision: 'installed' },
  { evidence: { state: 'unstored', error }, stored: undefined, decision: 'failed' },
  { evidence: { state: 'stored', publishID: 'id' }, stored: undefined, decision: 'wait' },
  {
    evidence: { state: 'stored', publishID: 'id' },
    stored: { ...empty, entry: { journal: record, publishID: 'id' } },
    decision: 'wait',
  },
  { evidence: { state: 'beaten' }, stored: empty, decision: 'retry' },
  {
    evidence: { state: 'ended', outcome: 'refused' },
    stored: { ...empty, receipts: [{ journal: record, publishID: 'id', outcome: 'refused' }] },
    decision: 'wait',
  },
  { evidence: { state: 'ended', outcome: 'recovered' }, stored: empty, decision: 'lost' },
  { evidence: { state: 'uncertain', error }, stored: empty, decision: 'failed' },
  { evidence: { state: 'stored', publishID: 'id' }, stored: empty, decision: 'unknown' },
] satisfies Array<{
  evidence: RenewalEvidence
  stored: RenewalStored | undefined
  decision: string
}>)('each state has one decision: $decision', ({ evidence, stored, decision }) => {
  const claims = createRenewalClaims()
  const claim = claims.open()
  claims.add(claim, record)
  claims.observe({ record, evidence })
  expect(claims.decide(claim, stored).state).toBe(decision)
})

test.each(['lost', 'rebuilding'] as const)(
  'a %s receipt is tried again unless building failed',
  (outcome) => {
    for (const failed of [false, true]) {
      const claims = createRenewalClaims()
      const claim = claims.open()
      claims.add(claim, record)
      claims.observe({ record, evidence: { state: 'stored', publishID: 'id' } })
      if (failed) claims.fail(claim, error)
      expect(
        claims.decide(claim, {
          ...empty,
          receipts: [{ journal: record, publishID: 'id', outcome }],
        }).state,
      ).toBe(failed ? 'lost' : 'retry')
    }
  },
)

test('an observation never takes knowledge back', () => {
  const claims = createRenewalClaims()
  const claim = claims.open()
  claims.add(claim, record)
  claims.observe({ record, evidence: { state: 'stored', publishID: 'id' } })
  claims.observe({ record, evidence: { state: 'unstored', error } })
  expect(claims.decide(claim, empty).state).toBe('unknown')
  claims.observe({ record, evidence: { state: 'installed' } })
  claims.observe({ record, evidence: { state: 'ended', outcome: 'refused' } })
  expect(claims.decide(claim, empty).state).toBe('installed')
})

test('an answered claim ignores later observations', () => {
  const claims = createRenewalClaims()
  const claim = claims.open()
  claims.add(claim, record)
  claims.drop(claim)
  claims.observe({ record, evidence: { state: 'installed' } })
  expect(claims.find(record)).toBeUndefined()
})

test('an older installed record resolves although a later one replaced it', () => {
  const claims = createRenewalClaims()
  const claim = claims.open()
  claims.add(claim, record)
  claims.observe({ record, evidence: { state: 'installed' } })
  claims.add(claim, new Uint8Array([2]))
  expect(claims.decide(claim, empty).state).toBe('installed')
})

test('a retained refused renewal waits for acceptance or a competing installation', () => {
  const claims = createRenewalClaims()
  const claim = claims.open()
  claims.add(claim, record)
  claims.observe({ record, evidence: { state: 'ended', outcome: 'refused' } })
  expect(
    claims.decide(claim, { ...empty, refused: [{ journal: record, publishID: 'id' }] }).state,
  ).toBe('wait')
  expect(claims.decide(claim, empty).state).toBe('lost')
  claims.observe({ record, evidence: { state: 'installed' } })
  expect(claims.decide(claim, empty).state).toBe('installed')
})

test('an uncertain put cannot be made unstored by a later failed callback', () => {
  const claims = createRenewalClaims()
  const claim = claims.open()
  claims.add(claim, record)
  claims.observe({ record, evidence: { state: 'uncertain', error } })
  claims.observe({ record, evidence: { state: 'unstored', error: new Error('later failure') } })
  expect(claims.decide(claim).state).toBe('wait')
})

test('an uncertain replacement without a stored entry rejects using its older loss', () => {
  const claims = createRenewalClaims()
  const claim = claims.open()
  claims.add(claim, record)
  claims.observe({ record, evidence: { state: 'stored', publishID: 'old' } })
  claims.observe({ record, evidence: { state: 'beaten' } })
  const replacement = new Uint8Array([2])
  claims.add(claim, replacement)
  claims.observe({ record: replacement, evidence: { state: 'uncertain', error } })
  expect(
    claims.decide(claim, {
      ...empty,
      receipts: [{ journal: record, publishID: 'old', outcome: 'lost' }],
    }),
  ).toEqual({ state: 'lost', error })
})
