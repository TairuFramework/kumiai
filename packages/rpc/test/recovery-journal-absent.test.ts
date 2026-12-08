import { drainUntil } from '@kumiai/rpc-testing'
import { expect, test } from 'vitest'

import { startUnconfirmedRecovery } from './fixtures/unconfirmed-recovery.js'

test('without a recovery journal an unconfirmed recovery publishes again on retry', async () => {
  const s = await startUnconfirmedRecovery({ recoveryJournal: null })
  const beforeRetry = s.confirmations()
  const retry = s.alice.peer.recover().catch((error: unknown) => error)
  await drainUntil({
    done: () => s.confirmations() > beforeRetry,
    description: 'retried confirmation',
  })
  expect(
    s.hub.published.filter((f) => f.topicID === s.topicID && f.senderDID === 'alice'),
  ).toHaveLength(2)
  await s.alice.peer.dispose()
  await retry
})
