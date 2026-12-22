import { createHubRegistry } from '@kumiai/device'
import { afterEach, expect, test } from 'vitest'

import { activationScenario } from './fixtures/activation-peer.js'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

test('anchored members exchange app messages through default registry leases', async () => {
  const f = await activationScenario({
    variant: 'ordinary',
    cleanup,
    hubRegistry: createHubRegistry(),
  })
  await f.creator.peer.resync()
  const bob = await f.invite({ member: f.creator })
  await bob.peer.resync()
  await f.creator.peer.protocol('chat').dispatch('chat/posted', { data: { from: 'alice' } })
  await expect.poll(() => bob.plaintexts.length).toBe(1)
  await bob.peer.protocol('chat').dispatch('chat/posted', { data: { from: 'bob' } })
  await expect.poll(() => f.creator.plaintexts.length).toBe(1)
  expect(f.wire.connectionCounts.get(f.creator.identity.id)).toBe(1)
  expect(f.wire.connectionCounts.get(bob.identity.id)).toBe(1)
  await bob.close()
  await f.creator.close()
}, 30000)
