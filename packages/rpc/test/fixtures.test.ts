import { FakeHub } from '@kumiai/rpc-testing'
import { fromUTF, toUTF } from '@sozai/codec'
import { describe, expect, test } from 'vitest'

import { APP_TOPIC_LABEL } from '../src/topic.js'
import { createMemoryAppCursorStore } from './fixtures/app-cursor.js'
import { createFakeCrypto, fakeEpochSecret } from './fixtures/fake-crypto.js'

describe('fake crypto', () => {
  test('wrap then unwrap round-trips and recovers the sender', async () => {
    const crypto = createFakeCrypto({ localDID: 'did:key:alice' })
    const plain = fromUTF('hello group')
    const wrapped = await crypto.wrap({ bytes: plain })
    expect(new TextDecoder('utf-8', { fatal: false }).decode(wrapped)).not.toContain('hello group')
    const out = await crypto.unwrap({ bytes: wrapped })
    expect(toUTF(out.payload)).toBe('hello group')
    expect(out.senderDID).toBe('did:key:alice')
  })

  test('exposes epoch and exportSecret, epoch mutable for resync tests', async () => {
    const crypto = createFakeCrypto({ epoch: 1 })
    expect(crypto.epoch()).toBe(1)
    const { secret } = await crypto.exportSecret({ label: APP_TOPIC_LABEL })
    expect(secret).toBeInstanceOf(Uint8Array)
    crypto.setEpoch(2)
    expect(crypto.epoch()).toBe(2)
  })

  test('exportSecret is bound to the epoch: a different epoch is different bytes', async () => {
    const crypto = createFakeCrypto({ epoch: 1 })
    const { secret: atOne } = await crypto.exportSecret({ label: APP_TOPIC_LABEL })
    crypto.setEpoch(2)
    const { secret: atTwo } = await crypto.exportSecret({ label: APP_TOPIC_LABEL })
    expect(atTwo).not.toEqual(atOne)
    expect(
      (await createFakeCrypto({ epoch: 2 }).exportSecret({ label: APP_TOPIC_LABEL })).secret,
    ).toEqual(atTwo)
    expect(fakeEpochSecret({ epoch: 1, label: APP_TOPIC_LABEL })).toEqual(atOne)
  })

  test('an epoch export does not algebraically reveal the next epoch', async () => {
    const atOne = fakeEpochSecret({ epoch: 1, label: APP_TOPIC_LABEL })
    const atTwo = fakeEpochSecret({ epoch: 2, label: APP_TOPIC_LABEL })
    const predicted = atOne.map((byte, index) => byte ^ ((1 + index) & 0xff) ^ ((2 + index) & 0xff))
    expect(atTwo).not.toEqual(predicted)
  })

  test('exportSecret is bound to the label: two labels at the same epoch are different bytes', async () => {
    const crypto = createFakeCrypto({ epoch: 1 })
    const { secret: appSecret } = await crypto.exportSecret({ label: APP_TOPIC_LABEL })
    const { secret: otherSecret } = await crypto.exportSecret({
      label: 'kumiai/fixtures-test/other-label',
    })
    expect(otherSecret).not.toEqual(appSecret)
  })

  test('a frame translated from one epoch to another is refused by tag, not opened, and consumes no generation', async () => {
    const epochAtSeal = 4
    const epochAtVictim = 9
    const sealer = createFakeCrypto({ epoch: epochAtSeal, localDID: 'did:key:alice' })
    const victim = createFakeCrypto({ epoch: epochAtVictim })
    const sealed = await sealer.wrap({ bytes: fromUTF('hello group') })
    const translated = Uint8Array.from(sealed)
    new DataView(translated.buffer).setUint16(0, epochAtVictim, true)
    const delta = (epochAtSeal ^ epochAtVictim) & 0xff
    for (let i = 2; i < translated.length; i++) {
      translated[i] = ((translated[i] as number) ^ delta) & 0xff
    }
    expect(() => victim.unwrap({ bytes: translated })).toThrow(/authentication tag/)
    const legitAtVictim = createFakeCrypto({ epoch: epochAtVictim, localDID: 'did:key:alice' })
    const legit = await legitAtVictim.wrap({ bytes: fromUTF('hello group') })
    const out = await victim.unwrap({ bytes: legit })
    expect(out.senderDID).toBe('did:key:alice')
  })
})

