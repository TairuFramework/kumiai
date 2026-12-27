import type { ProtocolSurface } from '@kumiai/rpc'
import { afterEach, expect, test, vi } from 'vitest'

import { createGroupPresence } from '../src/group-members.js'
import { nextPresenceClock } from '../src/presence-clock.js'
import type { presenceProtocol } from '../src/presence-protocol.js'

const own = 'did:example:own'
const other = 'did:example:other'
afterEach(() => vi.useRealTimers())
function setup() {
  vi.useFakeTimers()
  const stored = vi.fn(async (): Promise<'stored' | 'known' | 'refused'> => 'stored')
  const surface: ProtocolSurface<typeof presenceProtocol> = {
    gather: async () => [],
    dispatch: async () => {},
    request: async () => ({}),
    to: async () => {
      throw new Error('Unused')
    },
  }
  let members = [own, other]
  let membersBlocked = false
  let activating = false
  const stopped = new AbortController()
  let wait: Promise<never> | undefined
  const run = async <T>(
    fn: (value: ProtocolSurface<typeof presenceProtocol>) => Promise<T>,
  ): Promise<T> => {
    if (wait != null) return wait
    return fn(surface)
  }
  const api = createGroupPresence({
    groupID: 'group',
    did: own,
    local: () => false,
    members: async () => (membersBlocked ? new Promise<never>(() => {}) : members),
    signal: () => stopped.signal,
    activating: () => activating,
    now: Date.now,
    run,
    records: {
      store: stored,
      list: async () => [],
      prune: async () => {},
      markAnnounced: async () => {},
      announced: async () => null,
      announcedClock: async () => null,
    },
  })
  return {
    api,
    block: (value: Promise<never>) => {
      wait = value
    },
    stored,
    stopped,
    surface,
    activating: (value: boolean) => {
      activating = value
    },
    remove: () => {
      members = [own]
    },
    blockMembers: () => {
      membersBlocked = true
    },
  }
}

test('one deadline covers waiting for the peer', async () => {
  const f = setup()
  const release = Promise.withResolvers<never>()
  f.block(release.promise)
  const result = f.api.query({ timeoutMs: 100 })
  await vi.advanceTimersByTimeAsync(100)
  expect(await result).toEqual([])
  release.reject(new Error('Stopped'))
})

test('a query that meets a short activation gap asks once the gap ends', async () => {
  const f = setup()
  const gather = vi.spyOn(f.surface, 'gather')
  f.activating(true)
  const result = f.api.query({ timeoutMs: 3000 })
  await vi.advanceTimersByTimeAsync(300)
  expect(gather).not.toHaveBeenCalled()
  f.activating(false)
  await vi.advanceTimersByTimeAsync(50)
  expect(gather).toHaveBeenCalledOnce()
  expect(await result).toEqual([])
})

test('a query in a longer activation gap still gets the refusal of the peer', async () => {
  const f = setup()
  f.surface.gather = async () => {
    throw new Error('Not active')
  }
  f.activating(true)
  const result = expect(f.api.query({ timeoutMs: 3000 })).rejects.toThrow('Not active')
  await vi.advanceTimersByTimeAsync(1100)
  await result
  expect(vi.getTimerCount()).toBe(0)
})

test('the deadline and a stop end a query in an activation gap', async () => {
  const f = setup()
  const gather = vi.spyOn(f.surface, 'gather')
  f.activating(true)
  const expired = f.api.query({ timeoutMs: 100 })
  await vi.advanceTimersByTimeAsync(100)
  expect(await expired).toEqual([])
  const stopped = f.api.query({ timeoutMs: 3000 })
  await vi.advanceTimersByTimeAsync(100)
  f.stopped.abort()
  expect(await stopped).toEqual([])
  expect(gather).not.toHaveBeenCalled()
  expect(vi.getTimerCount()).toBe(0)
})

