import type { StoredMessage } from '@kumiai/hub-protocol'
import { describe, expect, test } from 'vitest'

import { hasWireHubReason } from './hub-error.js'

export type ConformanceReceiveSubscription = AsyncIterable<StoredMessage> & {
  return?: () => void
  ack?: (sequenceID: string) => void | Promise<void>
}

export type ConformancePublishParams = {
  node?: string
  senderDID: string
  topicID: string
  payload: Uint8Array
  retain?: 'log' | 'mailbox'
  expectedHead?: string | null
  publishID?: string
  transition?: {
    rotation: Uint8Array
    handover: Uint8Array | null
    delegation: Uint8Array | null
  }
  proof?: () => Promise<string>
}

export type ConformanceMailboxHubSubscribeParams = {
  ownerSignal?: AbortSignal
  requireBound?: string
  subscriberDID: string
  topicID: string
  retention?: number
  proof?: () => Promise<string>
}

export type ConformanceMailboxHubUnsubscribeParams = {
  ownerSignal?: AbortSignal
  subscriberDID: string
  topicID: string
}

export type ConformanceMailboxHubReceiveParams = {
  subscriberDID: string
  topicID?: string
}

export type ConformanceMailboxHub = {
  connectionGate?: {
    expectedStoreID: string
    ready(): Promise<void>
    drained(): Promise<void>
  }
  info?: () => Promise<{ storeID: string }>
  subscribe: (params: ConformanceMailboxHubSubscribeParams) => Promise<void> | void
  unsubscribe?: (params: ConformanceMailboxHubUnsubscribeParams) => Promise<void> | void
  receive: (params: ConformanceMailboxHubReceiveParams) => ConformanceReceiveSubscription
  publish: (params: ConformancePublishParams) => Promise<{ sequenceID: string }>
}

export type ConformanceFetchTopicParams = {
  requireBound?: string
  node?: string
  subscriberDID: string
  topicID: string
  after?: string
  limit?: number
  proof?: () => Promise<string>
  liveHead?: true
  bound?: true
}

export type ConformanceFetchTopicResult = {
  messages: Array<StoredMessage>
  head: string | null
  oldest: string | null
  gap: boolean
}

export type ConformanceLogHub = ConformanceMailboxHub & {
  fetchTopic: (params: ConformanceFetchTopicParams) => Promise<ConformanceFetchTopicResult>
}

export type MailboxHubConformanceParams<Hub extends ConformanceMailboxHub> = {
  createHub: (options: { maxRetention: number; maxDepth: number }) => Hub | Promise<Hub>
  maxRetention: number
  maxDepth: number
  label: string
  unsupportedChain?: true
  supportsInfo: boolean
  expectedStoreID?: (hub: Hub) => Promise<string>
}

const ALICE = 'did:key:alice'
const BOB = 'did:key:bob'
const CAROL = 'did:key:carol'
const TOPIC = 'topic:log-hub-conformance'

