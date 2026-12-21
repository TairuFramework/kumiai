import type { HubStore } from '@kumiai/hub-protocol'
import {
  HeadMismatchError,
  KeyPackageQuotaExceededError,
  NotSubscribedError,
  RetentionExceededError,
  SubscriptionQuotaExceededError,
} from '@kumiai/hub-protocol'
import { describe, expect, test } from 'vitest'

import { testHubStoreDiscoveryConformance } from './discovery.js'
import { testHubStoreQuotaConformance } from './quota.js'

export type HubStoreConformanceParams = {
  supportsChains?: boolean
  createStore: () => HubStore | Promise<HubStore>
  maxRetention: number
  setTime?: (milliseconds: number) => void
  maxDepth?: number
  maxKeyPackagesPerDID?: number
  maxSubscriptionsPerDID?: number
}

const ALICE = 'did:key:alice'
const BOB = 'did:key:bob'
const CAROL = 'did:key:carol'
const TOPIC = 'topic:conformance'

function payload(byte: number): Uint8Array {
  return new Uint8Array([byte])
}

export function testHubStoreConformance(params: HubStoreConformanceParams): void {
  const { createStore, maxRetention, maxDepth, maxKeyPackagesPerDID, maxSubscriptionsPerDID } =
    params

  describe('HubStore conformance', () => {
    testHubStoreQuotaConformance(params)
    testHubStoreDiscoveryConformance(params)
    test('store identity lasts for exactly one log lifetime', async () => {
      const store = await createStore()
      const originalID = await store.storeID()
      expect(originalID).toEqual(expect.any(String))
      expect(originalID.length).toBeGreaterThan(0)
      expect(await store.storeID()).toBe(originalID)
    })
    if (params.supportsChains === false) {
      test('unsupported stores return empty pending regardless of expectation', async () => {
        const store = await createStore()
        await store.subscribe({ subscriberDID: BOB, topicID: TOPIC })
        const published = await store.publish({
          senderDID: ALICE,
          topicID: TOPIC,
          payload: payload(1),
        })
        for (const expectView of [
          { version: 99, proof: { did: BOB, revision: 17 } },
          { version: -1, proof: { did: CAROL, revision: -1 } },
        ]) {
          const page = await store.fetchPending({
            recipientDID: BOB,
            chainID: 'unsupported',
            expect: expectView,
            limit: 2,
          })
          expect(page).toMatchObject({ messages: [], cursor: null })
          expect(page.hasMore).toBeUndefined()
        }
        expect(
          (await store.fetch({ recipientDID: BOB })).messages.map((message) => message.sequenceID),
        ).toContain(published.sequenceID)
      })
    }

    test('unbound store frames carry null node IDs and exhausted pages omit hasMore', async () => {
      const store = await createStore()
      await store.subscribe({ subscriberDID: BOB, topicID: TOPIC })
      const first = await store.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'log',
      })
      const topic = await store.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      expect(topic.messages[0]).toHaveProperty('nodeID', null)
      for (const unboundOnly of [undefined, true] as const) {
        const page = await store.fetch({ recipientDID: BOB, unboundOnly, limit: 1 })
        expect(page.messages.map((message) => message.sequenceID)).toEqual([first.sequenceID])
        expect(page.hasMore).toBeUndefined()
        const empty = await store.fetch({
          recipientDID: BOB,
          unboundOnly,
          after: first.sequenceID,
          limit: 1,
        })
        expect(empty).toEqual({ messages: [], cursor: null })
      }
    })

    test('unbound pages respect the exclusive cursor and count and finish at the retained head', async () => {
      const store = await createStore()
      const subscription = { subscriberDID: BOB, topicID: TOPIC }
      await store.subscribe(subscription)
      const ids: Array<string> = []
      for (let index = 0; index < 3; index++) {
        ids.push(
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
      const first = await store.fetchTopic({ ...subscription, limit: 2 })
      expect(first.messages.map((message) => message.sequenceID)).toEqual(ids.slice(0, 2))
      const last = await store.fetchTopic({ ...subscription, after: ids[1], limit: 2 })
      expect(last.messages.map((message) => message.sequenceID)).toEqual(ids.slice(2))
      expect(last.messages.at(-1)?.sequenceID).toBe(last.head)
      const empty = await store.fetchTopic({ ...subscription, after: ids[2], limit: 2 })
      expect(empty).toMatchObject({ messages: [], head: ids[2], gap: false })
      await store.trim({ topicID: TOPIC, before: `${ids[2]}~` })
      const pruned = await store.fetchTopic({ ...subscription, after: ids[1], limit: 2 })
      expect(pruned).toMatchObject({ messages: [], head: ids[2], gap: true })
      const reached = await store.fetchTopic({ ...subscription, after: ids[2], limit: 2 })
      expect(reached).toMatchObject({ messages: [], head: ids[2], gap: false })
    })

    test('stale unsubscribe preserves a refreshed subscription and its deliveries', async () => {
      const store = await createStore()
      const subscription = { subscriberDID: BOB, topicID: TOPIC }
      const older = await store.subscribe(subscription)
      const newer = await store.subscribe(subscription)
      const published = await store.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
      })
      expect(await store.unsubscribe({ ...subscription, expectedGeneration: older })).toBe(false)
      expect(await store.getSubscribers({ topicID: TOPIC })).toEqual([BOB])
      expect(
        (await store.fetch({ recipientDID: BOB })).messages.map((message) => message.sequenceID),
      ).toEqual([published.sequenceID])
      expect(typeof older).toBe('string')
      expect(BigInt(newer)).toBeGreaterThan(BigInt(older))
    })

    test('matching unsubscribe removes membership and deliveries, preserving other recipients and logs', async () => {
      const store = await createStore()
      const subscription = { subscriberDID: BOB, topicID: TOPIC }
      const generation = await store.subscribe(subscription)
      await store.subscribe({ subscriberDID: CAROL, topicID: TOPIC })
      for (const retain of ['mailbox', 'log'] as const) {
        await store.publish({ senderDID: ALICE, topicID: TOPIC, payload: payload(1), retain })
      }
      expect(await store.unsubscribe({ ...subscription, expectedGeneration: generation })).toBe(
        true,
      )
      expect(await store.unsubscribe({ ...subscription, expectedGeneration: generation })).toBe(
        false,
      )
      expect(await store.getSubscribers({ topicID: TOPIC })).toEqual([CAROL])
      expect((await store.fetch({ recipientDID: BOB })).messages).toEqual([])
      expect((await store.fetch({ recipientDID: CAROL })).messages).toHaveLength(2)
      expect(
        (await store.fetchTopic({ subscriberDID: CAROL, topicID: TOPIC })).messages,
      ).toHaveLength(1)
    })

    test('generation is never reused after unsubscribe and re-creation', async () => {
      const store = await createStore()
      const subscription = { subscriberDID: BOB, topicID: TOPIC }
      const older = await store.subscribe(subscription)
      await store.unsubscribe(subscription)
      const newer = await store.subscribe(subscription)
      expect(await store.unsubscribe({ ...subscription, expectedGeneration: older })).toBe(false)
      expect(await store.getSubscribers({ topicID: TOPIC })).toEqual([BOB])
      expect(BigInt(newer)).toBeGreaterThan(BigInt(older))
    })

    test('unfenced unsubscribe removes the latest subscription and pending deliveries', async () => {
      const store = await createStore()
      const subscription = { subscriberDID: BOB, topicID: TOPIC }
      await store.subscribe(subscription)
      await store.subscribe(subscription)
      await store.publish({ senderDID: ALICE, topicID: TOPIC, payload: payload(1) })
      expect(await store.unsubscribe(subscription)).toBe(true)
      expect(await store.getSubscribers({ topicID: TOPIC })).toEqual([])
      expect((await store.fetch({ recipientDID: BOB })).messages).toEqual([])
      expect(await store.unsubscribe(subscription)).toBe(false)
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

    test.skipIf(params.setTime == null)(
      'age purge selects each topic by its own retention and oldest log frame',
      async () => {
        const store = await createStore()
        const events: Array<Array<string>> = []
        store.events.on('purge', ({ sequenceIDs }) => {
          events.push(sequenceIDs)
        })
        const topics = {
          held: `${TOPIC}:a-held`,
          log: `${TOPIC}:z-log`,
          mailbox: `${TOPIC}:b-mailbox`,
          blocked: `${TOPIC}:c-blocked`,
          fresh: `${TOPIC}:d-fresh`,
        }
        const publish = async ({
          topicID,
          time,
          retain = 'log',
        }: {
          topicID: string
          time: number
          retain?: 'log' | 'mailbox'
        }) => {
          params.setTime?.(time)
          const result = await store.publish({
            senderDID: ALICE,
            topicID,
            payload: payload(1),
            retain,
          })
          return result.sequenceID
        }
        params.setTime?.(10_000)
        await store.subscribe({ subscriberDID: BOB, topicID: topics.held, retention: 100 })
        await store.subscribe({ subscriberDID: BOB, topicID: topics.mailbox })
        await store.subscribe({ subscriberDID: BOB, topicID: topics.blocked })
        const oldLog = await publish({ topicID: topics.log, time: 10_000 })
        const held = await publish({ topicID: topics.held, time: 10_000 })
        const heldMailbox = await publish({
          topicID: topics.held,
          time: 10_000,
          retain: 'mailbox',
        })
        const oldMailbox = await publish({
          topicID: topics.mailbox,
          time: 10_000,
          retain: 'mailbox',
        })
        const boundary = await publish({ topicID: topics.log, time: 20_000 })
        const kept = await publish({ topicID: topics.log, time: 20_001 })
        const blocker = await publish({ topicID: topics.blocked, time: 40_000 })
        const blocked = await publish({ topicID: topics.blocked, time: 10_000 })
        const fresh = await publish({ topicID: topics.fresh, time: 45_000 })
        params.setTime?.(50_000)
        const removed = [oldLog, oldMailbox, boundary]
        expect(await store.purge({ olderThan: 30 })).toEqual(removed)
        expect(events).toEqual([removed])
        expect(await store.purge({ olderThan: 30 })).toEqual([])
        expect(events).toEqual([removed])
        expect(
          (await store.fetch({ recipientDID: BOB })).messages.map((message) => message.sequenceID),
        ).toEqual([held, heldMailbox, blocker, blocked])
        for (const [topicID, sequenceIDs] of [
          [topics.log, [kept]],
          [topics.fresh, [fresh]],
        ] as const) {
          const result = await store.fetchTopic({ subscriberDID: await reader(topicID), topicID })
          expect(result.messages.map((message) => message.sequenceID)).toEqual(sequenceIDs)
          expect(result.gap).toBe(topicID === topics.log)
        }
        params.setTime?.(110_000)
        expect(await store.purge({ olderThan: 30 })).toEqual([
          held,
          heldMailbox,
          kept,
          blocker,
          blocked,
          fresh,
        ])

        async function reader(topicID: string): Promise<string> {
          await store.subscribe({ subscriberDID: CAROL, topicID })
          return CAROL
        }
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

      const result = await store.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      expect(result.head).toBe(logged)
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

      const delivered = await store.fetch({ recipientDID: BOB })
      expect(delivered.messages.map((message) => message.sequenceID)).toEqual([
        first,
        mailbox,
        second,
      ])

      const log = await store.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      expect(log.messages.map((message) => message.sequenceID)).toEqual([first, second])
      expect(log.head).toBe(second)
      expect(log.oldest).toBe(first)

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

    test('a deduped publish reports deduped, appends nothing, and creates no new delivery', async () => {
      const store = await createStore()
      await store.subscribe({ subscriberDID: BOB, topicID: TOPIC })

      const accepted = await store.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'log',
        publishID: 'publish-dedup',
      })
      expect(accepted.deduped).toBe(false)

      await store.ack({ recipientDID: BOB, sequenceIDs: [accepted.sequenceID] })
      expect((await store.fetch({ recipientDID: BOB })).messages).toHaveLength(0)

      const replay = await store.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'log',
        publishID: 'publish-dedup',
      })
      expect(replay.sequenceID).toBe(accepted.sequenceID)
      expect(replay.deduped).toBe(true)

      const log = await store.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      expect(log.messages.map((message) => message.sequenceID)).toEqual([accepted.sequenceID])
      expect(log.head).toBe(accepted.sequenceID)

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

      const { sequenceID: replayed } = await store.publish({
        senderDID: CAROL,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'log',
        publishID: 'publish-replay',
      })

      expect(replayed >= original).toBe(true)
    })

    test('the dedup record outlives the log: a replay after a trim still returns the original sequenceID', async () => {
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
      const { sequenceID: sentinel } = await store.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(2),
        retain: 'log',
      })

      await store.trim({ topicID: TOPIC, before: sentinel })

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
      expect(result.messages.map((message) => message.sequenceID)).toEqual([sentinel])
      expect(result.head).toBe(sentinel)
    })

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

      await store.trim({ topicID: TOPIC, before: `${last}\uffff` })

      const result = await store.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      expect(result.messages).toHaveLength(0)
      expect(result.oldest).toBeNull()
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

      await store.purge({ olderThan: 0 })

      const result = await store.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      expect(result.messages).toHaveLength(0)
      expect(result.oldest).toBeNull()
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

      await store.purge({ olderThan: 0 })
      expect(
        (await store.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })).messages,
      ).toHaveLength(0)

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

      const pending = await store.fetch({ recipientDID: BOB })
      expect(pending.messages.map((message) => message.sequenceID)).toEqual([mailbox, logged])

      await store.unsubscribe({ subscriberDID: BOB, topicID: TOPIC })
      await store.subscribe({ subscriberDID: BOB, topicID: TOPIC })

      expect((await store.fetch({ recipientDID: BOB })).messages).toHaveLength(0)
      const result = await store.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      expect(result.messages.map((message) => message.sequenceID)).toEqual([logged])
      expect(result.head).toBe(logged)
    })

    test('an absent retain defaults to mailbox: the frame is delivery-derived and never enters the log', async () => {
      const store = await createStore()
      await store.subscribe({ subscriberDID: BOB, topicID: TOPIC })
      await store.subscribe({ subscriberDID: CAROL, topicID: TOPIC })

      const { sequenceID } = await store.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
      })

      const before = await store.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      expect(before.messages).toHaveLength(0)
      expect(before.head).toBeNull()
      expect((await store.fetch({ recipientDID: BOB })).messages.map((m) => m.sequenceID)).toEqual([
        sequenceID,
      ])

      await store.ack({ recipientDID: BOB, sequenceIDs: [sequenceID] })
      await store.ack({ recipientDID: CAROL, sequenceIDs: [sequenceID] })
      expect((await store.fetch({ recipientDID: BOB })).messages).toHaveLength(0)
      expect((await store.fetch({ recipientDID: CAROL })).messages).toHaveLength(0)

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

      await store.trim({ topicID: TOPIC, before: `${logged}\uffff` })

      const result = await store.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      expect(result.messages).toHaveLength(0)
      expect((await store.fetch({ recipientDID: BOB })).messages.map((m) => m.sequenceID)).toEqual([
        mailbox,
      ])
    })

    if (maxDepth != null) {
      test('the depth bound counts only log frames: a mailbox flood cannot evict the commit log', async () => {
        const store = await createStore()
        await store.subscribe({ subscriberDID: BOB, topicID: TOPIC })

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

    test('a fetched key package is consumed, and is never served twice', async () => {
      const store = await createStore()
      await store.storeKeyPackage({ ownerDID: ALICE, keyPackage: 'kp-1' })
      await store.storeKeyPackage({ ownerDID: ALICE, keyPackage: 'kp-2' })

      const first = await store.fetchKeyPackages({ ownerDID: ALICE, count: 1 })
      expect(first).toHaveLength(1)
      const second = await store.fetchKeyPackages({ ownerDID: ALICE, count: 1 })
      expect(second).toHaveLength(1)
      expect(second).not.toEqual(first)

      expect(await store.fetchKeyPackages({ ownerDID: ALICE, count: 1 })).toEqual([])
    })

    test('fetchKeyPackages returns what it has when asked for more, and nothing for a stranger', async () => {
      const store = await createStore()
      await store.storeKeyPackage({ ownerDID: ALICE, keyPackage: 'kp-only' })

      expect(await store.fetchKeyPackages({ ownerDID: BOB, count: 1 })).toEqual([])
      expect(await store.fetchKeyPackages({ ownerDID: ALICE, count: 5 })).toEqual(['kp-only'])
    })

    test('an expired key package is never served', async () => {
      const store = await createStore()
      const past = Math.floor(Date.now() / 1000) - 60
      const future = Math.floor(Date.now() / 1000) + 3600
      await store.storeKeyPackage({ ownerDID: ALICE, keyPackage: 'kp-dead', notAfter: past })
      await store.storeKeyPackage({ ownerDID: ALICE, keyPackage: 'kp-live', notAfter: future })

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

    test("one owner's last-resort package is never served for another", async () => {
      const store = await createStore()
      await store.storeLastResortKeyPackage({ ownerDID: ALICE, keyPackage: 'kp-alice-last-resort' })
      expect(await store.fetchLastResortKeyPackage({ ownerDID: BOB })).toBeNull()
    })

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

    test('an occupied last-resort slot does not make ordinary packages reusable', async () => {
      const store = await createStore()
      await store.storeLastResortKeyPackage({ ownerDID: ALICE, keyPackage: 'kp-last-resort' })
      await store.storeKeyPackage({ ownerDID: ALICE, keyPackage: 'kp-ordinary' })

      expect(await store.fetchKeyPackages({ ownerDID: ALICE, count: 1 })).toEqual(['kp-ordinary'])
      expect(await store.fetchKeyPackages({ ownerDID: ALICE, count: 1 })).toEqual([])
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
        expect(await store.fetchKeyPackages({ ownerDID: ALICE, count: 1 })).toEqual(['kp-0'])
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

        await expect(
          store.storeKeyPackage({ ownerDID: ALICE, keyPackage: 'kp-live', notAfter: future }),
        ).resolves.toBeUndefined()
        expect(await store.countKeyPackages({ ownerDID: ALICE })).toBe(1)
      })

      test('the last-resort slot is not charged against the per-DID cap', async () => {
        const store = await createStore()
        await store.storeLastResortKeyPackage({ ownerDID: ALICE, keyPackage: 'kp-last-resort' })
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
        await expect(
          store.subscribe({ subscriberDID: ALICE, topicID: 'topic:0' }),
        ).resolves.toEqual(expect.any(String))
        await expect(
          store.subscribe({ subscriberDID: BOB, topicID: 'topic:overflow' }),
        ).resolves.toEqual(expect.any(String))
      })
    }
  })
}

export type { HubChainConformanceParams } from './chain.js'
export { testHubChainConformance } from './chain.js'
export type {
  ConformanceFetchTopicParams,
  ConformanceFetchTopicResult,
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
  testWakeRegistryConformance,
  type WakeRegistryConformanceParams,
} from './wake-registry.js'
