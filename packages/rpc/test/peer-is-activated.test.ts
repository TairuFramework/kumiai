import { expect, test } from 'vitest'

import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import { makeMLSPeer } from './fixtures/peer.js'

test('an unanchored peer is activated once configured and until it is disposed', async () => {
  const { peer } = makeMLSPeer({
    hub: new DurableFakeHub(),
    localDID: 'alice',
    recoverySecret: new Uint8Array(32).fill(0x91),
    options: { epoch: 1 },
  })
  expect(peer.isActivated()).toBe(false)
  await expect.poll(() => peer.isActivated()).toBe(true)
  await peer.dispose()
  expect(peer.isActivated()).toBe(false)
})