function payload(byte: number): Uint8Array {
  return new Uint8Array([byte])
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

type SubscribingParams = {
  hub: ConformanceMailboxHub
  subscriberDID: string
  topicID: string
  options?: { retention?: number }
}

function subscribing({ hub, subscriberDID, topicID, options }: SubscribingParams): Promise<void> {
  return Promise.resolve().then(() => hub.subscribe({ subscriberDID, topicID, ...options }))
}

type DrainParams = {
  subscription: ConformanceReceiveSubscription
  limit: number
  timeoutMs?: number
}

async function drain({
  subscription,
  limit,
  timeoutMs = 2000,
}: DrainParams): Promise<Array<StoredMessage>> {
  const iterator = subscription[Symbol.asyncIterator]()
  const collected: Array<StoredMessage> = []
  let gaveUpEarly = false
  while (collected.length < limit) {
    const next = await Promise.race([
      iterator.next(),
      sleep(timeoutMs).then(() => 'timeout' as const),
    ])
    if (next === 'timeout' || next.done === true) {
      gaveUpEarly = true
      break
    }
    collected.push(next.value)
  }
  if (gaveUpEarly) subscription.return?.()
  return collected
}

export function testMailboxHubConformance<Hub extends ConformanceMailboxHub>(
  params: MailboxHubConformanceParams<Hub>,
): void {
  const { createHub, maxRetention, maxDepth, label } = params

  describe(`${label}: MailboxHub conformance`, () => {
    test('already-aborted owners reject before proof evaluation or membership effects', async () => {
      const hub = await createHub({ maxRetention, maxDepth })
      const owner = new AbortController()
      const error = new Error('owner disposed')
      owner.abort(error)
      let calls = 0
      for (const proof of [
        undefined,
        async () => {
          calls++
          return 'proof'
        },
      ]) {
        await expect(
          Promise.resolve().then(() =>
            hub.subscribe({ subscriberDID: BOB, topicID: TOPIC, ownerSignal: owner.signal, proof }),
          ),
        ).rejects.toBe(error)
      }
      expect(calls).toBe(0)
      const toBob = hub.receive({ subscriberDID: BOB })
      await hub.publish({ senderDID: ALICE, topicID: TOPIC, payload: payload(1) })
      expect(await drain({ subscription: toBob, limit: 1, timeoutMs: 50 })).toEqual([])
    })

    test('shared and wire hub views preserve store identity', async () => {
      const hub = await createHub({ maxRetention, maxDepth })
      if (!params.supportsInfo) {
        expect(hub.info).toBeUndefined()
        return
      }
      expect(hub.info).toEqual(expect.any(Function))
      if (hub.info == null) throw new Error('Missing store identity capability')
      const original = await hub.info()
      if (params.expectedStoreID != null) {
        expect(original.storeID).toBe(await params.expectedStoreID(hub))
      }
      expect(original.storeID).toEqual(expect.any(String))
      expect(original.storeID.length).toBeGreaterThan(0)
      expect(await hub.info()).toEqual(original)
    })
    test('unsupported node publish refuses without proof', async () => {
      const hub = await createHub({ maxRetention, maxDepth })
      await subscribing({ hub, subscriberDID: BOB, topicID: TOPIC })
      const subscription = hub.receive({ subscriberDID: BOB })
      const first = await hub.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'log',
      })
      for (const options of [
        {},
        { proof: async () => 'signed-proof' },
        { transition: { rotation: payload(2), handover: null, delegation: null } },
      ]) {
        await expect(
          hub.publish({
            senderDID: ALICE,
            topicID: TOPIC,
            payload: payload(2),
            retain: 'log',
            node: 'P'.repeat(43),
            ...options,
          }),
        ).rejects.toBeInstanceOf(Error)
      }
      const error = new Error('node publish signer unavailable')
      await expect(
        hub.publish({
          senderDID: ALICE,
          topicID: TOPIC,
          payload: payload(3),
          node: 'P'.repeat(43),
          proof: async () => {
            throw error
          },
        }),
      ).rejects.toBe(error)
      const second = await hub.publish({ senderDID: ALICE, topicID: TOPIC, payload: payload(4) })
      expect(
        (await drain({ subscription, limit: 2 })).map((message) => message.sequenceID),
      ).toEqual([first.sequenceID, second.sequenceID])
      subscription.return?.()
    })

    test.each(['subscribe', 'publish'] as const)(
      '%s propagates a rejecting proof factory',
      async (operation) => {
        const hub = await createHub({ maxRetention, maxDepth })
        const error = new Error('signer unavailable')
        let calls = 0
        const proof = async () => {
          calls++
          throw error
        }
        await expect(
          Promise.resolve().then(async () => {
            if (operation === 'subscribe') {
              await hub.subscribe({ subscriberDID: BOB, topicID: TOPIC, proof })
            } else {
              await hub.publish({ senderDID: ALICE, topicID: TOPIC, payload: payload(1), proof })
            }
          }),
        ).rejects.toBe(error)
        expect(calls).toBe(1)
      },
    )

    test.runIf(params.unsupportedChain === true).each(['subscribe', 'publish'] as const)(
      '%s refuses unsupported proofs after signing',
      async (operation) => {
        const hub = await createHub({ maxRetention, maxDepth })
        let calls = 0
        const proof = async () => {
          calls++
          return 'signed-proof'
        }
        await expect(
          Promise.resolve().then(async () => {
            if (operation === 'subscribe') {
              await hub.subscribe({ subscriberDID: BOB, topicID: TOPIC, proof })
            } else {
              await hub.publish({ senderDID: ALICE, topicID: TOPIC, payload: payload(1), proof })
            }
          }),
        ).rejects.toBeInstanceOf(Error)
        expect(calls).toBe(1)
      },
    )

    test.runIf(params.unsupportedChain === true)(
      'refuses unsupported transition metadata',
      async () => {
        const hub = await createHub({ maxRetention, maxDepth })
        await expect(
          hub.publish({
            senderDID: ALICE,
            topicID: TOPIC,
            payload: payload(1),
            retain: 'log',
            transition: { rotation: payload(2), handover: null, delegation: null },
          }),
        ).rejects.toBeInstanceOf(Error)
      },
    )

    test('a publish is not echoed to its sender', async () => {
      const hub = await createHub({ maxRetention, maxDepth })
      await subscribing({ hub, subscriberDID: ALICE, topicID: TOPIC })
      await subscribing({ hub, subscriberDID: BOB, topicID: TOPIC })
      const toAlice = hub.receive({ subscriberDID: ALICE })
      const toBob = hub.receive({ subscriberDID: BOB })

      await hub.publish({ senderDID: ALICE, topicID: TOPIC, payload: payload(1) })

      expect(
        (await drain({ subscription: toBob, limit: 1 })).map((message) => message.senderDID),
      ).toEqual([ALICE])
      expect(await drain({ subscription: toAlice, limit: 1, timeoutMs: 50 })).toEqual([])
    })

    test('sequenceIDs are lexicographically ordered across the 9 to 10 boundary', async () => {
      const hub = await createHub({ maxRetention, maxDepth })
      await subscribing({ hub, subscriberDID: BOB, topicID: TOPIC })

      const minted: Array<string> = []
      for (let index = 0; index < 11; index++) {
        const { sequenceID } = await hub.publish({
          senderDID: ALICE,
          topicID: TOPIC,
          payload: payload(index),
        })
        minted.push(sequenceID)
      }

      expect([...minted].sort()).toEqual(minted)
      for (let index = 1; index < minted.length; index++) {
        const prev = minted[index - 1]
        const curr = minted[index]
        expect(prev !== undefined && curr !== undefined && curr > prev).toBe(true)
      }
    })

    test('a subscribe above the hub maximum is refused, never clamped', async () => {
      const hub = await createHub({ maxRetention, maxDepth })

      await expect(
        subscribing({
          hub,
          subscriberDID: BOB,
          topicID: TOPIC,
          options: { retention: maxRetention + 1 },
        }),
      ).rejects.toSatisfy(hasWireHubReason('RETENTION_EXCEEDED'))
    })

    test('a subscribe exactly at the hub maximum is accepted', async () => {
      const hub = await createHub({ maxRetention, maxDepth })

      await expect(
        subscribing({
          hub,
          subscriberDID: BOB,
          topicID: TOPIC,
          options: { retention: maxRetention },
        }),
      ).resolves.not.toThrow()

      const toBob = hub.receive({ subscriberDID: BOB })
      await hub.publish({ senderDID: ALICE, topicID: TOPIC, payload: payload(1) })
      expect(
        (await drain({ subscription: toBob, limit: 1 })).map((message) => message.topicID),
      ).toEqual([TOPIC])
    })
  })
}

