import { hubKeyPairFromSeed } from '@kumiai/hub-chain'
import { describe, expect, test, vi } from 'vitest'

import { assertPeerAnchorConfiguration } from '../src/hub-activation.js'
import { createGroupPeer } from '../src/peer.js'
import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import { createFakeCrypto } from './fixtures/fake-crypto.js'
import { chat } from './fixtures/peer.js'

describe('durable peer configuration', () => {
  test('pending records require an MLS commit lane', () => {
    const crypto = createFakeCrypto({
      localDID: 'bob',
      pending: {
        async persistOpened() {},
        async list() {
          return []
        },
        async complete() {},
      },
    })
    expect(() =>
      createGroupPeer({
        logSource: 'loopback:test',
        hub: new DurableFakeHub(),
        crypto,
        localDID: 'bob',
        protocols: { chat },
        handlers: {
          chat: { 'chat/changed': () => {}, 'chat/posted': () => {}, 'chat/echo': () => ({}) },
        },
      }),
    ).toThrow(/pending.*mls/i)
  })
})

test('anchored crypto-only preflight rejects before capture or retention', async () => {
  let captures = 0
  let retains = 0
  let runtimes = 0
  const hub = new DurableFakeHub()
  const calls = [
    vi.spyOn(hub, 'info'),
    vi.spyOn(hub, 'subscribe'),
    vi.spyOn(hub, 'publish'),
    vi.spyOn(hub, 'fetchTopic'),
    vi.spyOn(hub, 'receive'),
  ]
  const crypto = createFakeCrypto({
    hubAnchor: {
      genesisKey: hubKeyPairFromSeed(new Uint8Array(32).fill(7)).publicKey,
      initialControllerKey: null,
    },
  })
  const start = async () => {
    await assertPeerAnchorConfiguration({ crypto })
    captures++
    retains++
    runtimes++
    await hub.info()
  }
  await expect(start()).rejects.toMatchObject({ phase: 'configuration' })
  const hubCalls = calls.reduce((total, call) => total + call.mock.calls.length, 0)
  expect({ captures, retains, runtimes, hubCalls }).toEqual({
    captures: 0,
    retains: 0,
    runtimes: 0,
    hubCalls: 0,
  })
  await expect(
    assertPeerAnchorConfiguration({ crypto: createFakeCrypto() }),
  ).resolves.toBeUndefined()
})
