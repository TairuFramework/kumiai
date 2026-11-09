import { fromUTF, toUTF } from '@sozai/codec'
import { describe, expect, test } from 'vitest'

import { APP_TOPIC_LABEL } from '../src/topic.js'
import { createMemoryAppCursorStore } from './fixtures/app-cursor.js'
import { createFakeCrypto, fakeEpochSecret } from './fixtures/fake-crypto.js'
import { FakeHub } from './fixtures/fake-hub.js'

describe('fake crypto', () => {
  test('wrap then unwrap round-trips and recovers the sender', async () => {
    const crypto = createFakeCrypto({ localDID: 'did:key:alice' })
    const plain = fromUTF('hello group')
    const wrapped = await crypto.wrap({ bytes: plain })
    // Lenient decode (never throws): the sealed frame now carries a keyed tag, which is
    // high-entropy bytes and not guaranteed to be valid UTF-8 — `toUTF`'s strict decode would
    // throw on it. What this asserts is unchanged: the sealed bytes are not readable plaintext.
    expect(new TextDecoder('utf-8', { fatal: false }).decode(wrapped)).not.toContain('hello group')
    // `unwrap` returns `GroupUnwrapResult` directly — `senderDID` is REQUIRED, so no
    // Uint8Array-shortcut normalization is needed here anymore.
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
    // The property the port contract asks for and the app-lane topic rests on. A fake exporting a
    // fixed value would be a lifelong secret plus a guessable epoch number — the one thing a
    // topic derivation must not be, and it would look identical to a correct one from here.
    expect(atTwo).not.toEqual(atOne)
    // Every member is the same function of the epoch, so members AT an epoch agree — and one
    // stuck behind does not follow.
    expect(
      (await createFakeCrypto({ epoch: 2 }).exportSecret({ label: APP_TOPIC_LABEL })).secret,
    ).toEqual(atTwo)
    expect(fakeEpochSecret(1, APP_TOPIC_LABEL)).toEqual(atOne)
  })

  test('an epoch export does not algebraically reveal the next epoch', async () => {
    const atOne = fakeEpochSecret(1, APP_TOPIC_LABEL)
    const atTwo = fakeEpochSecret(2, APP_TOPIC_LABEL)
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

  /**
   * FAKE-SPECIFIC, not impl-agnostic: the transform below exploits the XOR keystream's own
   * algebra (`K_E XOR K_E2 = E XOR E2`, low byte), so it has no analogue against a real AEAD and
   * cannot be a `rpc-conformance` clause. It targets the axis the shared last-byte tamper clause
   * does not reach: the tag must bind the EPOCH, not just the body. Before it did, an attacker
   * holding one valid frame could rewrite its cleartext epoch prefix to a victim's epoch and XOR
   * the remainder by the epoch delta, and the frame re-opened for the victim with its ORIGINAL
   * body and ORIGINAL — still-valid — tag: a keyless cross-epoch replay that consumes the
   * victim's ratchet generation for a frame nobody sealed at that epoch.
   */
  test('a frame translated from one epoch to another is refused by tag, not opened, and consumes no generation', async () => {
    const epochAtSeal = 4
    const epochAtVictim = 9
    // Same default key/secret (members share both by default), different epochs.
    const sealer = createFakeCrypto({ epoch: epochAtSeal, localDID: 'did:key:alice' })
    const victim = createFakeCrypto({ epoch: epochAtVictim })
    const sealed = await sealer.wrap({ bytes: fromUTF('hello group') })
    // The attacker's transform: rewrite the cleartext epoch prefix to the victim's epoch, then
    // XOR every byte AFTER it by the epoch delta — undoing exactly the keystream shift between
    // the two epochs' XOR keys, so the body and its (unbound) tag would de-XOR unchanged.
    const translated = Uint8Array.from(sealed)
    new DataView(translated.buffer).setUint16(0, epochAtVictim, true)
    const delta = (epochAtSeal ^ epochAtVictim) & 0xff
    for (let i = 2; i < translated.length; i++) {
      translated[i] = ((translated[i] as number) ^ delta) & 0xff
    }
    // Refused by the tag — NOT by the epoch-mismatch branch, which the rewritten prefix already
    // satisfies (`sealedAt === victim.epoch()`), so reaching this throw proves the tag is what
    // caught it. `unwrap` throws synchronously here, so this is `.toThrow`, not `.rejects`.
    expect(() => victim.unwrap({ bytes: translated })).toThrow(/authentication tag/)
    // And the refusal must not have cost the victim's ratchet: a frame genuinely sealed at the
    // victim's own epoch, same sender, same generation, still opens afterwards.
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
    // Asked by a member at a DIFFERENT epoch, which is the only interesting case: the answer is
    // read from the frame's cleartext, so it does not need the key that opens it.
    expect(createFakeCrypto({ epoch: 9 }).frameEpoch(sealed)).toBe(4)
  })

  test('bytes that are not a frame answer null, however their leading bytes read', () => {
    const crypto = createFakeCrypto({ epoch: 1 })
    expect(crypto.frameEpoch(new Uint8Array([0x03]))).toBeNull()
    // Two bytes that read as a perfectly plausible epoch, and nothing behind them that could be
    // a sender: `null` is the port's answer, and the epoch it would otherwise invent is a claim
    // no publisher made — one the drain would honour by holding its cursor behind it.
    expect(crypto.frameEpoch(new Uint8Array([0x03, 0x00, 0xff, 0xff, 0xff, 0xff]))).toBeNull()
  })
})

describe('the durable app-cursor double refuses what the real store must', () => {
  test('a position older than the one it holds is refused', async () => {
    const store = createMemoryAppCursorStore()
    await store.save({ topicID: 't', position: '000000000005' })
    await expect(store.save({ topicID: 't', position: '000000000004' })).rejects.toThrow(
      /may not move back/,
    )
    // Refused, not silently ignored, and nothing was written: the guard exists so that a peer
    // that regressed its advance rule cannot leave a store that looks correct.
    expect(store.stored('t')).toBe('000000000005')
    expect(store.history('t')).toEqual(['000000000005'])
    // Forward, and standing still, are both fine.
    await store.save({ topicID: 't', position: '000000000005' })
    await store.save({ topicID: 't', position: '000000000006' })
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

test('memory recovery uses the explicit verdict key across elapsed request deadlines', async () => {
  const { vi } = await import('vitest')
  const { createMemoryGroupMLS } = await import('./fixtures/memory-group-mls.js')
  const clock = vi.spyOn(Date, 'now').mockReturnValue(150_000)
  try {
    const members = ['did:key:alice', 'did:key:bob']
    const alice = createMemoryGroupMLS({ localDID: members[0], members })
    const bob = createMemoryGroupMLS({ localDID: members[1], members })
    const { request, requestKey } = await bob.createRecoveryRequest({ requestID: 'expiry' })
    const pending = await bob.applyRecovery({
      sealed: await alice.sealGroupInfo(request),
      requestID: 'expiry',
      requestKey,
    })
    expect(pending).not.toBeNull()
    const sealed = await alice.sealRecoveryVerdict({
      request,
      verdict: {
        groupID: 'memory-group',
        requestID: 'expiry',
        verdict: 'superseded',
        position: 'position',
        commitDigest: 'digest',
      },
    })
    expect(
      await bob.openRecoveryVerdict({ sealed, requestID: 'expiry', requestKey }),
    ).not.toBeNull()
    expect(
      await bob.openRecoveryVerdict({ sealed, requestID: 'expiry', requestKey }),
    ).not.toBeNull()
    clock.mockReturnValue(270_000)
    expect(
      await bob.openRecoveryVerdict({ sealed, requestID: 'expiry', requestKey }),
    ).not.toBeNull()
    expect(
      await bob.openRecoveryVerdict({
        sealed,
        requestID: 'expiry',
        requestKey: new Uint8Array(32),
      }),
    ).toBeNull()
  } finally {
    clock.mockRestore()
  }
})