describe('fake crypto reads a frame’s epoch, and refuses to read one out of bytes that are not a frame', () => {
  test('a sealed frame answers with the epoch it was sealed at', async () => {
    const crypto = createFakeCrypto({ epoch: 4, localDID: 'did:key:alice' })
    const sealed = await crypto.wrap({ bytes: fromUTF('hello group') })
    expect(createFakeCrypto({ epoch: 9 }).frameEpoch(sealed)).toBe(4)
  })

  test('bytes that are not a frame answer null, however their leading bytes read', () => {
    const crypto = createFakeCrypto({ epoch: 1 })
    expect(crypto.frameEpoch(new Uint8Array([0x03]))).toBeNull()
    expect(crypto.frameEpoch(new Uint8Array([0x03, 0x00, 0xff, 0xff, 0xff, 0xff]))).toBeNull()
  })
})

describe('the durable app-cursor double refuses what the real store must', () => {
  test('a position older than the one it holds is refused', async () => {
    const store = createMemoryAppCursorStore()
    await store.save({ source: 'loopback:test', topicID: 't', position: '000000000005' })
    await expect(
      store.save({ source: 'loopback:test', topicID: 't', position: '000000000004' }),
    ).rejects.toThrow(/may not move back/)
    expect(store.stored('t')).toBe('000000000005')
    expect(store.history('t')).toEqual(['000000000005'])
    await store.save({ source: 'loopback:test', topicID: 't', position: '000000000005' })
    await store.save({ source: 'loopback:test', topicID: 't', position: '000000000006' })
    expect(store.stored('t')).toBe('000000000006')
  })
})

describe('fake hub', () => {
  test('delivers published payloads to topic subscribers, excluding the sender', async () => {
    const hub = new FakeHub()
    const received: Array<string> = []
    hub.subscribe({ subscriberDID: 'bob', topicID: 'topic:1' })
    void (async () => {
      for await (const msg of hub.receive({ subscriberDID: 'bob' }))
        received.push(toUTF(msg.payload))
    })()
    await hub.publish({ senderDID: 'alice', topicID: 'topic:1', payload: fromUTF('hi') })
    await new Promise((r) => setTimeout(r, 10))
    expect(received).toEqual(['hi'])
  })

  test('does not deliver to the sender even if subscribed', async () => {
    const hub = new FakeHub()
    const received: Array<string> = []
    hub.subscribe({ subscriberDID: 'alice', topicID: 'topic:1' })
    void (async () => {
      for await (const msg of hub.receive({ subscriberDID: 'alice' }))
        received.push(toUTF(msg.payload))
    })()
    await hub.publish({ senderDID: 'alice', topicID: 'topic:1', payload: fromUTF('hi') })
    await new Promise((r) => setTimeout(r, 10))
    expect(received).toEqual([])
  })

  test('subscriberCount reflects subscribe/unsubscribe', () => {
    const hub = new FakeHub()
    expect(hub.subscriberCount('t')).toBe(0)
    hub.subscribe({ subscriberDID: 'a', topicID: 't' })
    hub.subscribe({ subscriberDID: 'b', topicID: 't' })
    expect(hub.subscriberCount('t')).toBe(2)
    hub.unsubscribe({ subscriberDID: 'a', topicID: 't' })
    expect(hub.subscriberCount('t')).toBe(1)
  })
})

test('memory recovery retains verdict keys after GroupInfo until their bounded lifetime expires', async () => {
  const { vi } = await import('vitest')
  const { createMemoryGroupMLS } = await import('./fixtures/memory-group-mls.js')
  const clock = vi.spyOn(Date, 'now').mockReturnValue(150_000)
  try {
    const members = ['did:key:alice', 'did:key:bob']
    const alice = createMemoryGroupMLS({ localDID: members[0], members })
    const bob = createMemoryGroupMLS({ localDID: members[1], members })
    const request = await bob.createRecoveryRequest({ purpose: 'rejoin', requestID: 'expiry' })
    const pending = await bob.applyRecovery({
      sealed: await alice.sealGroupInfo(request),
      requestID: 'expiry',
    })
    expect(pending).not.toBeNull()
    const sealed = await alice.sealRecoveryVerdict({
      request,
      verdict: {
        groupID: 'memory-group',
        requestID: 'expiry',
        position: 'position',
        commitDigest: 'digest',
        verdict: 'superseded',
      },
    })
    expect(await bob.openRecoveryVerdict({ sealed, requestID: 'expiry' })).not.toBeNull()
    expect(await bob.openRecoveryVerdict({ sealed, requestID: 'expiry' })).not.toBeNull()
    clock.mockReturnValue(270_000)
    expect(await bob.openRecoveryVerdict({ sealed, requestID: 'expiry' })).toBeNull()
  } finally {
    clock.mockRestore()
  }
})