export function testLogHubConformance<Hub extends ConformanceLogHub>(
  params: MailboxHubConformanceParams<Hub>,
): void {
  const { createHub, maxRetention, maxDepth, label } = params

  testMailboxHubConformance(params)

  describe(`${label}: LogHub conformance`, () => {
    test('unbound pages are ascending and exclusive, respect limit and end at head when complete', async () => {
      const hub = await params.createHub({
        maxRetention: params.maxRetention,
        maxDepth: params.maxDepth,
      })
      await hub.subscribe({ subscriberDID: BOB, topicID: TOPIC })
      const ids: Array<string> = []
      for (let index = 0; index < 3; index++) {
        ids.push(
          (
            await hub.publish({
              senderDID: ALICE,
              topicID: TOPIC,
              payload: payload(index),
              retain: 'log',
            })
          ).sequenceID,
        )
      }
      const first = await hub.fetchTopic({ subscriberDID: BOB, topicID: TOPIC, limit: 2 })
      expect(first.messages.map((message) => message.sequenceID)).toEqual(ids.slice(0, 2))
      const last = await hub.fetchTopic({
        subscriberDID: BOB,
        topicID: TOPIC,
        after: ids[1],
        limit: 2,
      })
      expect(last.messages.map((message) => message.sequenceID)).toEqual(ids.slice(2))
      expect(last.messages.at(-1)?.sequenceID).toBe(last.head)
      expect(
        (await hub.fetchTopic({ subscriberDID: BOB, topicID: TOPIC, after: ids[2], limit: 2 }))
          .messages,
      ).toEqual([])
    })

    test('unsupported node fetch refuses without bound flag', async () => {
      const hub = await createHub({ maxRetention, maxDepth })
      await subscribing({ hub, subscriberDID: BOB, topicID: TOPIC })
      await hub.publish({ senderDID: ALICE, topicID: TOPIC, payload: payload(1), retain: 'log' })
      const before = await hub.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      await expect(
        hub.publish({
          senderDID: ALICE,
          topicID: TOPIC,
          payload: payload(2),
          retain: 'log',
          node: 'P'.repeat(43),
        }),
      ).rejects.toBeInstanceOf(Error)
      for (const options of [
        {},
        { proof: async () => 'signed-proof' },
        { liveHead: true as const },
        { bound: true as const },
      ]) {
        await expect(
          hub.fetchTopic({ subscriberDID: BOB, topicID: TOPIC, node: 'P'.repeat(43), ...options }),
        ).rejects.toBeInstanceOf(Error)
      }
      const error = new Error('node fetch signer unavailable')
      await expect(
        hub.fetchTopic({
          subscriberDID: BOB,
          topicID: TOPIC,
          node: 'P'.repeat(43),
          proof: async () => {
            throw error
          },
        }),
      ).rejects.toBe(error)
      expect(await hub.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })).toEqual(before)
    })

    test('bound read guards fail before proof hooks or storage effects', async () => {
      const hub = await createHub({ maxRetention, maxDepth })
      const requireBound = 'C'.repeat(43)
      await expect(
        hub.fetchTopic({ subscriberDID: BOB, topicID: TOPIC, requireBound }),
      ).rejects.toSatisfy(hasWireHubReason('TOPIC_NOT_BOUND'))
      await expect(
        Promise.resolve().then(() =>
          hub.subscribe({ subscriberDID: BOB, topicID: TOPIC, requireBound }),
        ),
      ).rejects.toSatisfy(hasWireHubReason('TOPIC_NOT_BOUND'))
    })

    test('fetch propagates a rejecting proof factory', async () => {
      const hub = await createHub({ maxRetention, maxDepth })
      await subscribing({ hub, subscriberDID: BOB, topicID: TOPIC })
      const error = new Error('fetch signer unavailable')
      let calls = 0
      await expect(
        hub.fetchTopic({
          subscriberDID: BOB,
          topicID: TOPIC,
          proof: async () => {
            calls++
            throw error
          },
        }),
      ).rejects.toBe(error)
      expect(calls).toBe(1)
    })

    test
      .runIf(params.unsupportedChain === true)
      .each([{ proof: async () => 'signed-proof' }, { bound: true as const }])(
      'refuses unsupported chain fetch %s',
      async (options) => {
        const hub = await createHub({ maxRetention, maxDepth })
        await subscribing({ hub, subscriberDID: BOB, topicID: TOPIC })
        await expect(
          hub.fetchTopic({ subscriberDID: BOB, topicID: TOPIC, ...options }),
        ).rejects.toBeInstanceOf(Error)
      },
    )

    test('refuses liveHead on an unbound topic instead of returning history', async () => {
      const hub = await createHub({ maxRetention, maxDepth })
      await subscribing({ hub, subscriberDID: BOB, topicID: TOPIC })
      await hub.publish({ senderDID: ALICE, topicID: TOPIC, payload: payload(1), retain: 'log' })
      await expect(
        hub.fetchTopic({ subscriberDID: BOB, topicID: TOPIC, liveHead: true }),
      ).rejects.toBeInstanceOf(Error)
      expect((await hub.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })).messages).toHaveLength(
        1,
      )
    })

    test('publishes become visible across topics before acknowledgement returns', async () => {
      const hub = await createHub({ maxRetention, maxDepth })
      const other = `${TOPIC}:other`
      await subscribing({ hub, subscriberDID: BOB, topicID: TOPIC })
      await subscribing({ hub, subscriberDID: BOB, topicID: other })
      const counts = new Map<string, number>()
      for (const topicID of [TOPIC, other, TOPIC, other]) {
        counts.set(topicID, (counts.get(topicID) ?? 0) + 1)
        const published = await hub.publish({
          senderDID: ALICE,
          topicID,
          payload: payload(1),
          retain: 'log',
        })
        const result = await hub.fetchTopic({ subscriberDID: BOB, topicID })
        expect(result.head).toBe(published.sequenceID)
        expect(result.messages.at(-1)?.sequenceID).toBe(published.sequenceID)
        expect(result.gap).toBe((counts.get(topicID) ?? 0) > maxDepth)
      }
    })

    test('depth removal distinguishes the exclusive cursor and preserves a retained head', async () => {
      const hub = await createHub({ maxRetention, maxDepth })
      await subscribing({ hub, subscriberDID: BOB, topicID: TOPIC })
      const publish = async (topicID = TOPIC, retain: 'log' | 'mailbox' = 'log') => {
        return (await hub.publish({ senderDID: ALICE, topicID, payload: payload(1), retain }))
          .sequenceID
      }
      const fetch = (after?: string) =>
        hub.fetchTopic({ subscriberDID: BOB, topicID: TOPIC, ...(after != null && { after }) })
      const ids = [await publish()]
      expect((await fetch()).gap).toBe(false)
      await publish(`${TOPIC}:other`)
      await publish(TOPIC, 'mailbox')
      while (ids.length <= maxDepth) ids.push(await publish())
      const cursorOnly = await fetch(ids[0])
      expect(cursorOnly.gap).toBe(false)
      expect(cursorOnly.oldest).toBe(ids[1])
      expect(cursorOnly.messages.map((message) => message.sequenceID)).toEqual(ids.slice(1))
      ids.push(await publish())
      const behind = await fetch(ids[0])
      expect(behind.gap).toBe(true)
      expect(behind.oldest).toBe(ids[2])
      expect(behind.messages.map((message) => message.sequenceID)).toEqual(ids.slice(2))
      expect((await fetch()).gap).toBe(true)
      for (const cursor of ids.slice(0, -1)) {
        const result = await fetch(cursor)
        expect(result.messages.length).toBeGreaterThan(0)
        expect(result.messages.at(-1)?.sequenceID).toBe(ids.at(-1))
        expect(result.head).toBe(ids.at(-1))
      }
      expect(await fetch(ids.at(-1))).toMatchObject({ messages: [], head: ids.at(-1), gap: false })
    })

    test('fetchTopic refuses a non-subscriber', async () => {
      const hub = await createHub({ maxRetention, maxDepth })
      await subscribing({ hub, subscriberDID: ALICE, topicID: TOPIC })
      await hub.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'log',
      })

      await expect(hub.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })).rejects.toSatisfy(
        hasWireHubReason('NOT_SUBSCRIBED'),
      )
    })

    test('a refused subscribe leaves no subscription behind', async () => {
      const hub = await createHub({ maxRetention, maxDepth })
      await expect(
        subscribing({
          hub,
          subscriberDID: BOB,
          topicID: TOPIC,
          options: { retention: maxRetention + 1 },
        }),
      ).rejects.toSatisfy(hasWireHubReason('RETENTION_EXCEEDED'))

      await expect(hub.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })).rejects.toSatisfy(
        hasWireHubReason('NOT_SUBSCRIBED'),
      )
    })

    test('a mailbox publish is delivered, stays out of the log, and does not move the head', async () => {
      const hub = await createHub({ maxRetention, maxDepth })
      await subscribing({ hub, subscriberDID: BOB, topicID: TOPIC })
      const { sequenceID: logged } = await hub.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'log',
      })
      await hub.publish({ senderDID: ALICE, topicID: TOPIC, payload: payload(2) })

      const result = await hub.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      expect(result.messages.map((message) => message.sequenceID)).toEqual([logged])
      expect(result.head).toBe(logged)
    })

    test('two publishes at the same head: one accepted, one refused, nothing stored for the loser', async () => {
      const hub = await createHub({ maxRetention, maxDepth })
      await subscribing({ hub, subscriberDID: BOB, topicID: TOPIC })
      const { sequenceID: first } = await hub.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'log',
        expectedHead: null,
      })

      await expect(
        hub.publish({
          senderDID: BOB,
          topicID: TOPIC,
          payload: payload(2),
          retain: 'log',
          expectedHead: null,
        }),
      ).rejects.toSatisfy(hasWireHubReason('HEAD_MISMATCH'))

      const result = await hub.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      expect(result.messages.map((message) => message.sequenceID)).toEqual([first])
      expect(result.head).toBe(first)
    })

    test('a replayed publishID returns the original sequenceID and appends nothing', async () => {
      const hub = await createHub({ maxRetention, maxDepth })
      await subscribing({ hub, subscriberDID: BOB, topicID: TOPIC })
      const { sequenceID: first } = await hub.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'log',
        expectedHead: null,
        publishID: 'publish-1',
      })

      const replay = await hub.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'log',
        expectedHead: null,
        publishID: 'publish-1',
      })
      expect(replay.sequenceID).toBe(first)

      const result = await hub.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      expect(result.messages.map((message) => message.sequenceID)).toEqual([first])
    })

    test('a re-published payload under a fresh publishID never lands below the original', async () => {
      const hub = await createHub({ maxRetention, maxDepth })
      await subscribing({ hub, subscriberDID: BOB, topicID: TOPIC })

      const { sequenceID: original } = await hub.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'log',
        publishID: 'publish-original',
      })

      const { sequenceID: replayed } = await hub.publish({
        senderDID: CAROL,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'log',
        publishID: 'publish-replay',
      })

      expect(replayed >= original).toBe(true)
    })

    test('a pushed log frame names its place in the log, and a pushed mailbox frame names none', async () => {
      const hub = await createHub({ maxRetention, maxDepth })
      await subscribing({ hub, subscriberDID: ALICE, topicID: TOPIC })
      await subscribing({ hub, subscriberDID: BOB, topicID: TOPIC })
      const toBob = hub.receive({ subscriberDID: BOB })

      const { sequenceID: first } = await hub.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'log',
      })
      await hub.publish({ senderDID: ALICE, topicID: TOPIC, payload: payload(2) })
      const { sequenceID: second } = await hub.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(3),
        retain: 'log',
      })

      const pushed = await drain({ subscription: toBob, limit: 3 })
      expect(pushed).toHaveLength(3)

      const log = await hub.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      expect(log.messages.map((message) => message.sequenceID)).toEqual([first, second])
      expect(pushed[0]?.logPosition).toBe(first)
      expect(pushed[2]?.logPosition).toBe(second)

      expect(pushed[1]?.logPosition).toBeUndefined()
    })

    test('a log topic trims itself once its depth bound is exceeded', async () => {
      const hub = await createHub({ maxRetention, maxDepth })
      await subscribing({ hub, subscriberDID: BOB, topicID: TOPIC })

      const minted: Array<string> = []
      for (let index = 0; index <= maxDepth; index++) {
        const { sequenceID } = await hub.publish({
          senderDID: ALICE,
          topicID: TOPIC,
          payload: payload(index),
          retain: 'log',
        })
        minted.push(sequenceID)
      }

      const result = await hub.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      expect(result.messages).toHaveLength(maxDepth)
      expect(result.oldest).toBe(minted[1])
      expect(result.head).toBe(minted[minted.length - 1])
      expect(result.messages.map((message) => message.sequenceID)).not.toContain(minted[0])
    })
  })
}

