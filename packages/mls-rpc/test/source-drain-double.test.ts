import { type EvictionReport, giveUpAppDrain } from '@kumiai/rpc'
import { expect, test } from 'vitest'

import { createPeerDouble } from './fixtures/peerDouble.js'

const report: EvictionReport = {
  key: { groupID: 'double-source', incarnation: 1 },
  lifecycleGeneration: 0,
  transition: 'confirmed-switch',
  path: 'replacement',
  fromEpoch: 0,
  toEpoch: 1,
  removal: false,
  evicted: [0],
}

test.each(['disposed', 'fenced'] as const)(
  'peer double refuses source drainage after %s',
  async (reason) => {
    const peer = createPeerDouble()
    expect((await peer.drainSource(report)).kind).toBe('proven')
    if (reason === 'disposed') await peer.dispose()
    else await giveUpAppDrain(peer, 'manual-recovery')
    await expect(peer.drainSource(report)).resolves.toEqual({ kind: 'aborted', reason })
    await peer.dispose()
    await expect(peer.drainSource(report)).resolves.toEqual({ kind: 'aborted', reason: 'disposed' })
  },
)
