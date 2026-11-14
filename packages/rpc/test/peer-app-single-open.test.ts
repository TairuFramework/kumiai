import { describe, expect, test, vi } from 'vitest'

import { bindDurableClock } from '../src/durable-clock.js'
import { APP_TOPIC_LABEL, protocolTopic } from '../src/topic.js'
import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import { createDurableTestCrypto, type FakeCrypto } from './fixtures/fake-crypto.js'
import { makeMLSPeer } from './fixtures/peer.js'

const flush = () => new Promise((r) => setTimeout(r, 50))

/**
 * A live app frame is OPENED EXACTLY ONCE.
 *
 * Opening is a CONSUMING operation on a real MLS handle — it spends the frame's own per-message
 * ratchet key — so the same bytes open once and every later open of them fails. A lane with two
 * consumers on one topic must therefore open the frame once and fan the plaintext out, never hand
 * each consumer an `unwrap` of its own.
 *
 * Counted rather than inferred from delivery, because the two consumers race: whichever opens
 * first wins and the frame still reaches a handler, so a scenario test passes either way. Against
 * a fake whose `unwrap` is a pure function it passes even when both of them open it. The count is
 * the only thing that sees the difference, and it is the property that has to hold.
 */
describe('the app lane opens each live frame once', () => {
  test('one published frame costs the receiver exactly one unwrap', async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x51)
    const seen: Array<unknown> = []

    const base = createDurableTestCrypto({ epoch: 1, localDID: 'bob' })
    const opens: Array<number> = []
    if (base.durableClock === undefined) throw new Error('Missing durable clock')
    const counting: FakeCrypto = bindDurableClock(base.durableClock, {
      ...base,
      unwrap: ({ bytes, ...options }) => {
        opens.push(bytes.length)
        return base.unwrap({ bytes, ...options })
      },
    })

    const alice = makeMLSPeer(hub, 'alice', recoverySecret, { members: ['alice', 'bob'], epoch: 1 })
    const bob = makeMLSPeer(hub, 'bob', recoverySecret, {
      members: ['alice', 'bob'],
      epoch: 1,
      crypto: counting,
      handlers: { 'chat/posted': (ctx: { data: unknown }) => void seen.push(ctx.data) },
    })
    const { secret } = await bob.crypto.exportSecret({ label: APP_TOPIC_LABEL })
    const topicID = protocolTopic({ secret, epoch: 1, protocol: 'chat' })
    await vi.waitFor(() => expect(hub.subscriberCount(topicID)).toBe(2), { timeout: 25_000 })

    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'once' } })
    await vi.waitFor(() => expect(seen).toEqual([{ text: 'once' }]), { timeout: 25_000 })
    await flush()

    // Delivered, and the count is what the assertion is about.
    expect(seen).toEqual([{ text: 'once' }])
    expect(opens).toHaveLength(1)

    await alice.peer.dispose()
    await bob.peer.dispose()
  })
})
