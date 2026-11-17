import { defer } from '@sozai/async'
import { expect, test, vi } from 'vitest'

import type { GroupMLS } from '../src/crypto.js'
import { GroupQuiescedError } from '../src/errors.js'
import { publishCommit } from './fixtures/commits.js'
import { FakeHub } from './fixtures/fake-hub.js'
import { memoryAuthenticator } from './fixtures/memory-group-mls.js'
import { makeMLSPeer } from './fixtures/peer.js'

test.each(['header', 'process'] as const)(
  'the peer commit walk parks on quiesced %s and resumes only after lease release',
  async (phase) => {
    const hub = new FakeHub()
    const secret = new Uint8Array(32).fill(97)
    const onStrand = vi.fn()
    const bob = makeMLSPeer(hub, 'bob', secret, { members: ['alice', 'bob'], epoch: 1, onStrand })
    const released = defer<void>()
    const refused = defer<void>()
    let quiescing = false
    let refusals = 0
    const key = bob.control.key
    const port: GroupMLS = bob.mls
    port.quiesceSource = async (transition) => {
      quiescing = true
      return {
        key,
        transition,
        owner: {},
        release() {
          quiescing = false
          released.resolve()
        },
      }
    }
    try {
      await bob.peer.replay()
      const header = bob.mls.readCommitHeader.bind(bob.mls)
      const process = bob.mls.processCommit.bind(bob.mls)
      const refuse = () => {
        refusals++
        refused.resolve()
        throw new GroupQuiescedError('Source quiesced', { key, released: released.promise })
      }
      if (phase === 'header')
        vi.spyOn(bob.mls, 'readCommitHeader').mockImplementation((...args) =>
          quiescing ? Promise.reject(refuse()) : header(...args),
        )
      else
        vi.spyOn(bob.mls, 'processCommit').mockImplementation((...args) =>
          quiescing ? Promise.reject(refuse()) : process(...args),
        )
      const lease = await port.quiesceSource('inbound-commit')
      await publishCommit({
        hub,
        senderDID: 'alice',
        recoverySecret: secret,
        epoch: 1,
        authenticator: memoryAuthenticator(bob.mls),
      })
      await refused.promise
      await expect(bob.peer.replay()).resolves.toBeDefined()
      const before = refusals
      await bob.peer.replay()
      await bob.peer.replay()
      expect(refusals).toBe(before)
      expect(bob.mls.epoch()).toBe(1)
      expect(onStrand).not.toHaveBeenCalled()
      lease.release()
      await vi.waitFor(() => expect(bob.mls.epoch()).toBe(2), { timeout: 2500 })
      expect(refusals).toBe(before)
      expect(onStrand).not.toHaveBeenCalled()
    } finally {
      quiescing = false
      released.resolve()
      await bob.peer.dispose()
      await bob.peer.drained()
      vi.restoreAllMocks()
    }
  },
)
