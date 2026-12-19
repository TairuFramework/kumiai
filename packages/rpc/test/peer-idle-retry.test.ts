import { FakeHub } from '@kumiai/rpc-testing'
import { afterEach, describe, expect, test, vi } from 'vitest'

import type { PendingAppFrame } from '../src/crypto.js'
import { commitTopic } from '../src/topic.js'
import { publishCommit } from './fixtures/commits.js'
import { createFakeCrypto } from './fixtures/fake-crypto.js'
import { makeMLSPeer, type TestPeer } from './fixtures/peer.js'

const recoverySecret = new Uint8Array(32).fill(0xb7)
const peers: Array<TestPeer> = []

afterEach(async () => {
  vi.useRealTimers()
  for (const member of peers.splice(0)) await member.peer.dispose()
  vi.restoreAllMocks()
})

function pendingFrames() {
  const records = new Map<string, PendingAppFrame>()
  return {
    persistOpened: async (_state: Uint8Array, record: PendingAppFrame) => {
      records.set(record.frame.id, record)
    },
    list: async () => [...records.values()],
    complete: async (id: string) => {
      records.delete(id)
    },
  }
}

async function idleFixture({ durable = false }: { durable?: boolean } = {}) {
  const hub = new FakeHub()
  const bob = makeMLSPeer({
    hub,
    localDID: 'bob',
    recoverySecret,
    options: {
      crypto: createFakeCrypto({
        epoch: 1,
        localDID: 'bob',
        ...(durable ? { pending: pendingFrames() } : {}),
      }),
    },
  })
  peers.push(bob)
  await bob.peer.resync()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const processCommit = bob.mls.processCommit.bind(bob.mls)
  let before: () => Promise<void> = async () => {}
  const applies = vi.spyOn(bob.mls, 'processCommit').mockImplementation(async (params) => {
    await before()
    return await processCommit(params)
  })
  const commitTopicID = commitTopic(recoverySecret)
  const fetchTopic = vi.spyOn(hub, 'fetchTopic')
  return {
    hub,
    bob,
    applies,
    walks: () =>
      fetchTopic.mock.calls.filter(([params]) => params.topicID === commitTopicID).length,
    onApply: (callback: () => Promise<void>) => {
      before = callback
    },
    send: async (epoch: number) => {
      await publishCommit({ hub, senderDID: 'alice', recoverySecret, epoch })
      await vi.advanceTimersByTimeAsync(0)
    },
  }
}

const unavailable = async (): Promise<void> => {
  throw new Error('store unavailable')
}

describe.each([false, true])('a group without further traffic (durable delivery %s)', (durable) => {
  test('retries a commit that failed to apply, then stops', async () => {
    const f = await idleFixture({ durable })
    f.onApply(unavailable)
    await f.send(1)
    expect(f.applies).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(f.applies.mock.calls.length).toBeGreaterThan(3)
    expect(f.applies.mock.calls.length).toBeLessThan(10)
    f.onApply(async () => {})
    await vi.advanceTimersByTimeAsync(60_000)
    expect(f.bob.mls.epoch()).toBe(2)
    const walks = f.walks()
    await vi.advanceTimersByTimeAsync(300_000)
    expect(f.walks()).toBe(walks)
    expect(vi.getTimerCount()).toBe(0)
  })

  test('dispose cancels the retry', async () => {
    const f = await idleFixture({ durable })
    f.onApply(unavailable)
    await f.send(1)
    await f.bob.peer.dispose()
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(300_000)
    expect(f.applies).toHaveBeenCalledTimes(1)
  })
})
