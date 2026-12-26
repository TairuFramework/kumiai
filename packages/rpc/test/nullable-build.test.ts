import { HeadMismatchError } from '@kumiai/hub-protocol'
import { FakeHub } from '@kumiai/rpc-testing'
import { expect, test, vi } from 'vitest'

import { commitTopic } from '../src/topic.js'
import { publishCommit } from './fixtures/commits.js'
import { buildLedgerCommit, makeMLSPeer } from './fixtures/peer.js'
import { storeCommit } from './fixtures/stored-commit.js'

test.each([false, true])(
  'a null build stores and publishes nothing after a race: %s',
  async (race) => {
    const hub = new FakeHub()
    const secret = new Uint8Array(32).fill(71)
    const publish = vi.spyOn(hub, 'publish')
    const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret: secret })
    const discard = vi.fn()
    const build = buildLedgerCommit({ member: alice, tokens: ['entry'] })
    let attempts = 0
    if (race) publish.mockRejectedValueOnce(new HeadMismatchError())
    try {
      await expect(
        alice.peer.commit({
          build: async () => {
            if (++attempts > 1 || !race) return null
            return { ...(await build()), onDiscarded: discard }
          },
        }),
      ).resolves.toEqual({})
      expect(attempts).toBe(race ? 2 : 1)
      expect(alice.journal.puts()).toBe(race ? 1 : 0)
      expect(discard).toHaveBeenCalledTimes(race ? 1 : 0)
      expect(alice.journal.slot()).toBeNull()
      expect(hub.published.filter((frame) => frame.topicID === commitTopic(secret))).toEqual([])
    } finally {
      await alice.peer.dispose()
    }
  },
)

test('a null build returns the earlier journal loss', async () => {
  const f = await storeCommit()
  await publishCommit({
    hub: f.hub,
    senderDID: 'zoe',
    recoverySecret: f.recoverySecret,
    epoch: f.entry.epoch,
  })
  const alice = f.restart()
  const puts = f.journal.puts()
  const result = await alice.peer.commit({ build: async () => null })
  expect(result.lost).toEqual({ kind: 'ledger', tokens: f.entry.bodies, journal: f.entry.journal })
  expect(f.journal.puts()).toBe(puts)
})
