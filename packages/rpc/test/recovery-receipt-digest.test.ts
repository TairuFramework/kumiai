import { toB64U } from '@sozai/codec'
import { expect, test } from 'vitest'

import { digestAppliedCommit } from '../src/classify.js'
import { recoveryIdentity } from '../src/recovery-record.js'

test('recoveryIdentity and digestAppliedCommit agree for one commit', () => {
  const commit = new Uint8Array([1, 2, 3])
  expect(toB64U(recoveryIdentity(commit))).toBe(digestAppliedCommit(commit))
})
