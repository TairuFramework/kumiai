import { encodeEventFrame } from '@kumiai/broadcast'
import { drainUntil, FakeHub } from '@kumiai/rpc-testing'
import { afterEach, expect, test, vi } from 'vitest'

import type { PendingAppFrame } from '../src/crypto.js'
import { APP_TOPIC_LABEL, protocolTopic } from '../src/topic.js'
import { createFakeCrypto, fakeEpochSecret } from './fixtures/fake-crypto.js'
import { makeMLSPeer } from './fixtures/peer.js'

afterEach(() => vi.useRealTimers())

test.each([
  [-1, 0, false],
  [-2, -1, false],
  [-1, 0, true],
] as const)(
  'detached frames precede the next segment (%s, %s, stalled: %s)',
  async (oldSegment, newSegment, stalled) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const records = new Map<string, PendingAppFrame>()
    const position = '!detached:["hub:a","5"]'
    for (const [id, segment, framePosition] of [
      ['old', oldSegment, position],
      ['new', newSegment, '5'],
    ] as const) {
      records.set(id, {
        frame: { id, topicID: 'same-topic', protocol: 'chat', segment, position: framePosition },
        payload: encodeEventFrame({ prc: 'chat/posted', data: { id } }),
        senderDID: 'alice',
      })
    }
    const seen: Array<string> = []
    const completed: Array<string> = []
    const release = Promise.withResolvers<void>()
    const crypto = createFakeCrypto({
      epoch: 1,
      localDID: 'bob',
      pending: {
        list: async () => [...records.values()].reverse(),
        persistOpened: async (_state, record) => {
          records.set(record.frame.id, record)
        },
        complete: async (id) => {
          completed.push(id)
          records.delete(id)
        },
      },
    })
    const bob = makeMLSPeer({
      hub: new FakeHub(),
      localDID: 'bob',
      recoverySecret: new Uint8Array(32).fill(52),
      options: {
        crypto,
        handlers: {
          'chat/posted': async ({ data }: { data: { id: string } }) => {
            seen.push(data.id)
            if (stalled && data.id === 'old') await release.promise
          },
        },
      },
    })
    try {
      await drainUntil({ done: () => seen.length > 0, description: 'first detached delivery' })
      if (stalled) {
        expect(seen).toEqual(['old'])
        expect(completed).toEqual([])
        release.resolve()
      }
      await drainUntil({ done: () => completed.length === 2, description: 'both frames completed' })
      expect(seen).toEqual(['old', 'new'])
      expect(completed).toEqual(['old', 'new'])
      expect(records.size).toBe(0)
    } finally {
      release.resolve()
      await bob.peer.dispose()
    }
  },
)

test('a detached position stays separate from a newly received frame at its old position', async () => {
  const hub = new FakeHub()
  const recoverySecret = new Uint8Array(32).fill(53)
  const topicID = protocolTopic({
    secret: fakeEpochSecret({ epoch: 1, label: APP_TOPIC_LABEL }),
    epoch: 1,
    protocol: 'chat',
  })
  for (let index = 0; index < 4; index++)
    await hub.publish({ senderDID: 'alice', topicID, payload: new Uint8Array(), retain: 'log' })
  const records = new Map<string, PendingAppFrame>([
    [
      'detached',
      {
        frame: {
          id: 'detached',
          topicID,
          protocol: 'chat',
          segment: -1,
          position: '!detached:["hub:a","5"]',
        },
        payload: encodeEventFrame({ prc: 'chat/posted', data: { id: 'old' } }),
        senderDID: 'alice',
      },
    ],
  ])
  const seen: Array<string> = []
  const completed: Array<string> = []
  const release = Promise.withResolvers<void>()
  const bob = makeMLSPeer({
    hub,
    localDID: 'bob',
    recoverySecret,
    options: {
      crypto: createFakeCrypto({
        epoch: 1,
        localDID: 'bob',
        pending: {
          list: async () => [...records.values()],
          persistOpened: async (_state, record) => {
            records.set(record.frame.id, record)
          },
          complete: async (id) => {
            completed.push(id)
            records.delete(id)
          },
        },
      }),
      handlers: {
        'chat/posted': async ({ data }: { data: { id: string } }) => {
          seen.push(data.id)
          if (data.id === 'old') await release.promise
        },
      },
    },
  })
  const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret })
  try {
    await waitUntil({ done: () => seen.length === 1, description: 'detached handler started' })
    const dispatched = alice.peer.protocol('chat').dispatch('chat/posted', { data: { id: 'new' } })
    await waitUntil({
      done: () => records.size === 2,
      description: 'new frame persisted separately',
    })
    expect([...records.values()].map(({ frame }) => frame.position)).toEqual([
      '!detached:["hub:a","5"]',
      '000000000005',
    ])
    expect(seen).toEqual(['old'])
    release.resolve()
    await waitUntil({
      done: () => completed.length === 2,
      description: 'both distinct frames completed',
    })
    await dispatched
    expect(seen).toEqual(['old', 'new'])
    expect(completed[0]).toBe('detached')
    expect(completed[1]).not.toBe('detached')
  } finally {
    release.resolve()
    await alice.peer.dispose()
    await bob.peer.dispose()
  }
})

async function waitUntil({
  done,
  description,
}: {
  done: () => boolean
  description: string
}): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (done()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(description)
}
