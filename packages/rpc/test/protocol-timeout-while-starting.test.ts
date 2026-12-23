import type { ProtocolDefinition } from '@enkaku/protocol'
import { FakeHub } from '@kumiai/rpc-testing'
import { afterEach, describe, expect, test } from 'vitest'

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
  for (const release of releases.splice(0)) release()
  await Promise.all(peers.splice(0).map((peer) => peer.dispose()))
})

describe('calls made while the peer starts', () => {
  test('gather ends at its timeout and sends nothing later', async () => {
    const { hub, peer, start } = createStartingPeer()
    const gathered = peer.protocol('chat').gather('chat/echo', { param: {}, timeoutMs: 20 })
    expect(await gathered).toEqual([])
    start()
    await settle()
    expect(hub.published).toEqual([])
  }, 2_000)

  test('request rejects at its timeout and sends nothing later', async () => {
    const { hub, peer, start } = createStartingPeer()
    const requested = peer.protocol('chat').request('chat/echo', { param: {}, timeoutMs: 20 })
    await expect(requested).rejects.toThrow('timed out after 20ms')
    start()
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
    const { hub, peer, start } = createStartingPeer()
    const began = performance.now()
    const gathered = peer.protocol('chat').gather('chat/echo', { param: {}, timeoutMs: 600 })
    await new Promise((resolve) => setTimeout(resolve, 400))
    start()
    expect(await gathered).toEqual([])
    expect(hub.published).toHaveLength(1)
    expect(performance.now() - began).toBeLessThan(950)
  }, 5_000)
})
