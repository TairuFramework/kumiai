import { expect, test } from 'vitest'

import type { KeyPackageRecord } from '../src/pool-store.js'
import { toUploadBatches } from '../src/upload-batches.js'

const record = (ref: string, length: number): KeyPackageRecord => ({
  kind: 'ordinary',
  ref,
  keyPackage: 'A'.repeat(length),
  privatePackage: 'private',
  notAfter: 1,
})

const refs = (params: Parameters<typeof toUploadBatches>[0]): Array<Array<string>> =>
  toUploadBatches(params).map((batch) => batch.map((entry) => entry.ref))

test('fills a batch to exactly the length cap before starting another', () => {
  const records = [record('a', 4), record('b', 6), record('c', 1)]
  expect(refs({ records, maxCount: 50, maxLength: 10 })).toEqual([['a', 'b'], ['c']])
})

test('caps the number of packages in a batch', () => {
  const records = [record('a', 1), record('b', 1), record('c', 1)]
  expect(refs({ records, maxCount: 2, maxLength: 10 })).toEqual([['a', 'b'], ['c']])
})

test('sends a package longer than the cap on its own', () => {
  const records = [record('a', 1), record('b', 20), record('c', 1)]
  expect(refs({ records, maxCount: 50, maxLength: 10 })).toEqual([['a'], ['b'], ['c']])
})

test('returns no batch for no records', () => {
  expect(refs({ records: [], maxCount: 50, maxLength: 10 })).toEqual([])
})
