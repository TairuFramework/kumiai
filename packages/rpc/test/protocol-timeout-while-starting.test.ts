import type { ProtocolDefinition } from '@enkaku/protocol'
import { FakeHub } from '@kumiai/rpc-testing'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { createGroupPeer, type GroupPeer } from '../src/peer.js'
import { createFakeCrypto } from './fixtures/fake-crypto.js'

const chat = {
  'chat/echo': { type: 'request', param: { type: 'object' }, result: { type: 'string' } },
} as const satisfies ProtocolDefinition
type Protocols = { chat: typeof chat }

const releases: Array<() => void> = []
const peers: Array<GroupPeer<Protocols>> = []

function createStartingPeer() {
  const hub = new FakeHub()
  const crypto = createFakeCrypto({ epoch: 1, localDID: 'alice' })
  const exportSecret = crypto.exportSecret.bind(crypto)
  let start = (): void => {}
  const started = new Promise<void>((resolve) => {
    start = resolve
  })
  releases.push(start)
  crypto.exportSecret = async (...args) => {
    await started
    return exportSecret(...args)
  }
  const peer = createGroupPeer<Protocols>({
    logSource: 'loopback:test',
    hub,
    crypto,
    localDID: 'alice',
    protocols: { chat },
    handlers: { chat: { 'chat/echo': () => 'alice' } } as never,
  })
  peers.push(peer)
  return { hub, peer, start }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 30))

afterEach(async () => {
  vi.useRealTimers()
  for (const release of releases.splice(0)) release()
  await Promise.all(peers.splice(0).map((peer) => peer.dispose()))
})

describe('calls made while the peer starts', () => {
  test('gather ends at its timeout and sends nothing later', async () => {
    const { hub, peer, start } = createStartingPeer()
    const gathered = peer.protocol('chat').gather('chat/echo', { param: {}, timeoutMs: 20 })
    expect(await gathered).toEqual([])
    start()
    await peer.resync()
    await settle()
    expect(hub.published).toEqual([])
  }, 2_000)

  test('request rejects at its timeout and sends nothing later', async () => {
    const { hub, peer, start } = createStartingPeer()
    const requested = peer.protocol('chat').request('chat/echo', { param: {}, timeoutMs: 20 })
    await expect(requested).rejects.toThrow('timed out after 20ms')
    start()
    await peer.resync()
    await settle()
    expect(hub.published).toEqual([])
  }, 2_000)

  test('a signal ends a gather before its timeout', async () => {
    const { peer } = createStartingPeer()
    const controller = new AbortController()
    const gathered = peer.protocol('chat').gather('chat/echo', {
      param: {},
      timeoutMs: 60_000,
      signal: controller.signal,
    })
    controller.abort()
    expect(await gathered).toEqual([])
  }, 2_000)

  test('the time spent starting counts against the timeout', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { hub, peer, start } = createStartingPeer()
    const ended: Array<string> = []
    const surface = peer.protocol('chat')
    void surface
      .gather('chat/echo', { param: {}, timeoutMs: 600 })
      .then((replies) => ended.push(`gather ${replies.length}`))
    void surface
      .request('chat/echo', { param: {}, timeoutMs: 600 })
      .catch((error: Error) => ended.push(error.message))
    await vi.advanceTimersByTimeAsync(400)
    start()
    await vi.waitFor(() => expect(hub.published).toHaveLength(2))
    expect(ended).toEqual([])
    await vi.advanceTimersByTimeAsync(200)
    expect(ended).toEqual(['gather 0', 'Broadcast request "chat/echo" timed out after 600ms'])
  }, 5_000)

  test('a request that ends while its subscription is open is not sent', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { hub, peer, start } = createStartingPeer()
    const subscribe = hub.subscribe.bind(hub)
    let acknowledge = (): void => {}
    const acknowledged = new Promise<void>((resolve) => {
      acknowledge = resolve
    })
    let asked = false
    hub.subscribe = async (params) => {
      asked = true
      await acknowledged
      await subscribe(params)
    }
    const requested = peer.protocol('chat').request('chat/echo', { param: {}, timeoutMs: 600 })
    const timedOut = expect(requested).rejects.toThrow('timed out after 600ms')
    await vi.advanceTimersByTimeAsync(400)
    start()
    await vi.waitFor(() => expect(asked).toBe(true))
    await vi.advanceTimersByTimeAsync(200)
    await timedOut
    acknowledge()
    await vi.advanceTimersByTimeAsync(100)
    expect(hub.published).toEqual([])
  }, 5_000)
})
