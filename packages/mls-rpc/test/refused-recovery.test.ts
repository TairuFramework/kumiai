import { expect, test } from 'vitest'

import { createRefusedRecovery } from './fixtures/refused-recovery.js'

test('the refusal comes from assertCurrent', async () => {
  const s = await createRefusedRecovery()
  try {
    await expect(s.pending.onAccepted()).rejects.toMatchObject({
      reason: 'RECOVERY_CANDIDATE_REFUSED',
    })
    expect(s.checks()).toBe(1)
    await expect(s.pending.onAccepted()).rejects.toMatchObject({
      reason: 'RECOVERY_CANDIDATE_REFUSED',
    })
    expect(s.checks()).toBe(1)
  } finally {
    await s.dispose()
  }
})
