/**
 * Conformance suite for the `HubStore` contract.
 *
 * Hosts implementing `HubStore` run this against their own store:
 *
 * ```ts
 * import { testHubStoreConformance } from '@kumiai/hub-conformance'
 *
 * testHubStoreConformance({ createStore: () => new SQLHubStore(freshDatabase()) })
 * ```
 *
 * `createStore` MUST return a fresh empty store per case, configured with default retention zero,
 * so `purge({ olderThan: 0 })` can empty a topic whose only subscriber holds the default. (A
 * non-zero default floors the age bound and the purge-empties clauses never fire.)
 *
 * Every clause exists because a plausible implementation gets it wrong. Three are load-bearing: a
 * store treating `retain` as a no-op passes all but "the retention class governs deletion"; one
 * deriving all retention from delivery passes all but "publish with no subscribers is retained";
 * one hanging the idempotency key off the message row passes all but "the dedup record outlives
 * the log".
 *
 * **Trim** is driven through `trim({ topicID, before })`. Depth-vs-age policy is the host's; the
 * suite asserts only trim's invariant: it moves `oldest`, never touches `head`, never removes a
 * `publishID` record.
 *
 * **Atomicity cannot be proven in-process.** The racing-publish case runs N publishes concurrently
 * on one instance, which a non-transactional read-then-write CAS store still passes because
 * nothing interleaves. Hosts MUST also run it against their real database over SEPARATE
 * CONNECTIONS — the only version that proves the head comparison, sequence mint, append and head
 * advance happen in one transaction.
 *
 * SQL release runners MUST supply `setTime` and run SQLite and PostgreSQL with separate
 * publisher and reader connections. The backward-clock clause must run on both engines.
 *
 * @module hub-conformance
 */
import type { HubStore, PublishParams, PurgeParams } from '@kumiai/hub-protocol'
import {
  HeadMismatchError,
  KeyPackageQuotaExceededError,
  NotSubscribedError,
  RetentionExceededError,
  SubscriptionQuotaExceededError,
} from '@kumiai/hub-protocol'
import { describe, expect, test } from 'vitest'

export type HubStoreConformanceParams = {
  /** Returns a fresh, empty store. Called once per test case. */
  createStore: () => HubStore | Promise<HubStore>
  /**
   * The maximum retention, in seconds, the store returned by `createStore` is configured to
   * allow. Must be greater than zero — a hub that retains nothing has nothing to serve.
   */
  maxRetention: number
  /** Controls the store clock. Required for SQL release conformance on both database engines. */
  setTime?: (milliseconds: number) => void
  /**
   * The per-topic log depth `createStore` is configured to keep before evicting the oldest log
   * frame. Omit it and the depth clause is skipped. When present it counts LOG frames only: the
   * clause floods a topic with this many mailbox frames and asserts the commit log survives. Use a
   * modest value (at least 11, to leave the ordering clause's frames intact) to keep the run quick.
   */
  maxDepth?: number
  /**
   * The per-DID key-package storage cap `createStore` is configured with. Omit to skip the
   * key-package quota clause. When present, the store must reject an upload past this many stored
   * packages for one owner with `KeyPackageQuotaExceededError`.
   */
  maxKeyPackagesPerDID?: number
  /**
   * The per-DID subscription cap `createStore` is configured with. Omit to skip the subscription
   * quota clause. When present, the store must reject a subscribe past this many distinct topics
   * for one DID with `SubscriptionQuotaExceededError`.
   */
  maxSubscriptionsPerDID?: number
}

const ALICE = 'did:key:alice'
const BOB = 'did:key:bob'
const CAROL = 'did:key:carol'
// Readable rather than a minted 43-char base64url topicID: this suite drives the hub store
// directly and never crosses the enkaku client/server boundary, where `serve` auto-validates
// params against the protocol (which pins `topicID` to `^[A-Za-z0-9_-]{43}$`). So the pattern
// never runs against these fixtures. A suite that DID publish through a real client/server would
// have to mint valid base64url topicIDs — see hub-server's `fixtureTopic` helper.
const TOPIC = 'topic:conformance'

function payload(byte: number): Uint8Array {
  return new Uint8Array([byte])
}

export type HubPublishIDConformanceParams = {
  label: string
  createStore: () => HubPublishIDConformanceStore | Promise<HubPublishIDConformanceStore>
  setTime?: (milliseconds: number) => void
}

/** Fixture controls only; log clients need not expose storage maintenance. */
type HubPublishIDConformanceStore = Pick<HubStore, 'subscribe' | 'fetchTopic' | 'trim'> & {
  publish: (params: PublishParams) => Promise<{ sequenceID: string }>
  ack?: HubStore['ack']
  purge: (params: PurgeParams) => Promise<unknown>
}

export function testHubPublishIDConformance(params: HubPublishIDConformanceParams): void {
  describe(`${params.label}: publish ID conformance`, () => {
    test('the same publish ID is independent on two topics', async () => {
      for (const pairs of [
        [
          [TOPIC, 'publish-1'],
          [`${TOPIC}:other`, 'publish-1'],
        ],
        [
          [`${TOPIC}:tuple`, 'part:publish'],
          [`${TOPIC}:tuple:part`, 'publish'],
        ],
      ] as const) {
        const store = await params.createStore()
        const positions: Array<string> = []
        for (const [topicID, publishID] of pairs) {
          await store.subscribe({ subscriberDID: BOB, topicID })
          const accepted = await store.publish({
            senderDID: ALICE,
            topicID,
            publishID,
            payload: payload(1),
            retain: 'log',
            expectedHead: null,
          })
          positions.push(accepted.sequenceID)
        }
        expect(positions[0]).not.toBe(positions[1])
        for (const [index, [topicID, publishID]] of pairs.entries()) {
          expect(
            await store.publish({
              senderDID: ALICE,
              topicID,
              publishID,
              payload: payload(1),
              retain: 'log',
              expectedHead: null,
            }),
          ).toMatchObject({ sequenceID: positions[index] })
          const log = await store.fetchTopic({ subscriberDID: BOB, topicID })
          expect(log.head).toBe(positions[index])
          expect(log.messages.map((message) => message.sequenceID)).toEqual([positions[index]])
        }
      }
    })

    test('refused CAS does not claim a publish ID', async () => {
      const store = await params.createStore()
      await store.subscribe({ subscriberDID: BOB, topicID: TOPIC })
      const publish = {
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'log',
      } as const
      const first = await store.publish({ ...publish, expectedHead: null })
      await expect(
        store.publish({
          ...publish,
          publishID: 'refused',
          expectedHead: null,
        }),
      ).rejects.toThrow(HeadMismatchError)
      expect(
        (await store.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })).messages.map(
          (message) => message.sequenceID,
        ),
      ).toEqual([first.sequenceID])
      const accepted = await store.publish({
        ...publish,
        publishID: 'refused',
        expectedHead: first.sequenceID,
      })
      expect(accepted.sequenceID).not.toBe(first.sequenceID)
      const log = await store.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      expect(log.head).toBe(accepted.sequenceID)
      expect(log.messages.map((message) => message.sequenceID)).toEqual([
        first.sequenceID,
        accepted.sequenceID,
      ])
    })

    test.skipIf(params.setTime == null)(
      'dedup expiry uses the original acceptance time',
      async () => {
        const store = await params.createStore()
        const start = 100_000
        const cutoff = start + 365 * 24 * 60 * 60 * 1000
        await store.subscribe({ subscriberDID: BOB, topicID: TOPIC })
        const publish = {
          senderDID: ALICE,
          topicID: TOPIC,
          payload: payload(1),
          retain: 'log',
          publishID: 'expiring',
          expectedHead: null,
        } as const
        params.setTime?.(start)
        const accepted = await store.publish(publish)
        params.setTime?.(start + 1000)
        const sentinel = await store.publish({
          ...publish,
          publishID: 'sentinel',
          expectedHead: accepted.sequenceID,
        })
        params.setTime?.(start + 2000)
        await store.ack?.({ recipientDID: BOB, sequenceIDs: [accepted.sequenceID] })
        params.setTime?.(start + 3000)
        await store.trim({ topicID: TOPIC, before: sentinel.sequenceID })
        params.setTime?.(start + 4000)
        expect(await store.publish(publish)).toMatchObject({ sequenceID: accepted.sequenceID })
        params.setTime?.(cutoff - 1)
        await store.purge({ olderThan: 0 })
        expect(await store.publish(publish)).toMatchObject({ sequenceID: accepted.sequenceID })
        // Expiry is purge-driven, even after the nominal window has elapsed.
        params.setTime?.(cutoff)
        expect(await store.publish(publish)).toMatchObject({ sequenceID: accepted.sequenceID })
        await store.purge({ olderThan: 0 })
        const fresh = await store.publish({ ...publish, expectedHead: sentinel.sequenceID })
        expect(fresh.sequenceID > sentinel.sequenceID).toBe(true)
        expect((await store.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })).head).toBe(
          fresh.sequenceID,
        )
      },
    )
  })
}