test('valid answers abort early but await storage and filter final membership', async () => {
  const f = setup()
  const release = Promise.withResolvers<'stored'>()
  f.stored.mockImplementationOnce(() => release.promise)
  f.surface.gather = async (_procedure, ...args) => {
    const config = args[0]
    config?.onReply?.({
      senderDID: other,
      value: {
        profile: { label: 'other', availability: 'mobile', capabilities: [] },
        clock: nextPresenceClock({ did: other, stored: null, now: Date.now() }),
      },
    })
    expect(config?.signal?.aborted).toBe(true)
    return []
  }
  let finished = false
  const result = f.api.query().then((rows) => {
    finished = true
    return rows
  })
  await vi.advanceTimersByTimeAsync(0)
  expect(finished).toBe(false)
  f.remove()
  release.resolve('stored')
  expect(await result).toEqual([])
})

test('invalid replies neither satisfy completion nor enter storage', async () => {
  const f = setup()
  f.surface.gather = async (_procedure, ...args) => {
    const config = args[0]
    for (const value of [{}, { profile: {}, clock: 'bad' }])
      config?.onReply?.({ senderDID: other, value })
    expect(config?.signal?.aborted).toBe(false)
    return []
  }
  expect(await f.api.query()).toEqual([])
  expect(f.stored).not.toHaveBeenCalled()
})

for (const timeoutMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 30_001])
  test(`invalid query deadline ${timeoutMs} is refused`, async () => {
    await expect(setup().api.query({ timeoutMs })).rejects.toThrow('timeout')
  })

for (const outcome of ['known', 'refused', 'error'] as const) {
  test(`query handles ${outcome} storage outcomes`, async () => {
    const f = setup()
    if (outcome === 'error') f.stored.mockRejectedValueOnce(new Error('Unavailable'))
    else f.stored.mockResolvedValueOnce(outcome)
    f.surface.gather = async (_procedure, ...args) => {
      args[0]?.onReply?.({
        senderDID: other,
        value: {
          profile: { label: 'other', availability: 'mobile', capabilities: [] },
          clock: nextPresenceClock({ did: other, stored: null, now: Date.now() }),
        },
      })
      return []
    }
    expect(await f.api.query()).toHaveLength(outcome === 'refused' ? 0 : 1)
  })
}

test('caller and group cancellation end waiting and an empty roster does not start gathering', async () => {
  const f = setup()
  const release = Promise.withResolvers<never>()
  f.block(release.promise)
  const caller = new AbortController()
  const query = f.api.query({ signal: caller.signal })
  caller.abort()
  expect(await query).toEqual([])
  const again = f.api.query()
  f.stopped.abort()
  expect(await again).toEqual([])
  const empty = setup()
  empty.remove()
  empty.surface.gather = async () => {
    throw new Error('Unexpected gathering')
  }
  expect(await empty.api.query()).toEqual([])
  release.reject(new Error('Stopped'))
})

test.each(['answers', 'members'] as const)(
  'a query ends when storage of %s never answers',
  async (stuck) => {
    const f = setup()
    if (stuck === 'answers') f.stored.mockImplementationOnce(() => new Promise(() => {}))
    f.surface.gather = async (_procedure, ...args) => {
      args[0]?.onReply?.({
        senderDID: other,
        value: {
          profile: { label: 'other', availability: 'mobile', capabilities: [] },
          clock: nextPresenceClock({ did: other, stored: null, now: Date.now() }),
        },
      })
      if (stuck === 'members') f.blockMembers()
      return []
    }
    const result = f.api.query({ timeoutMs: 100 })
    await vi.advanceTimersByTimeAsync(1100)
    expect(await result).toHaveLength(stuck === 'answers' ? 1 : 0)
  },
)

test('a query reports a failure that is not an abort', async () => {
  const f = setup()
  f.surface.gather = async () => {
    throw new Error('Broken')
  }
  await expect(f.api.query()).rejects.toThrow('Broken')
})