export type MailboxAckConformanceParamsRedeliverParams<Hub extends ConformanceMailboxHub> = {
  hub: Hub
  subscriberDID: string
}

export type MailboxAckConformanceParams<Hub extends ConformanceMailboxHub> = Omit<
  MailboxHubConformanceParams<Hub>,
  'supportsInfo' | 'expectedStoreID'
> & {
  redeliver: (params: MailboxAckConformanceParamsRedeliverParams<Hub>) => void | Promise<void>
}

export type AckConformanceParams<Hub extends ConformanceLogHub> = MailboxAckConformanceParams<Hub>

export function testMailboxAckConformance<Hub extends ConformanceMailboxHub>(
  params: MailboxAckConformanceParams<Hub>,
): void {
  const { createHub, maxRetention, maxDepth, label, redeliver } = params

  describe(`${label}: mailbox ack conformance`, () => {
    test('an acked mailbox frame is not redelivered to a fresh receive', async () => {
      const hub = await createHub({ maxRetention, maxDepth })
      await subscribing({ hub, subscriberDID: BOB, topicID: TOPIC })
      const subscription = hub.receive({ subscriberDID: BOB, topicID: TOPIC })
      await hub.publish({ senderDID: ALICE, topicID: TOPIC, payload: payload(1) })
      await hub.publish({ senderDID: ALICE, topicID: TOPIC, payload: payload(2) })

      const delivered = await drain({ subscription, limit: 2 })
      expect(delivered).toHaveLength(2)
      expect(subscription.ack).toBeDefined()
      await subscription.ack?.(delivered[0]?.sequenceID as string)

      const replayed = hub.receive({ subscriberDID: BOB, topicID: TOPIC })
      await redeliver({ hub, subscriberDID: BOB })
      const backlog = await drain({ subscription: replayed, limit: 1 })
      expect(backlog.map((message) => message.sequenceID)).toEqual([delivered[1]?.sequenceID])
    })
  })
}

export function testLogAckConformance<Hub extends ConformanceLogHub>(
  params: Omit<MailboxHubConformanceParams<Hub>, 'supportsInfo' | 'expectedStoreID'>,
): void {
  const { createHub, maxRetention, maxDepth, label } = params

  describe(`${label}: log ack conformance`, () => {
    test('a log frame survives every ack', async () => {
      const hub = await createHub({ maxRetention, maxDepth })
      await subscribing({ hub, subscriberDID: BOB, topicID: TOPIC })
      const subscription = hub.receive({ subscriberDID: BOB, topicID: TOPIC })
      const { sequenceID: logged } = await hub.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'log',
      })

      const delivered = await drain({ subscription, limit: 1 })
      expect(delivered).toHaveLength(1)
      expect(subscription.ack).toBeDefined()
      await subscription.ack?.(delivered[0]?.sequenceID as string)

      const result = await hub.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      expect(result.messages.map((message) => message.sequenceID)).toEqual([logged])
      expect(result.head).toBe(logged)
    })
  })
}

export function testAckConformance<Hub extends ConformanceLogHub>(
  params: AckConformanceParams<Hub>,
): void {
  testMailboxAckConformance(params)
  testLogAckConformance(params)
}