export function testHubStoreConformance(params: HubStoreConformanceParams): void {
  const { createStore, maxRetention, maxDepth, maxKeyPackagesPerDID, maxSubscriptionsPerDID } =
    params

  describe('HubStore conformance', () => {
    testHubPublishIDConformance({
      label: 'HubStore',
      createStore,
      setTime: params.setTime,
    })
    test.skipIf(params.setTime == null)(
      'age purge retains a log suffix when the clock moves backwards',
      async () => {
        const store = await createStore()
        await store.subscribe({ subscriberDID: BOB, topicID: TOPIC })
        params.setTime?.(100_000)
        const a = await store.publish({
          senderDID: ALICE,
          topicID: TOPIC,
          payload: payload(1),
          retain: 'log',
        })
        params.setTime?.(50_000)
        const b = await store.publish({
          senderDID: ALICE,
          topicID: TOPIC,
          payload: payload(2),
          retain: 'log',
        })
        const mailbox = await store.publish({
          senderDID: ALICE,
          topicID: TOPIC,
          payload: payload(3),
          retain: 'mailbox',
        })
        params.setTime?.(110_000)
        expect(await store.purge({ olderThan: 30 })).toEqual([mailbox.sequenceID])
        const result = await store.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
        expect(result).toMatchObject({ head: b.sequenceID, oldest: a.sequenceID, gap: false })
        expect(result.messages.map((message) => message.sequenceID)).toEqual([
          a.sequenceID,
          b.sequenceID,
        ])
        expect(
          (await store.fetch({ recipientDID: BOB })).messages.map((message) => message.sequenceID),
        ).toEqual([a.sequenceID, b.sequenceID])
      },
    )

    test('acknowledged publishes are visible across topics to another reader', async () => {
      const store = await createStore()
      const other = `${TOPIC}:other`
      await store.subscribe({ subscriberDID: BOB, topicID: TOPIC })
      await store.subscribe({ subscriberDID: BOB, topicID: other })
      for (const topicID of [TOPIC, other, TOPIC, other]) {
        const published = await store.publish({
          senderDID: ALICE,
          topicID,
          payload: payload(1),
          retain: 'log',
        })
        const result = await store.fetchTopic({ subscriberDID: BOB, topicID })
        expect(result.head).toBe(published.sequenceID)
        expect(result.messages.at(-1)?.sequenceID).toBe(published.sequenceID)
        expect(result.gap).toBe(false)
      }
    })

    for (const deleter of ['trim', 'purge', 'depth'] as const) {
      for (const scenario of [
        'behind cursor',
        'cursor only',
        'empty page',
        'no cursor',
        'mailbox',
        'stored state',
      ] as const) {
        if (deleter === 'depth' && scenario === 'empty page') continue
        test.skipIf(
          (deleter === 'purge' && params.setTime == null) ||
            (deleter === 'depth' && maxDepth == null),
        )(`${deleter} reports gap for ${scenario}`, async () => {
          const store = await createStore()
          await store.subscribe({ subscriberDID: BOB, topicID: TOPIC })
          const publish = async (topicID = TOPIC, retain: 'log' | 'mailbox' = 'log') => {
            return (await store.publish({ senderDID: ALICE, topicID, payload: payload(1), retain }))
              .sequenceID
          }
          const fetch = (after?: string) =>
            store.fetchTopic({
              subscriberDID: BOB,
              topicID: TOPIC,
              ...(after != null && { after }),
            })
          params.setTime?.(100_000)
          if (scenario === 'mailbox') {
            const mailbox = await publish(TOPIC, 'mailbox')
            await store.ack({ recipientDID: BOB, sequenceIDs: [mailbox] })
            params.setTime?.(101_000)
            await publish(TOPIC, 'mailbox')
            params.setTime?.(102_000)
            await store.purge({ olderThan: 0 })
            expect(await fetch()).toMatchObject({
              gap: false,
              head: null,
              oldest: null,
              messages: [],
            })
            return
          }
          const ids: Array<string> = [await publish()]
          expect((await fetch()).gap).toBe(false)
          if (scenario === 'cursor only') {
            await publish(`${TOPIC}:other`)
            await publish(TOPIC, 'mailbox')
          }
          params.setTime?.(101_000)
          ids.push(await publish())
          params.setTime?.(102_000)
          if (scenario !== 'empty page') ids.push(await publish())
          const count = scenario === 'cursor only' || scenario === 'no cursor' ? 1 : 2
          if (deleter === 'depth') {
            while (ids.length < (maxDepth as number) + count) ids.push(await publish())
          } else if (deleter === 'trim') {
            await store.trim({ topicID: TOPIC, before: ids[count] ?? `${ids.at(-1)}~` })
          } else {
            params.setTime?.(100_000 + (count - 1) * 1000)
            await store.purge({ olderThan: 0 })
          }
          const retained = ids.slice(count)
          const after = scenario === 'no cursor' ? undefined : ids[0]
          const result = await fetch(after)
          expect(result.messages.map((message) => message.sequenceID)).toEqual(retained)
          expect(result.oldest).toBe(retained[0] ?? null)
          expect(result.head).toBe(ids.at(-1))
          expect(result.gap).toBe(scenario !== 'cursor only')
          expect((await fetch(ids[count - 1])).gap).toBe(false)
          expect((await fetch()).gap).toBe(true)
          if (scenario === 'empty page') expect((await fetch(ids.at(-1))).gap).toBe(false)
          if (scenario === 'stored state') {
            const next = await publish()
            if (deleter === 'depth') retained.shift()
            retained.push(next)
            const later = await fetch(ids[0])
            expect(later.gap).toBe(true)
            expect(later.head).toBe(next)
            expect(later.oldest).toBe(retained[0])
            expect(later.messages.map((message) => message.sequenceID)).toEqual(retained)
          }
        })
      }
    }

    test('the retention class governs deletion: an acked mailbox frame is gone, an acked log frame is not', async () => {
      const store = await createStore()
      await store.subscribe({ subscriberDID: BOB, topicID: TOPIC })

      // Two publishes to the same topic, with the same subscribers, differing only in class.
      const { sequenceID: mailbox } = await store.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'mailbox',
      })
      const { sequenceID: logged } = await store.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(2),
        retain: 'log',
      })

      await store.ack({ recipientDID: BOB, sequenceIDs: [mailbox, logged] })
      expect((await store.fetch({ recipientDID: BOB })).messages).toHaveLength(0)

      // Both acked. The mailbox frame's readers were all known at publish time, so it is gone.
      // The log frame stays: a member invited tomorrow must read frames published today, which no
      // refcount over current subscribers can account for.
      const result = await store.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      expect(result.messages.map((message) => message.sequenceID)).toEqual([logged])
      expect(result.head).toBe(logged)
    })

    test('a mailbox publish does not move the head', async () => {
      const store = await createStore()
      await store.subscribe({ subscriberDID: BOB, topicID: TOPIC })

      const { sequenceID: logged } = await store.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'log',
      })
      const { sequenceID: mailbox } = await store.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(2),
        retain: 'mailbox',
      })
      expect(mailbox).not.toBe(logged)

      // The head is the last accepted LOG publish. A store advancing it on every publish anchors
      // the head to a frame the frame's own last ack deletes: readers pull the log, never see that
      // sequenceID, and every later conditional publish compares against something unfetchable.
      const result = await store.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      expect(result.head).toBe(logged)
      // The mailbox frame is not in the log even BEFORE it is acked. Asserting only after the ack
      // would pass on a store that logs mailbox frames, since the ack is what removes them — the
      // assertion must come first to mean anything.
      expect(result.messages.map((message) => message.sequenceID)).toEqual([logged])

      await store.ack({ recipientDID: BOB, sequenceIDs: [mailbox] })
      const afterAck = await store.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      expect(afterAck.head).toBe(logged)
      expect(afterAck.messages.map((message) => message.sequenceID)).toEqual([logged])
    })

    test('a mailbox publish to a log topic is delivered, and does not appear in the log', async () => {
      const store = await createStore()
      await store.subscribe({ subscriberDID: BOB, topicID: TOPIC })

      const { sequenceID: first } = await store.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'log',
      })
      // A mailbox frame on a topic that carries a log. Nothing stops a member: the class is the
      // publisher's to choose, and the store never infers it from the topic.
      const { sequenceID: mailbox } = await store.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(2),
        retain: 'mailbox',
      })
      const { sequenceID: second } = await store.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(3),
        retain: 'log',
      })

      // It IS delivered. Push is untouched by the class: a mailbox frame reaches every subscriber.
      const delivered = await store.fetch({ recipientDID: BOB })
      expect(delivered.messages.map((message) => message.sequenceID)).toEqual([
        first,
        mailbox,
        second,
      ])

      // And it is NOT in the log (a topic's log is its log-class frames and nothing else), which
      // is what keeps the log's tip reachable. A mailbox frame does not move the head, so a reader
      // meeting one in the log would advance its cursor to a position the head can never equal, and
      // every CAS anchored there would lose forever on a non-retained frame. One such publish, by
      // any member, would permanently wedge every writer on the topic.
      const log = await store.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      expect(log.messages.map((message) => message.sequenceID)).toEqual([first, second])
      expect(log.head).toBe(second)
      expect(log.oldest).toBe(first)

      // Paging honours the class: the limit counts log frames, so a page of mailbox frames cannot
      // hand a draining reader an empty page while log frames still wait.
      const page = await store.fetchTopic({ subscriberDID: BOB, topicID: TOPIC, after: first })
      expect(page.messages.map((message) => message.sequenceID)).toEqual([second])
    })

    test('a publish to a topic with no subscribers is retained and can be pulled later', async () => {
      const store = await createStore()

      const { sequenceID } = await store.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'log',
      })
      expect(typeof sequenceID).toBe('string')

      // A log frame's retention is not a function of delivery: it is here though nobody was
      // subscribed when it was published.
      await store.subscribe({ subscriberDID: BOB, topicID: TOPIC })
      const result = await store.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      expect(result.messages.map((message) => message.sequenceID)).toEqual([sequenceID])
      const [first] = result.messages
      expect(first?.payload).toEqual(payload(1))
      expect(result.head).toBe(sequenceID)
      expect(result.oldest).toBe(sequenceID)
    })

    test('ack deletes the delivery, not the log entry', async () => {
      const store = await createStore()
      await store.subscribe({ subscriberDID: BOB, topicID: TOPIC })
      const { sequenceID } = await store.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'log',
      })

      await store.ack({ recipientDID: BOB, sequenceIDs: [sequenceID] })
      const delivered = await store.fetch({ recipientDID: BOB })
      expect(delivered.messages).toHaveLength(0)

      const result = await store.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      expect(result.messages.map((message) => message.sequenceID)).toEqual([sequenceID])
      expect(result.head).toBe(sequenceID)
    })

    test('trimming an entry removes the deliveries that pointed at it', async () => {
      const store = await createStore()
      await store.subscribe({ subscriberDID: BOB, topicID: TOPIC })
      const { sequenceID: first } = await store.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'log',
      })
      const { sequenceID: last } = await store.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(2),
        retain: 'log',
      })

      await store.trim({ topicID: TOPIC, before: last })

      // Bob acked neither, so both were pending. A delivery references a log entry, does not own
      // it, and cannot be pushed once its referent is gone, so it goes with it. A store whose
      // delivery rows do not cascade leaks a row that can never be delivered.
      const delivered = await store.fetch({ recipientDID: BOB })
      expect(delivered.messages.map((message) => message.sequenceID)).toEqual([last])
      expect(first < last).toBe(true)
    })

    test('a subscribe above the hub maximum is refused rather than clamped', async () => {
      const store = await createStore()

      await expect(
        store.subscribe({
          subscriberDID: BOB,
          topicID: TOPIC,
          retention: maxRetention + 1,
        }),
      ).rejects.toThrow(RetentionExceededError)

      // Refused, not downgraded: a peer that believed it had asked for more would be stranded. Bob
      // is not a subscriber at all.
      await expect(store.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })).rejects.toThrow(
        NotSubscribedError,
      )
    })

    test('a topic keeps its frames for the longest retention any subscriber asked for', async () => {
      const store = await createStore()
      await store.subscribe({ subscriberDID: BOB, topicID: TOPIC })
      await store.subscribe({ subscriberDID: CAROL, topicID: TOPIC, retention: maxRetention })

      const { sequenceID } = await store.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'log',
      })

      // The most aggressive sweep frees nothing: Carol asked for the maximum, and the topic's
      // bound is the longest any subscriber asked for.
      await store.purge({ olderThan: 0 })

      const result = await store.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      expect(result.messages.map((message) => message.sequenceID)).toEqual([sequenceID])
      expect(result.head).toBe(sequenceID)
    })

    test('trim is the only deleter: head survives a trim while oldest moves', async () => {
      const store = await createStore()
      await store.subscribe({ subscriberDID: BOB, topicID: TOPIC })
      const { sequenceID: first } = await store.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'log',
      })
      const { sequenceID: last } = await store.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(2),
        retain: 'log',
      })

      const beforeTrim = await store.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      expect(beforeTrim.oldest).toBe(first)
      expect(beforeTrim.head).toBe(last)

      // Exclusive bound: only entries strictly below `last` are removed, so `last` survives and
      // stays head — trim moves oldest without touching head.
      await store.trim({ topicID: TOPIC, before: last })

      const after = await store.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      expect(after.messages.map((message) => message.sequenceID)).toEqual([last])
      expect(after.oldest).toBe(last)
      expect(after.head).toBe(last)
    })

    test('sequenceIDs are lexicographically ordered across the 9 to 10 boundary', async () => {
      const store = await createStore()
      await store.subscribe({ subscriberDID: BOB, topicID: TOPIC })

      const sequenceIDs: Array<string> = []
      for (let index = 0; index < 11; index++) {
        sequenceIDs.push(
          (
            await store.publish({
              senderDID: ALICE,
              topicID: TOPIC,
              payload: payload(index),
              retain: 'log',
            })
          ).sequenceID,
        )
      }

      // Byte order is the only order the design has: `expectedHead` equality and `head`/`oldest`/
      // `after` as cursors all compare these as strings. A bare decimal fails on the 9-to-10
      // boundary ("10" < "9"); a UUID fails on the very first pair.
      expect([...sequenceIDs].sort()).toEqual(sequenceIDs)
      for (let index = 1; index < sequenceIDs.length; index++) {
        const prev = sequenceIDs[index - 1]
        const curr = sequenceIDs[index]
        expect(prev !== undefined && curr !== undefined && curr > prev).toBe(true)
      }
    })

    test('expectedHead null is accepted only while the topic has never had a log publish', async () => {
      const store = await createStore()
      await store.subscribe({ subscriberDID: BOB, topicID: TOPIC })

      const { sequenceID } = await store.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'log',
        expectedHead: null,
      })

      await expect(
        store.publish({
          senderDID: ALICE,
          topicID: TOPIC,
          payload: payload(2),
          retain: 'log',
          expectedHead: null,
        }),
      ).rejects.toThrow(HeadMismatchError)

      const result = await store.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      expect(result.head).toBe(sequenceID)
      expect(result.messages).toHaveLength(1)
    })

    test('two publishes at the same head: one accepted, one rejected, nothing stored for the loser', async () => {
      const store = await createStore()
      await store.subscribe({ subscriberDID: BOB, topicID: TOPIC })
      const { sequenceID: first } = await store.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'log',
      })

      const { sequenceID: winner } = await store.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(2),
        retain: 'log',
        expectedHead: first,
      })

      await expect(
        store.publish({
          senderDID: ALICE,
          topicID: TOPIC,
          payload: payload(3),
          retain: 'log',
          expectedHead: first,
        }),
      ).rejects.toThrow(HeadMismatchError)

      // "Stores nothing" is the load-bearing half — a store that appends then throws passes on the
      // throw alone. The loser left no log entry, no delivery row, and did not move the head:
      // payload(3) is nowhere, in either index.
      const result = await store.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      expect(result.messages.map((message) => message.sequenceID)).toEqual([first, winner])
      expect(result.messages.map((message) => message.payload)).toEqual([payload(1), payload(2)])
      expect(result.head).toBe(winner)

      const delivered = await store.fetch({ recipientDID: BOB })
      expect(delivered.messages.map((message) => message.sequenceID)).toEqual([first, winner])
    })

    test('a replayed publishID returns the original sequenceID and appends nothing', async () => {
      const store = await createStore()
      await store.subscribe({ subscriberDID: BOB, topicID: TOPIC })

      const { sequenceID } = await store.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'log',
        publishID: 'publish-1',
      })

      // The replay re-sends what the caller journalled, byte for byte — including an expectedHead
      // the accepted publish above has itself made stale. The dedup check must precede the CAS: a
      // store that compares first raises HeadMismatchError, and the caller concludes its publish
      // was lost when it landed.
      const { sequenceID: replayed } = await store.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'log',
        expectedHead: null,
        publishID: 'publish-1',
      })
      expect(replayed).toBe(sequenceID)

      const result = await store.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      expect(result.messages.map((message) => message.sequenceID)).toEqual([sequenceID])
      expect(result.head).toBe(sequenceID)
    })

    test('accepted retry precedes CAS and preserves fanout', async () => {
      const store = await createStore()
      await store.subscribe({ subscriberDID: BOB, topicID: TOPIC })

      // The accepted publish: BOB gets a delivery, and the store reports deduped false. Returning
      // deduped true here (or omitting the flag) would tell the hub to skip the live fan-out of a
      // genuine new frame.
      const accepted = await store.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'log',
        publishID: 'publish-dedup',
        expectedHead: null,
      })
      expect(accepted.deduped).toBe(false)

      // Drain and ack the one delivery, so BOB's queue is empty and the log holds exactly [seq].
      await store.ack({ recipientDID: BOB, sequenceIDs: [accepted.sequenceID] })
      expect((await store.fetch({ recipientDID: BOB })).messages).toHaveLength(0)

      // The replay: same publishID, byte for byte. Returns the SAME sequenceID and reports deduped
      // — the signal the hub reads to NOT re-fan-out. A store always returning deduped false goes
      // red here.
      const replay = await store.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'log',
        publishID: 'publish-dedup',
        expectedHead: null,
      })
      expect(replay.sequenceID).toBe(accepted.sequenceID)
      expect(replay.deduped).toBe(true)

      // It appended nothing: the log is still exactly [seq], head unmoved.
      const log = await store.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      expect(log.messages.map((message) => message.sequenceID)).toEqual([accepted.sequenceID])
      expect(log.head).toBe(accepted.sequenceID)

      // And — the load-bearing half — it created NO new delivery. BOB acked the original and has an
      // empty queue; a store re-running fan-out on the replay would refill it, and the hub would
      // push a frame BOB already applied, named by a sequenceID whose delivery is gone. The queue
      // must stay empty.
      expect((await store.fetch({ recipientDID: BOB })).messages).toHaveLength(0)
    })

    test('a re-published payload under a fresh publishID never lands below the original', async () => {
      const store = await createStore()
      await store.subscribe({ subscriberDID: BOB, topicID: TOPIC })

      const { sequenceID: original } = await store.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'log',
        publishID: 'publish-original',
      })

      // A capture-and-replay, which is a different thing from the publishID replay above: the
      // same bytes handed back by somebody who merely OBSERVED them, under a publishID the
      // original publisher never used. The idempotency record cannot catch it — the replayer
      // picks the key — so the store alone decides what position the frame gets.
      const { sequenceID: replayed } = await store.publish({
        senderDID: CAROL,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'log',
        publishID: 'publish-replay',
      })

      // A FLOOR, deliberately, not "strictly greater". A store that deduplicated on content would
      // hand back the original sequenceID, and that is equally safe for the reader described
      // below. What must never happen is a replay landing BELOW the original.
      expect(replayed >= original).toBe(true)

      // Why this is a security clause and not a tidiness one. `@kumiai/rpc`'s commit lane resolves
      // two commits at one epoch by sequenceID order: the lower one stands, the higher one is
      // stepped over. A replayed commit frame landing below the frame a peer already applied would
      // read as the LOSING side of a fork on every peer that applied the original, and each would
      // rejoin — a group-wide heal per replay, for bytes that were already delivered once.
    })

    test('the dedup record outlives the log: a replay after a trim still returns the original sequenceID', async () => {
      const store = await createStore()
      await store.subscribe({ subscriberDID: BOB, topicID: TOPIC })

      // The first publish on the topic: the caller journals `expectedHead: null` and this key.
      const { sequenceID } = await store.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'log',
        expectedHead: null,
        publishID: 'publish-1',
      })
      // A later entry gives trim an exclusive bound past `sequenceID`.
      const { sequenceID: sentinel } = await store.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(2),
        retain: 'log',
      })

      // The dedup record has its own retention and is never removed by trim. A store hanging the
      // key off the message row loses it here, and the replay below silently becomes an ordinary
      // new publish — which then fails its CAS against a head naming the frame trim just removed,
      // with no way for the caller to learn its publish had landed.
      await store.trim({ topicID: TOPIC, before: sentinel })

      const { sequenceID: replayed } = await store.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'log',
        expectedHead: null,
        publishID: 'publish-1',
      })
      // The returned sequenceID names a frame that no longer exists, and that is correct: the
      // replay asks "did my publish land?", not "give me my frame".
      expect(replayed).toBe(sequenceID)

      const result = await store.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      expect(result.messages.map((message) => message.sequenceID)).toEqual([sentinel])
      expect(result.head).toBe(sentinel)
    })

    /**
     * READ THIS BEFORE TRUSTING A GREEN RUN OF THIS CASE — in-process it proves almost nothing.
     * The N publishes fire without awaiting but run on ONE event loop against ONE connection, so
     * nothing interleaves between read and write: a three-statement, non-transactional CAS store
     * passes every time while being exactly the race the head exists to eliminate.
     *
     * It does catch a store that ignores `expectedHead` outright, or whose losers do not raise
     * HeadMismatchError.
     *
     * To have force, a host MUST also run this against its real database over SEPARATE CONNECTIONS
     * with the publishes genuinely concurrent — the only version that proves the head comparison,
     * sequence mint, append and head advance happen in one transaction.
     */
    test('racing publishes at the same head yield exactly one accepted append', async () => {
      const store = await createStore()
      await store.subscribe({ subscriberDID: BOB, topicID: TOPIC })
      const { sequenceID: first } = await store.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'log',
      })

      const racers = [2, 3, 4, 5, 6].map((byte) => {
        return store.publish({
          senderDID: ALICE,
          topicID: TOPIC,
          payload: payload(byte),
          retain: 'log',
          expectedHead: first,
        })
      })
      const outcomes = await Promise.allSettled(racers)

      const accepted = outcomes.filter((outcome) => outcome.status === 'fulfilled')
      expect(accepted).toHaveLength(1)
      for (const outcome of outcomes) {
        if (outcome.status === 'rejected') {
          expect(outcome.reason).toBeInstanceOf(HeadMismatchError)
        }
      }

      const result = await store.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      expect(result.messages).toHaveLength(2)
    })

    test('fetchTopic refuses a non-subscriber', async () => {
      const store = await createStore()
      await store.subscribe({ subscriberDID: BOB, topicID: TOPIC })
      // A log frame, so the allowed call below has something to hand back: the subject is
      // authorization, and a mailbox frame would be absent from the log for an unrelated reason.
      await store.publish({ senderDID: ALICE, topicID: TOPIC, payload: payload(1), retain: 'log' })

      const allowed = await store.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      expect(allowed.messages).toHaveLength(1)

      await expect(store.fetchTopic({ subscriberDID: CAROL, topicID: TOPIC })).rejects.toThrow(
        NotSubscribedError,
      )
    })

    test('head is stored state: it survives a trim that empties the log', async () => {
      const store = await createStore()
      await store.subscribe({ subscriberDID: BOB, topicID: TOPIC })
      const { sequenceID: first } = await store.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'log',
      })
      const { sequenceID: last } = await store.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(2),
        retain: 'log',
      })

      // Trim ABOVE the tip: every log frame goes, including the one the head names. Every other
      // trim clause leaves a surviving frame, so a host deriving `head = max(sequenceID)` over the
      // retained log passes them all — an empty log is the only thing that tells a stored head from
      // a derived one.
      await store.trim({ topicID: TOPIC, before: `${last}\uffff` })

      const result = await store.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      // The log really is empty: frames gone, not hidden. (Assert deletion first, or a store that
      // trims nothing passes the head assertion below for free.)
      expect(result.messages).toHaveLength(0)
      expect(result.oldest).toBeNull()
      // And the head still names the last accepted log publish. A derived head is null here, and a
      // peer reading null CASes `expectedHead: null`, wins, and forks the group at the hub.
      expect(result.head).toBe(last)
      expect(first < last).toBe(true)
    })

    test('head is stored state: it survives a purge that empties the log', async () => {
      const store = await createStore()
      await store.subscribe({ subscriberDID: BOB, topicID: TOPIC })
      const { sequenceID: last } = await store.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'log',
      })

      // The most aggressive age sweep, on a topic whose only subscriber holds the default: it
      // empties the log.
      await store.purge({ olderThan: 0 })

      const result = await store.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      expect(result.messages).toHaveLength(0)
      expect(result.oldest).toBeNull()
      // purge honours trim's invariant: it never touches the head. The head outlives the age bound
      // exactly as it outlives a trim.
      expect(result.head).toBe(last)
    })

    test('the dedup record outlives the log: a replay after a purge still returns the original sequenceID', async () => {
      const store = await createStore()
      await store.subscribe({ subscriberDID: BOB, topicID: TOPIC })
      const { sequenceID } = await store.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'log',
        expectedHead: null,
        publishID: 'publish-1',
      })

      // purge empties the log — the frame the record names is gone...
      await store.purge({ olderThan: 0 })
      expect(
        (await store.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })).messages,
      ).toHaveLength(0)

      // The frame's age bound does not expire its still-young idempotency record.
      // Hanging the key off the frame would lose it here and make the replay fail CAS.
      const { sequenceID: replayed } = await store.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'log',
        expectedHead: null,
        publishID: 'publish-1',
      })
      expect(replayed).toBe(sequenceID)
    })

    test('unsubscribe frees the mailbox frame but never the log frame or the head', async () => {
      const store = await createStore()
      await store.subscribe({ subscriberDID: BOB, topicID: TOPIC })
      const { sequenceID: mailbox } = await store.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'mailbox',
      })
      const { sequenceID: logged } = await store.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(2),
        retain: 'log',
      })

      // Both frames are pending for Bob before he leaves.
      const pending = await store.fetch({ recipientDID: BOB })
      expect(pending.messages.map((message) => message.sequenceID)).toEqual([mailbox, logged])

      // Bob is the only subscriber. unsubscribe is a delivery operation, not a trim: it frees the
      // mailbox frame whose last reader Bob was, and leaves the log frame (which trim alone may
      // remove) standing. A host that implements unsubscribe as "drop this subscriber's deliveries
      // then GC any frame with no deliveries left" destroys the commit log the first time a group's
      // last member unsubscribes.
      await store.unsubscribe({ subscriberDID: BOB, topicID: TOPIC })
      await store.subscribe({ subscriberDID: BOB, topicID: TOPIC })

      // The mailbox frame is gone: its only reader left...
      expect((await store.fetch({ recipientDID: BOB })).messages).toHaveLength(0)
      // ...and the log frame and the head are exactly where they were.
      const result = await store.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      expect(result.messages.map((message) => message.sequenceID)).toEqual([logged])
      expect(result.head).toBe(logged)
    })

    test('an absent retain defaults to mailbox: the frame is delivery-derived and never enters the log', async () => {
      const store = await createStore()
      await store.subscribe({ subscriberDID: BOB, topicID: TOPIC })
      await store.subscribe({ subscriberDID: CAROL, topicID: TOPIC })

      // No `retain`. The default is the backward-compatibility hinge: every app, rendezvous and
      // tunnel frame publishes without one, and a host that defaults an absent `retain` to 'log'
      // turns all of them into log-class frames — never GC'd, each moving the head of its topic.
      const { sequenceID } = await store.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
      })

      // It never was a log frame: it is absent from the log and it did not move the head...
      const before = await store.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      expect(before.messages).toHaveLength(0)
      expect(before.head).toBeNull()
      // ...and it IS delivered, to every subscriber, exactly as a mailbox frame always was.
      expect((await store.fetch({ recipientDID: BOB })).messages.map((m) => m.sequenceID)).toEqual([
        sequenceID,
      ])

      // Delivery-derived: once every subscriber acks, the frame is gone.
      await store.ack({ recipientDID: BOB, sequenceIDs: [sequenceID] })
      await store.ack({ recipientDID: CAROL, sequenceIDs: [sequenceID] })
      expect((await store.fetch({ recipientDID: BOB })).messages).toHaveLength(0)
      expect((await store.fetch({ recipientDID: CAROL })).messages).toHaveLength(0)

      // The frame is deleted, and the head — which it never moved — is still null.
      const after = await store.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      expect(after.head).toBeNull()
      expect(after.oldest).toBeNull()
    })

    test('trim removes only log-class frames: a mailbox frame on the same topic is untouched', async () => {
      const store = await createStore()
      await store.subscribe({ subscriberDID: BOB, topicID: TOPIC })
      const { sequenceID: mailbox } = await store.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'mailbox',
      })
      const { sequenceID: logged } = await store.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(2),
        retain: 'log',
      })

      // Trim past both frames. trim removes log entries; a mailbox frame is not one — it is
      // delivery-derived, freed by ack or age, never by trim. A DELETE scoped to the whole topic
      // rather than the log class silently drops the pending mail below the bound.
      await store.trim({ topicID: TOPIC, before: `${logged}\uffff` })

      // The log frame is gone...
      const result = await store.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      expect(result.messages).toHaveLength(0)
      // ...and the mailbox frame's pending delivery is untouched and still deliverable.
      expect((await store.fetch({ recipientDID: BOB })).messages.map((m) => m.sequenceID)).toEqual([
        mailbox,
      ])
    })

    if (maxDepth != null) {
      test('the depth bound counts only log frames: a mailbox flood cannot evict the commit log', async () => {
        const store = await createStore()
        await store.subscribe({ subscriberDID: BOB, topicID: TOPIC })

        // The depth bound is real: publish one past it in LOG frames, and the oldest log frame is
        // evicted, oldest first.
        const logIDs: Array<string> = []
        for (let index = 0; index <= maxDepth; index++) {
          logIDs.push(
            (
              await store.publish({
                senderDID: ALICE,
                topicID: TOPIC,
                payload: payload(index & 0xff),
                retain: 'log',
              })
            ).sequenceID,
          )
        }
        const bounded = await store.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
        expect(bounded.messages).toHaveLength(maxDepth)
        expect(bounded.oldest).toBe(logIDs[1])
        expect(bounded.head).toBe(logIDs[logIDs.length - 1])

        // Now the flood. A separate topic: one log frame (the commit), then `maxDepth` mailbox
        // frames on it. Any member may publish a mailbox frame to a log topic, so a host counting
        // them against the same depth lets that member evict the commit log, and offline peers can
        // no longer converge from the hub.
        const other = 'topic:conformance-depth'
        await store.subscribe({ subscriberDID: BOB, topicID: other })
        const { sequenceID: commit } = await store.publish({
          senderDID: ALICE,
          topicID: other,
          payload: payload(0),
          retain: 'log',
        })
        for (let index = 0; index < maxDepth; index++) {
          await store.publish({
            senderDID: ALICE,
            topicID: other,
            payload: payload(index & 0xff),
            retain: 'mailbox',
          })
        }

        const survived = await store.fetchTopic({ subscriberDID: BOB, topicID: other })
        expect(survived.messages.map((message) => message.sequenceID)).toEqual([commit])
        expect(survived.head).toBe(commit)
      })
    }

    /**
     * The subscriber list IS the fan-out. A server reads it to decide who a published frame goes
     * to, so a store that answers it wrongly delivers to the wrong members or to nobody — and the
     * frame is gone either way, since a mailbox frame nobody was listening for is dropped.
     */
    test('getSubscribers reflects the subscriptions, and unsubscribing removes one', async () => {
      const store = await createStore()
      expect(await store.getSubscribers({ topicID: TOPIC })).toEqual([])

      await store.subscribe({ subscriberDID: ALICE, topicID: TOPIC })
      await store.subscribe({ subscriberDID: BOB, topicID: TOPIC })
      expect([...(await store.getSubscribers({ topicID: TOPIC }))].sort()).toEqual(
        [ALICE, BOB].sort(),
      )

      await store.unsubscribe({ subscriberDID: BOB, topicID: TOPIC })
      expect(await store.getSubscribers({ topicID: TOPIC })).toEqual([ALICE])
    })

    /**
     * KEY PACKAGES ARE SINGLE-USE, and this is the one clause here that is an MLS requirement
     * rather than a hub one. A KeyPackage carries an init key an inviter encrypts a Welcome to;
     * handing the same one to two inviters means two members joining on one key, which breaks the
     * forward secrecy the whole stack rests on.
     *
     * The store is the only thing in a position to enforce it — nothing downstream can tell a
     * fresh package from a re-served one — so a store that fetched without consuming would be
     * silently wrong in the one way nobody else can catch.
     */
    test('a fetched key package is consumed, and is never served twice', async () => {
      const store = await createStore()
      await store.storeKeyPackage({ ownerDID: ALICE, keyPackage: 'kp-1' })
      await store.storeKeyPackage({ ownerDID: ALICE, keyPackage: 'kp-2' })

      const first = await store.fetchKeyPackages({ ownerDID: ALICE, count: 1 })
      expect(first).toHaveLength(1)
      const second = await store.fetchKeyPackages({ ownerDID: ALICE, count: 1 })
      expect(second).toHaveLength(1)
      expect(second).not.toEqual(first)

      // The shelf is empty, and an empty shelf is an empty answer rather than an error: an
      // inviter that cannot get a package has to be told, not thrown at.
      expect(await store.fetchKeyPackages({ ownerDID: ALICE, count: 1 })).toEqual([])
    })

    test('fetchKeyPackages returns what it has when asked for more, and nothing for a stranger', async () => {
      const store = await createStore()
      await store.storeKeyPackage({ ownerDID: ALICE, keyPackage: 'kp-only' })

      expect(await store.fetchKeyPackages({ ownerDID: BOB, count: 1 })).toEqual([])
      // Fewer than asked for, rather than a throw or a padded list.
      expect(await store.fetchKeyPackages({ ownerDID: ALICE, count: 5 })).toEqual(['kp-only'])
    })

    test('an expired key package is never served', async () => {
      const store = await createStore()
      const past = Math.floor(Date.now() / 1000) - 60
      const future = Math.floor(Date.now() / 1000) + 3600
      await store.storeKeyPackage({ ownerDID: ALICE, keyPackage: 'kp-dead', notAfter: past })
      await store.storeKeyPackage({ ownerDID: ALICE, keyPackage: 'kp-live', notAfter: future })

      // FIFO would hand out the dead one first, and the inviter would reject it when it built the
      // Add — a failure the fetcher cannot diagnose and the owner cannot see.
      expect(await store.fetchKeyPackages({ ownerDID: ALICE, count: 2 })).toEqual(['kp-live'])
    })

    test('a key package stored without an expiry never expires', async () => {
      const store = await createStore()
      await store.storeKeyPackage({ ownerDID: ALICE, keyPackage: 'kp-forever' })

      expect(await store.countKeyPackages({ ownerDID: ALICE })).toBe(1)
      expect(await store.fetchKeyPackages({ ownerDID: ALICE, count: 1 })).toEqual(['kp-forever'])
    })

    test('countKeyPackages counts live entries only, per owner', async () => {
      const store = await createStore()
      const past = Math.floor(Date.now() / 1000) - 60
      const future = Math.floor(Date.now() / 1000) + 3600
      await store.storeKeyPackage({ ownerDID: ALICE, keyPackage: 'kp-dead', notAfter: past })
      await store.storeKeyPackage({ ownerDID: ALICE, keyPackage: 'kp-live', notAfter: future })
      await store.storeKeyPackage({ ownerDID: BOB, keyPackage: 'kp-bob', notAfter: future })

      expect(await store.countKeyPackages({ ownerDID: ALICE })).toBe(1)
      expect(await store.countKeyPackages({ ownerDID: BOB })).toBe(1)
      expect(await store.countKeyPackages({ ownerDID: CAROL })).toBe(0)
    })

    test('countKeyPackages does not consume', async () => {
      const store = await createStore()
      await store.storeKeyPackage({ ownerDID: ALICE, keyPackage: 'kp-1' })

      expect(await store.countKeyPackages({ ownerDID: ALICE })).toBe(1)
      expect(await store.countKeyPackages({ ownerDID: ALICE })).toBe(1)
      expect(await store.fetchKeyPackages({ ownerDID: ALICE, count: 1 })).toEqual(['kp-1'])
    })

    /**
     * A LAST-RESORT PACKAGE IS THE ONE KEY PACKAGE A STORE MAY SERVE TWICE. It carries the
     * `last_resort` extension (draft-ietf-mls-extensions), which marks it reusable by design, so
     * the reuse the clause above forbids is here the entire point — it is the floor that keeps a
     * member addable after an attacker has drained their ordinary pool.
     *
     * A store that consumed it would reintroduce the outage this exists to prevent, and, like
     * single-use enforcement, nothing downstream is in a position to notice.
     */
    test('a last-resort key package is served without ever being consumed', async () => {
      const store = await createStore()
      await store.storeLastResortKeyPackage({ ownerDID: ALICE, keyPackage: 'kp-last-resort' })

      expect(await store.fetchLastResortKeyPackage({ ownerDID: ALICE })).toBe('kp-last-resort')
      expect(await store.fetchLastResortKeyPackage({ ownerDID: ALICE })).toBe('kp-last-resort')
    })

    test('an owner with no last-resort package reads as null, not undefined', async () => {
      const store = await createStore()
      expect(await store.fetchLastResortKeyPackage({ ownerDID: BOB })).toBeNull()
    })

    /**
     * THE SLOT IS PER OWNER. The mirror of the clause below: a read written as
     * `SELECT blob FROM key_packages WHERE is_last_resort LIMIT 1` — dropping `AND owner = ?`
     * rather than `AND is_last_resort` — passes every other last-resort clause here, because each
     * of them exercises a single DID.
     *
     * The consequence used to be worse than init-key reuse: `commitInvite` handed whatever key
     * package it was given straight to the Add proposal without checking the package's credential
     * DID against the invite's recipient, so a fetch for BOB that returned ALICE's last-resort
     * package Welcomed ALICE into the group while the ledger entry granted the role to BOB. That
     * path is closed now — a fetch for BOB that returns ALICE's package fails the invite outright
     * at `commitInvite`'s recipient binding in `@kumiai/mls`, so ALICE can never be added — but the
     * store must not produce a cross-owner read in the first place, so this clause stays required.
     */
    test("one owner's last-resort package is never served for another", async () => {
      const store = await createStore()
      await store.storeLastResortKeyPackage({ ownerDID: ALICE, keyPackage: 'kp-alice-last-resort' })
      expect(await store.fetchLastResortKeyPackage({ ownerDID: BOB })).toBeNull()
    })

    /**
     * A plausible SQL shape puts both kinds of package in one table
     * (`key_packages(owner, blob, is_last_resort)`) and writes the last-resort read as
     * `SELECT blob FROM key_packages WHERE owner = ? LIMIT 1` — omitting `AND is_last_resort`. That
     * store passes every other clause here, because the DID it is tested against always has a
     * last-resort row. Give it a DID with an ordinary package and no last-resort slot: the null
     * clause above uses BOB, who has nothing at all, so it does not catch this. If the read falls
     * through to the ordinary pool, an attacker who first drains this DID's quota-fallback budget
     * gets the same single-use package served back forever — init-key reuse on exactly the package
     * this branch exists to keep single-use.
     */
    test('a last-resort read never falls through to the ordinary pool', async () => {
      const store = await createStore()
      await store.storeKeyPackage({ ownerDID: ALICE, keyPackage: 'kp-ordinary' })
      expect(await store.fetchLastResortKeyPackage({ ownerDID: ALICE })).toBeNull()
    })

    test('a second last-resort upload replaces the first — the slot holds one', async () => {
      const store = await createStore()
      await store.storeLastResortKeyPackage({ ownerDID: ALICE, keyPackage: 'kp-old' })
      await store.storeLastResortKeyPackage({ ownerDID: ALICE, keyPackage: 'kp-new' })
      expect(await store.fetchLastResortKeyPackage({ ownerDID: ALICE })).toBe('kp-new')
    })

    /** The slot must not become a back door that re-serves single-use packages. */
    test('an occupied last-resort slot does not make ordinary packages reusable', async () => {
      const store = await createStore()
      await store.storeLastResortKeyPackage({ ownerDID: ALICE, keyPackage: 'kp-last-resort' })
      await store.storeKeyPackage({ ownerDID: ALICE, keyPackage: 'kp-ordinary' })

      expect(await store.fetchKeyPackages({ ownerDID: ALICE, count: 1 })).toEqual(['kp-ordinary'])
      expect(await store.fetchKeyPackages({ ownerDID: ALICE, count: 1 })).toEqual([])
      // The two live in separate places: draining the pool left the slot untouched.
      expect(await store.fetchLastResortKeyPackage({ ownerDID: ALICE })).toBe('kp-last-resort')
    })

    if (maxKeyPackagesPerDID != null) {
      test('an upload past the per-DID key-package cap is rejected, not evicted', async () => {
        const store = await createStore()
        for (let i = 0; i < maxKeyPackagesPerDID; i++) {
          await store.storeKeyPackage({ ownerDID: ALICE, keyPackage: `kp-${i}` })
        }
        await expect(
          store.storeKeyPackage({ ownerDID: ALICE, keyPackage: 'kp-overflow' }),
        ).rejects.toThrow(KeyPackageQuotaExceededError)
        // Reject, not evict: the earliest package is still there to be consumed.
        expect(await store.fetchKeyPackages({ ownerDID: ALICE, count: 1 })).toEqual(['kp-0'])
        // The cap is per DID: a different owner is unaffected.
        await expect(
          store.storeKeyPackage({ ownerDID: BOB, keyPackage: 'kp-bob' }),
        ).resolves.toBeUndefined()
      })

      test('an expired key package does not charge the per-owner cap', async () => {
        const store = await createStore()
        const past = Math.floor(Date.now() / 1000) - 60
        const future = Math.floor(Date.now() / 1000) + 3600
        for (let index = 0; index < maxKeyPackagesPerDID; index++) {
          await store.storeKeyPackage({
            ownerDID: ALICE,
            keyPackage: `kp-dead-${index}`,
            notAfter: past,
          })
        }

        // Without this, a host that tops up on a schedule fills its cap with dead entries and can
        // never upload again — the pool is permanently wedged and the owner has no way to see it.
        await expect(
          store.storeKeyPackage({ ownerDID: ALICE, keyPackage: 'kp-live', notAfter: future }),
        ).resolves.toBeUndefined()
        expect(await store.countKeyPackages({ ownerDID: ALICE })).toBe(1)
      })

      test('the last-resort slot is not charged against the per-DID cap', async () => {
        const store = await createStore()
        await store.storeLastResortKeyPackage({ ownerDID: ALICE, keyPackage: 'kp-last-resort' })
        // A full ordinary pool alongside an occupied slot: the slot bought no headroom and cost
        // none. A store that charged it would let a full pool block the floor.
        for (let i = 0; i < maxKeyPackagesPerDID; i++) {
          await store.storeKeyPackage({ ownerDID: ALICE, keyPackage: `kp-${i}` })
        }
        await expect(
          store.storeKeyPackage({ ownerDID: ALICE, keyPackage: 'kp-overflow' }),
        ).rejects.toThrow(KeyPackageQuotaExceededError)
        expect(await store.fetchLastResortKeyPackage({ ownerDID: ALICE })).toBe('kp-last-resort')
      })
    }

    if (maxSubscriptionsPerDID != null) {
      test('a subscribe past the per-DID subscription cap is rejected', async () => {
        const store = await createStore()
        for (let i = 0; i < maxSubscriptionsPerDID; i++) {
          await store.subscribe({ subscriberDID: ALICE, topicID: `topic:${i}` })
        }
        await expect(
          store.subscribe({ subscriberDID: ALICE, topicID: 'topic:overflow' }),
        ).rejects.toThrow(SubscriptionQuotaExceededError)
        // Re-subscribing to a topic ALICE already holds does not count against the cap.
        await expect(
          store.subscribe({ subscriberDID: ALICE, topicID: 'topic:0' }),
        ).resolves.toBeUndefined()
        // The cap is per DID.
        await expect(
          store.subscribe({ subscriberDID: BOB, topicID: 'topic:overflow' }),
        ).resolves.toBeUndefined()
      })
    }
  })
}

export type {
  ConformanceMailboxHubReceiveParams,
  ConformanceMailboxHubSubscribeParams,
  ConformanceMailboxHubUnsubscribeParams,
  MailboxAckConformanceParamsRedeliverParams,
} from './log-hub.js'
export {
  type AckConformanceParams,
  type ConformanceLogHub,
  type ConformanceMailboxHub,
  type ConformancePublishParams,
  type ConformanceReceiveSubscription,
  type MailboxAckConformanceParams,
  type MailboxHubConformanceParams,
  testAckConformance,
  testLogAckConformance,
  testLogHubConformance,
  testMailboxAckConformance,
  testMailboxHubConformance,
} from './log-hub.js'
export {
  type HubStorePurgeRaceParams,
  type PurgeRaceHarness,
  testHubStorePurgeRaceConformance,
} from './purge-race.js'
export {
  type TopicAuthorizationConformanceParams,
  testTopicAuthorizationConformance,
} from './topic-authorization.js'
export {
  testWakeRegistryConformance,
  type WakeRegistryConformanceParams,
} from './wake-registry.js'
