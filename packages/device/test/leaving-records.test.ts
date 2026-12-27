import { serializeGroupState } from '@kumiai/mls'
import { expect, test } from 'vitest'

import { decodeCommitRecord, encodeCommitRecord } from '../src/commit-record.js'
import { createControlledGroup } from './fixtures/controlled-group.js'

const candidate = async () =>
  serializeGroupState((await createControlledGroup('leave-record')).group)

test('leave marker round trips with ledger transport kind and legacy records still decode', async () => {
  const record = { kind: 'ledger' as const, candidate: await candidate(), added: [], removed: [] }
  expect(decodeCommitRecord(encodeCommitRecord(record))).toEqual(record)
  const leave = { ...record, operation: 'leave' as const, lifecycle: true, replay: false }
  expect(decodeCommitRecord(encodeCommitRecord(leave))).toEqual(leave)
})

test.each([
  { kind: 'remove', lifecycle: true, replay: false },
  { kind: 'invite', lifecycle: true, replay: false },
  { kind: 'ledger', replay: false },
  { kind: 'ledger', lifecycle: true },
  { kind: 'ledger', lifecycle: true, replay: true },
  { kind: 'ledger', lifecycle: false, replay: false },
  { kind: 'ledger', lifecycle: true, replay: false, operation: 'left' },
])('invalid leave marker is blocked and its bytes are retained: %j', async (invalid) => {
  const bytes = new TextEncoder().encode(
    JSON.stringify({
      version: 1,
      added: [],
      removed: [],
      candidate: { ...(await candidate()), mlsState: '' },
      operation: 'leave',
      ...invalid,
    }),
  )
  const copy = bytes.slice()
  expect(() => decodeCommitRecord(bytes)).toThrow('Unreadable device commit record')
  expect(bytes).toEqual(copy)
})
