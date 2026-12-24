import { expect, test } from 'vitest'

import { isCommitRejectionReason } from '../src/index.js'

test('commit rejections exclude transition and malformed refusal details', () => {
  for (const reason of ['binding', 'lapse', 'floor', 'policy', 'invalid'])
    expect(isCommitRejectionReason(reason)).toBe(true)
  for (const value of ['transition', 'unknown', null, ['policy'], undefined])
    expect(isCommitRejectionReason(value)).toBe(false)
})
