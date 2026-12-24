import { expect, test } from 'vitest'

import { createAnchoredCommitHarness } from './fixtures/adoption-write-ahead.js'
import { retryCases } from './fixtures/retry-cases.js'

test.each(retryCases)('replay of %s (unanswered %s) returns %s', async (error, _, expected) => {
  const h = createAnchoredCommitHarness()
  await h.journal.put(h.entry)
  const before = await h.journal.get()
  expect(await h.lane.replayRefusal({ entry: h.entry, error })).toBe(expected)
  expect(await h.journal.get()).toEqual(expected === 'lost' ? null : before)
  if (expected === 'lost') expect(h.checkInLane).toHaveBeenCalledWith({ trigger: 'hostRequest' })
})
