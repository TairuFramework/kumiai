import { expect, test, vi } from 'vitest'

import type { EvictionReport } from '../src/admission.js'
import { publishCommit } from './fixtures/commits.js'
import { FakeHub } from './fixtures/fake-hub.js'
import { memoryAuthenticator } from './fixtures/memory-group-mls.js'
import { makeMLSPeer } from './fixtures/peer.js'

test('received drain prerequisite keeps the occurrence and clears tentative anchor state', async () => {
  const secret = new Uint8Array(32).fill(74)
  const hub = new FakeHub()
  const member = makeMLSPeer(hub, 'alice', secret, { members: ['alice', 'bob'] })
  try {
    await member.peer.replay()
    const before = await member.control.load()
    const report: EvictionReport = {
      key: member.control.key,
      lifecycleGeneration: 0,
      transition: 'received-eviction',
      path: 'received',
      fromEpoch: 1,
      toEpoch: 2,
      removal: false,
      evicted: [0],
    }
    const process = vi.spyOn(member.mls, 'processCommit').mockResolvedValueOnce({
      applied: false,
      advanced: false,
      prerequisite: { kind: 'app-drain', report },
    })
    await publishCommit({
      authenticator: memoryAuthenticator(member.mls),
      hub,
      senderDID: 'alice',
      committerDID: 'bob',
      recoverySecret: secret,
      epoch: 1,
    })
    await member.controlWalk.walkCommits()
    expect(process).toHaveBeenCalledTimes(1)
    expect(await member.control.load()).toEqual(before)
    expect(member.mls.epoch()).toBe(1)
    expect((await member.anchorStore.load())?.pending).toBeUndefined()
  } finally {
    await member.peer.dispose()
    await member.peer.drained()
    vi.restoreAllMocks()
  }
})
