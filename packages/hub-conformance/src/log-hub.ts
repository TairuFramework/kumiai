/**
 * Conformance suite for the behaviour a hub exposes at the **`LogHub` / `MailboxHub` seam** — the
 * shape the peer and tunnel layers hold, and the shape every in-repo double implements.
 *
 * `testHubStoreConformance` (`./index.js`) checks a `HubStore`; the rpc and tunnel doubles are
 * `LogHub`s, checked by nothing until this file — which is how three doubles came to have an
 * infallible `subscribe` while the real hub refuses, hiding a peer-stalling failure.
 *
 * Deliberately NOT the `HubStore` suite over an adapter: an adapter would have to implement the
 * storage semantics the suite checks, at which point it tests the adapter. Only clauses a `LogHub`
 * can answer on its own live here. The hub shapes are re-declared structurally rather than imported
 * from `@kumiai/hub-tunnel` (which runs this suite, so importing it would cycle the package graph).
 *
 * @module hub-conformance/log-hub
 */
import type { StoredMessage } from '@kumiai/hub-protocol'
import { HeadMismatchError, NotSubscribedError, RetentionExceededError } from '@kumiai/hub-protocol'
import { toPromise } from '@sozai/async'
import { describe, expect, test } from 'vitest'

export type ConformanceReceiveSubscription = AsyncIterable<StoredMessage> & {
  return?: () => void
  ack?: (sequenceID: string) => void | Promise<void>
}

export type ConformancePublishParams = {
  senderDID: string
  topicID: string
  payload: Uint8Array
  retain?: 'log' | 'mailbox'
  expectedHead?: string | null
  publishID?: string
}

export type ConformanceMailboxHubSubscribeParams = {
  subscriberDID: string
  topicID: string
  retention?: number
}

export type ConformanceMailboxHubUnsubscribeParams = {
  subscriberDID: string
  topicID: string
}

export type ConformanceMailboxHubReceiveParams = {
  subscriberDID: string
  topicID?: string
}

/** The subset of `MailboxHub` (`@kumiai/hub-tunnel`) this suite exercises. */
export type ConformanceMailboxHub = {
  subscribe: (params: ConformanceMailboxHubSubscribeParams) => Promise<void> | void
  unsubscribe?: (params: ConformanceMailboxHubUnsubscribeParams) => Promise<void> | void
  receive: (params: ConformanceMailboxHubReceiveParams) => ConformanceReceiveSubscription
  publish: (params: ConformancePublishParams) => Promise<{ sequenceID: string }>
}

export type ConformanceFetchTopicParams = {
  subscriberDID: string
  topicID: string
  after?: string
  limit?: number
}

export type ConformanceFetchTopicResult = {
  messages: Array<StoredMessage>
  head: string | null
  oldest: string | null
  gap: boolean
}

/** The subset of `LogHub` (`@kumiai/hub-tunnel`) this suite exercises. */
export type ConformanceLogHub = ConformanceMailboxHub & {
  fetchTopic: (params: ConformanceFetchTopicParams) => Promise<ConformanceFetchTopicResult>
}

export type MailboxHubConformanceParams<Hub extends ConformanceMailboxHub> = {
  /** Returns a fresh, empty hub. Called once per test case. */
  createHub: (options: { maxRetention: number; maxDepth: number }) => Hub | Promise<Hub>
  /**
   * The retention ceiling, in seconds, `createHub` is asked to configure. A subscribe above it
   * MUST be refused; one exactly at it MUST be accepted.
   */
  maxRetention: number
  /**
   * The per-topic log depth `createHub` is asked to configure. Only the LogHub suite uses it: it
   * publishes `maxDepth + 1` log frames and asserts the oldest is gone. Keep it small.
   */
  maxDepth: number
  /** Prefix for the describe block, so a failure names the double it came from. */
  label: string
  /** Drop and recreate the subscriber's transport. Store-only views keep the same store. */
  reconnect?: (hub: Hub, subscriberDID: string) => void | Promise<void>
}

const ALICE = 'did:key:alice'
const BOB = 'did:key:bob'
const CAROL = 'did:key:carol'
// Readable rather than a minted 43-char base64url topicID: this suite drives the hub store
// directly and never crosses the enkaku client/server boundary, where `serve` auto-validates
// params against the protocol (which pins `topicID` to `^[A-Za-z0-9_-]{43}$`). So the pattern
// never runs against these fixtures. A suite publishing through a real client/server would have
// to mint valid base64url topicIDs — see hub-server's `fixtureTopic` helper.
const TOPIC = 'topic:log-hub-conformance'
const DELIVERY_TIMEOUT_MS = 5000

function payload(byte: number): Uint8Array {
  return new Uint8Array([byte])
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * `subscribe` is declared `Promise<void> | void`, and a double that refuses SYNCHRONOUSLY is as
 * conforming as one that rejects — a caller catching only a rejection is as broken as one catching
 * nothing. Wrapping in `Promise.resolve().then` makes both arrive as a rejection so a single
 * assertion covers each.
 */
function subscribing(
  hub: ConformanceMailboxHub,
  subscriberDID: string,
  topicID: string,
  options?: { retention?: number },
): Promise<void> {
  return toPromise(() => hub.subscribe({ subscriberDID, topicID, ...options }))
}

/**
 * Read up to `limit` messages off a receive subscription, giving up after `timeoutMs` of silence.
 * Expected deliveries from a storage-backed polling adapter need a longer bound than silence checks.
 */
async function drain(
  subscription: ConformanceReceiveSubscription,
  limit: number,
  timeoutMs = 50,
): Promise<Array<StoredMessage>> {
  const iterator = subscription[Symbol.asyncIterator]()
  const collected: Array<StoredMessage> = []
  // Closed only when giving up early (timeout, or the source ending), so a poll-loop hub stops
  // polling. A full read is left OPEN on purpose: a hub whose ack is scoped to the still-open claim
  // on THIS subscription (a `mux.mailbox`-shaped hub, not just a DID-keyed fake) needs the caller
  // free to ack what `drain` collected; closing first would abandon it before the ack runs.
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

/**
 * The clauses a `MailboxHub` can answer for. Every `LogHub` runs these too
 * (see {@link testLogHubConformance}).
 */
export function testMailboxHubConformance<Hub extends ConformanceMailboxHub>(
  params: MailboxHubConformanceParams<Hub>,
): void {
  const { createHub, maxRetention, maxDepth, label } = params

  describe(`${label}: MailboxHub conformance`, () => {
    test('a publish is not echoed to its sender', async () => {
      const hub = await createHub({ maxRetention, maxDepth })
      await subscribing(hub, ALICE, TOPIC)
      await subscribing(hub, BOB, TOPIC)
      const toAlice = hub.receive({ subscriberDID: ALICE })
      const toBob = hub.receive({ subscriberDID: BOB })

      await hub.publish({ senderDID: ALICE, topicID: TOPIC, payload: payload(1) })

      // The real store builds recipients as "current subscribers MINUS the sender". A hub that
      // echoes lets a component whose correctness turns on receiving its own publish — a gather
      // counting its own reply toward a quorum, a client confirming a publish by observing it
      // arrive — pass here and deliver nothing in production.
      expect(await drain(toAlice, 1)).toEqual([])
      // ...and the control: the echo is absent because the sender is excluded, not because the
      // hub delivered nothing at all.
      expect(
        (await drain(toBob, 1, DELIVERY_TIMEOUT_MS)).map((message) => message.senderDID),
      ).toEqual([ALICE])
    })

    test('sequenceIDs are lexicographically ordered across the 9 to 10 boundary', async () => {
      const hub = await createHub({ maxRetention, maxDepth })
      await subscribing(hub, BOB, TOPIC)

      const minted: Array<string> = []
      for (let index = 0; index < 11; index++) {
        const { sequenceID } = await hub.publish({
          senderDID: ALICE,
          topicID: TOPIC,
          payload: payload(index),
        })
        minted.push(sequenceID)
      }

      // Every comparison a caller makes on a sequenceID is a STRING comparison: `after` as an
      // exclusive cursor, a cursor against `head` and `oldest`. A bare decimal counter types fine
      // and silently inverts at the 9→10 boundary ("10" < "9"), so the tenth frame is invisible to
      // a cursor parked on the ninth. Sorting must be a no-op.
      expect([...minted].sort()).toEqual(minted)
      for (let index = 1; index < minted.length; index++) {
        const prev = minted[index - 1]
        const curr = minted[index]
        expect(prev !== undefined && curr !== undefined && curr > prev).toBe(true)
      }
    })

    test('a subscribe above the hub maximum is refused, never clamped', async () => {
      const hub = await createHub({ maxRetention, maxDepth })

      // Refused, never clamped: the contract says so in as many words
      // (`hub-tunnel/src/transport.ts`, `HubSubscribeOptions.retention`). A silent downgrade
      // strands a peer that believed it had asked for more.
      await expect(subscribing(hub, BOB, TOPIC, { retention: maxRetention + 1 })).rejects.toThrow(
        RetentionExceededError,
      )
    })

    test('a subscribe exactly at the hub maximum is accepted', async () => {
      const hub = await createHub({ maxRetention, maxDepth })

      // The boundary is inclusive, and it matters: the app lane's default retention sits exactly
      // ON the store's default ceiling. A hub refusing at the boundary rejects every default peer.
      await expect(subscribing(hub, BOB, TOPIC, { retention: maxRetention })).resolves.not.toThrow()

      // ACCEPTED, not merely un-refused. Not throwing is what a store that silently registered
      // nothing also does, and a peer that is not a subscriber of its own topic receives nothing
      // and is told nothing — the same silent downgrade the clause above forbids for clamping.
      // Proved through the subscription's own consequence rather than through a registry read:
      // a frame published to the topic has to reach the subscriber it was accepted for.
      const toBob = hub.receive({ subscriberDID: BOB })
      await hub.publish({ senderDID: ALICE, topicID: TOPIC, payload: payload(1) })
      expect(
        (await drain(toBob, 1, DELIVERY_TIMEOUT_MS)).map((message) => message.topicID),
      ).toEqual([TOPIC])
    })
  })
}

/** The MailboxHub clauses plus the ones that need a readable log. */
export function testLogHubConformance<Hub extends ConformanceLogHub>(
  params: MailboxHubConformanceParams<Hub>,
): void {
  const { createHub, maxRetention, maxDepth, label } = params

  testMailboxHubConformance(params)

  describe(`${label}: LogHub conformance`, () => {
    test('independent retained topics have independent heads and cursors', async () => {
      const hub = await createHub({ maxRetention, maxDepth })
      const checkpointTopicID = `${TOPIC}:checkpoint`
      for (const topicID of [TOPIC, checkpointTopicID]) await subscribing(hub, BOB, topicID)
      const commit = await hub.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'log',
        expectedHead: null,
      })
      const commitHeadBeforeCheckpoint = (
        await hub.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      ).head
      const checkpoint = await hub.publish({
        senderDID: ALICE,
        topicID: checkpointTopicID,
        payload: new Uint8Array([0, 255, 128, 0]),
        retain: 'log',
      })
      const commitHeadAfterCheckpoint = (
        await hub.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      ).head
      expect(commitHeadAfterCheckpoint).toBe(commitHeadBeforeCheckpoint)
      const nextCommit = await hub.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(2),
        retain: 'log',
        expectedHead: commit.sequenceID,
      })
      const nextCheckpoint = await hub.publish({
        senderDID: ALICE,
        topicID: checkpointTopicID,
        payload: payload(3),
        retain: 'log',
      })
      const commits = await hub.fetchTopic({
        subscriberDID: BOB,
        topicID: TOPIC,
        after: commit.sequenceID,
      })
      expect(commits.messages.map((message) => message.sequenceID)).toEqual([nextCommit.sequenceID])
      expect(commits.head).toBe(nextCommit.sequenceID)
      const checkpoints = await hub.fetchTopic({ subscriberDID: BOB, topicID: checkpointTopicID })
      expect(checkpoints.messages.map((message) => message.sequenceID)).toEqual([
        checkpoint.sequenceID,
        nextCheckpoint.sequenceID,
      ])
      expect(checkpoints.messages[0]?.payload).toEqual(new Uint8Array([0, 255, 128, 0]))
      expect(checkpoints.messages.every((message) => message.topicID === checkpointTopicID)).toBe(
        true,
      )
      expect(checkpoints.head).toBe(nextCheckpoint.sequenceID)
      const resumed = await hub.fetchTopic({
        subscriberDID: BOB,
        topicID: checkpointTopicID,
        after: checkpoint.sequenceID,
      })
      expect(resumed.messages.map((message) => message.sequenceID)).toEqual([
        nextCheckpoint.sequenceID,
      ])
    })

    test('checkpoint dedup survives unrelated topic writes', async () => {
      const hub = await createHub({ maxRetention, maxDepth })
      const checkpointTopicID = `${TOPIC}:checkpoint`
      for (const topicID of [TOPIC, checkpointTopicID]) await subscribing(hub, BOB, topicID)
      const checkpoint = {
        senderDID: ALICE,
        topicID: checkpointTopicID,
        payload: payload(255),
        retain: 'log' as const,
        publishID: 'checkpoint-installation',
      }
      const firstPublish = await hub.publish(checkpoint)
      const commit = await hub.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'log',
        publishID: 'commit-installation',
      })
      const replayedPublish = await hub.publish(checkpoint)
      expect(replayedPublish.sequenceID).toBe(firstPublish.sequenceID)
      const checkpoints = await hub.fetchTopic({ subscriberDID: BOB, topicID: checkpointTopicID })
      expect(checkpoints.messages.map((message) => message.sequenceID)).toEqual([
        firstPublish.sequenceID,
      ])
      expect(checkpoints.head).toBe(firstPublish.sequenceID)
      const commits = await hub.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      expect(commits.messages.map((message) => message.sequenceID)).toEqual([commit.sequenceID])
      expect(commits.head).toBe(commit.sequenceID)
    })

    test('retained checkpoint replay survives reconnect', async () => {
      const hub = await createHub({ maxRetention, maxDepth })
      const topicID = `${TOPIC}:checkpoint`
      const retention = Math.min(604_800, maxRetention)
      await subscribing(hub, BOB, topicID, { retention })
      const initial = hub.receive({ subscriberDID: BOB })
      const first = await hub.publish({
        senderDID: ALICE,
        topicID,
        payload: payload(255),
        retain: 'log',
      })
      expect(await drain(initial, 1, DELIVERY_TIMEOUT_MS)).toHaveLength(1)
      initial.return?.()
      await params.reconnect?.(hub, BOB)
      const second = await hub.publish({
        senderDID: ALICE,
        topicID,
        payload: payload(128),
        retain: 'log',
      })
      await subscribing(hub, BOB, topicID, { retention })
      const replay = await hub.fetchTopic({ subscriberDID: BOB, topicID })
      expect(replay.messages.map((message) => message.sequenceID)).toEqual([
        first.sequenceID,
        second.sequenceID,
      ])
      expect(replay.messages.map((message) => message.payload)).toEqual([
        payload(255),
        payload(128),
      ])
      expect(replay.head).toBe(second.sequenceID)
      expect(replay.gap).toBe(false)
      const resumed = await hub.fetchTopic({ subscriberDID: BOB, topicID, after: first.sequenceID })
      expect(resumed.messages.map((message) => message.sequenceID)).toEqual([second.sequenceID])
    })

    test('publishes become visible across topics before acknowledgement returns', async () => {
      const hub = await createHub({ maxRetention, maxDepth })
      const other = `${TOPIC}:other`
      await subscribing(hub, BOB, TOPIC)
      await subscribing(hub, BOB, other)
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
      await subscribing(hub, BOB, TOPIC)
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
      await subscribing(hub, ALICE, TOPIC)
      await hub.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'log',
      })

      // The hub gates a topic pull on the caller's own subscription. This is what turns a
      // swallowed subscribe failure into a permanent stall rather than a degraded read, so a
      // double that serves anyone cannot show the stall at all.
      await expect(hub.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })).rejects.toThrow(
        NotSubscribedError,
      )
    })

    test('a refused subscribe leaves no subscription behind', async () => {
      const hub = await createHub({ maxRetention, maxDepth })
      await expect(subscribing(hub, BOB, TOPIC, { retention: maxRetention + 1 })).rejects.toThrow(
        RetentionExceededError,
      )

      // "Refused, never clamped" is a claim about state, not just about the throw: a hub that
      // threw AND subscribed at its ceiling would pass the throw clause while leaving the caller
      // believing it holds a retention it does not.
      await expect(hub.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })).rejects.toThrow(
        NotSubscribedError,
      )
    })

    test('a mailbox publish is delivered, stays out of the log, and does not move the head', async () => {
      const hub = await createHub({ maxRetention, maxDepth })
      await subscribing(hub, BOB, TOPIC)
      const { sequenceID: logged } = await hub.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'log',
      })
      await hub.publish({ senderDID: ALICE, topicID: TOPIC, payload: payload(2) })

      // A mailbox frame in the log would be a position the head can never equal: a reader whose
      // cursor lands on it loses every compare-and-set anchored there, forever.
      const result = await hub.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      expect(result.messages.map((message) => message.sequenceID)).toEqual([logged])
      expect(result.head).toBe(logged)
    })

    test('two publishes at the same head: one accepted, one refused, nothing stored for the loser', async () => {
      const hub = await createHub({ maxRetention, maxDepth })
      await subscribing(hub, BOB, TOPIC)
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
      ).rejects.toThrow(HeadMismatchError)

      // A loser leaves the log, the head and the sequence exactly as it found them. A hub that
      // accepted both is a forked log, which no peer-side rule below it can repair.
      const result = await hub.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      expect(result.messages.map((message) => message.sequenceID)).toEqual([first])
      expect(result.head).toBe(first)
    })

    test('a replayed publishID returns the original sequenceID and appends nothing', async () => {
      const hub = await createHub({ maxRetention, maxDepth })
      await subscribing(hub, BOB, TOPIC)
      const { sequenceID: first } = await hub.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'log',
        expectedHead: null,
        publishID: 'publish-1',
      })

      // The dedup check comes BEFORE the compare-and-set, and the order is the contract: a replay
      // carries the expectedHead the caller journalled, which its own accepted publish made stale.
      // Comparing first would tell a peer its commit was lost when it had landed.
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
      await subscribing(hub, BOB, TOPIC)

      const { sequenceID: original } = await hub.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'log',
        publishID: 'publish-original',
      })

      // A capture-and-replay, not a publishID replay: the same bytes re-sent by somebody who
      // merely OBSERVED them, under a publishID the original publisher never used. No
      // expectedHead — the replayer is not doing a compare-and-set, it is appending.
      const { sequenceID: replayed } = await hub.publish({
        senderDID: CAROL,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'log',
        publishID: 'publish-replay',
      })

      // A floor, not "strictly greater": content-deduplication handing back the original is
      // equally safe. `@kumiai/rpc`'s commit lane resolves two commits at one epoch by sequenceID
      // order — lower stands, higher is stepped over — so a replay landing BELOW an applied frame
      // would heal every peer that applied the original, once per replay.
      expect(replayed >= original).toBe(true)
    })

    test('a pushed log frame names its place in the log, and a pushed mailbox frame names none', async () => {
      const hub = await createHub({ maxRetention, maxDepth })
      await subscribing(hub, ALICE, TOPIC)
      await subscribing(hub, BOB, TOPIC)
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

      const pushed = await drain(toBob, 3, DELIVERY_TIMEOUT_MS)
      expect(pushed).toHaveLength(3)

      // A push otherwise says only where the frame sits in THIS recipient's delivery queue, which
      // is a different sequence from the topic's log — it carries the mailbox frame below, skips
      // the recipient's own frames, and empties as it is acked. A recipient holding a durable log
      // cursor cannot derive the log position from it and must not guess: the store assigned both,
      // so the store is what says. Without this a peer either re-reads its whole log on every
      // restart or crosses the two sequences and loses messages for good.
      const log = await hub.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      expect(log.messages.map((message) => message.sequenceID)).toEqual([first, second])
      expect(pushed[0]?.logPosition).toBe(first)
      expect(pushed[2]?.logPosition).toBe(second)

      // ABSENT on the mailbox frame, not empty and not zero. It has no place in any log, and a
      // falsy placeholder is a position a cursor would happily move to — past every log frame
      // below it.
      expect(pushed[1]?.logPosition).toBeUndefined()
    })

    test('a log topic trims itself once its depth bound is exceeded', async () => {
      const hub = await createHub({ maxRetention, maxDepth })
      await subscribing(hub, BOB, TOPIC)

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

      // A hub that retains unconditionally never produces a cursor below `oldest` on its own, so
      // every path that must cope with a trimmed log — commit-lane pull, journal replay, the app
      // lane's below-retention notice — is only ever reached by a test that remembered to arrange
      // one by hand. A peer returning after `maxDepth` commits is a real state; a double that
      // cannot reach it hides whatever the peer does there.
      const result = await hub.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      expect(result.messages).toHaveLength(maxDepth)
      expect(result.oldest).toBe(minted[1])
      // The head names the last accepted log publish and outlives the frames a trim removes.
      expect(result.head).toBe(minted[minted.length - 1])
      // The evicted frame is gone from the log, not merely hidden behind a cursor.
      expect(result.messages.map((message) => message.sequenceID)).not.toContain(minted[0])
    })
  })
}

export type MailboxAckConformanceParamsRedeliverParams<Hub extends ConformanceMailboxHub> = {
  hub: Hub
  subscriberDID: string
}

/** Params for {@link testMailboxAckConformance}: the base params plus the required redelivery hook. */
export type MailboxAckConformanceParams<Hub extends ConformanceMailboxHub> =
  MailboxHubConformanceParams<Hub> & {
    /**
     * Trigger the hub's reconnect-backlog replay for `subscriberDID` — re-delivering retained,
     * unacked frames as a real reconnect would. Required: without a hub that actually redelivers,
     * "not redelivered" passes vacuously against one that never redelivers anything.
     */
    redeliver: (params: MailboxAckConformanceParamsRedeliverParams<Hub>) => void | Promise<void>
  }

/** Params for {@link testAckConformance}: the base params plus the required redelivery hook. */
export type AckConformanceParams<Hub extends ConformanceLogHub> = MailboxAckConformanceParams<Hub>

/**
 * The redelivery clause a hub that DECLARES an `ack` must answer for — needs only
 * `subscribe`/`publish`/`receive`, so a `MailboxHub`-shaped subject (no readable log) can opt in.
 * Opt-in and separate from {@link testMailboxHubConformance}: `ack?` is optional, so folding it in
 * would let a hub with no ack pass vacuously — the exact shape that let a severed relay survive a
 * suite built to catch drift.
 */
export function testMailboxAckConformance<Hub extends ConformanceMailboxHub>(
  params: MailboxAckConformanceParams<Hub>,
): void {
  const { createHub, maxRetention, maxDepth, label, redeliver } = params

  describe(`${label}: mailbox ack conformance`, () => {
    test('an acked mailbox frame is not redelivered to a fresh receive', async () => {
      const hub = await createHub({ maxRetention, maxDepth })
      await subscribing(hub, BOB, TOPIC)
      const subscription = hub.receive({ subscriberDID: BOB, topicID: TOPIC })
      await hub.publish({ senderDID: ALICE, topicID: TOPIC, payload: payload(1) })
      // Unacked control, published alongside the acked frame: without it, a redeliver that does
      // nothing at all would also make this clause pass.
      await hub.publish({ senderDID: ALICE, topicID: TOPIC, payload: payload(2) })

      const delivered = await drain(subscription, 2, DELIVERY_TIMEOUT_MS)
      expect(delivered).toHaveLength(2)
      // Asserted, not guarded: opting into this suite is the claim that this hub has an ack.
      expect(subscription.ack).toBeDefined()
      await subscription.ack?.(delivered[0]?.sequenceID as string)

      // The mailbox class is delivery-derived: the last ack frees it. A hub that redelivers an
      // acked frame hands a peer the same message on every reconnect for the retention window.
      const replayed = hub.receive({ subscriberDID: BOB, topicID: TOPIC })
      await redeliver({ hub, subscriberDID: BOB })
      const backlog = await drain(replayed, 1, DELIVERY_TIMEOUT_MS)
      expect(backlog.map((message) => message.sequenceID)).toEqual([delivered[1]?.sequenceID])
    })
  })
}

/**
 * The log-survives-ack clause a hub that DECLARES an `ack` must answer for — needs `fetchTopic`, so
 * it stays `LogHub`-shaped. Opt-in like {@link testMailboxAckConformance}, so it can't pass vacuously.
 */
export function testLogAckConformance<Hub extends ConformanceLogHub>(
  params: MailboxHubConformanceParams<Hub>,
): void {
  const { createHub, maxRetention, maxDepth, label } = params

  describe(`${label}: log ack conformance`, () => {
    test('checkpoint dedup survives acknowledgement and unrelated topic writes', async () => {
      const hub = await createHub({ maxRetention, maxDepth })
      const topicID = `${TOPIC}:checkpoint`
      for (const topic of [TOPIC, topicID]) await subscribing(hub, BOB, topic)
      const subscription = hub.receive({ subscriberDID: BOB })
      try {
        const checkpoint = {
          senderDID: ALICE,
          topicID,
          payload: new Uint8Array([0, 255, 128]),
          retain: 'log' as const,
          publishID: 'checkpoint-ack',
        }
        const firstPublish = await hub.publish(checkpoint)
        const delivered = await drain(subscription, 1, DELIVERY_TIMEOUT_MS)
        expect(delivered).toHaveLength(1)
        expect(subscription.ack).toBeDefined()
        await subscription.ack?.(delivered[0]?.sequenceID as string)
        const commit = await hub.publish({
          senderDID: ALICE,
          topicID: TOPIC,
          payload: payload(1),
          retain: 'log',
          publishID: 'unrelated-commit',
        })
        const replayedPublish = await hub.publish(checkpoint)
        expect(replayedPublish.sequenceID).toBe(firstPublish.sequenceID)
        const checkpoints = await hub.fetchTopic({ subscriberDID: BOB, topicID })
        expect(checkpoints.messages.map((message) => message.sequenceID)).toEqual([
          firstPublish.sequenceID,
        ])
        expect(checkpoints.messages[0]?.payload).toEqual(checkpoint.payload)
        expect(checkpoints.head).toBe(firstPublish.sequenceID)
        const commits = await hub.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
        expect(commits.messages.map((message) => message.sequenceID)).toEqual([commit.sequenceID])
        expect(commits.head).toBe(commit.sequenceID)
      } finally {
        subscription.return?.()
      }
    })

    test('a log frame survives every ack', async () => {
      const hub = await createHub({ maxRetention, maxDepth })
      await subscribing(hub, BOB, TOPIC)
      const subscription = hub.receive({ subscriberDID: BOB, topicID: TOPIC })
      const { sequenceID: logged } = await hub.publish({
        senderDID: ALICE,
        topicID: TOPIC,
        payload: payload(1),
        retain: 'log',
      })

      const delivered = await drain(subscription, 1, DELIVERY_TIMEOUT_MS)
      expect(delivered).toHaveLength(1)
      expect(subscription.ack).toBeDefined()
      await subscription.ack?.(delivered[0]?.sequenceID as string)

      // An ack frees a DELIVERY, not a log entry — else the member invited tomorrow can't apply the
      // commits landing today.
      const result = await hub.fetchTopic({ subscriberDID: BOB, topicID: TOPIC })
      expect(result.messages.map((message) => message.sequenceID)).toEqual([logged])
      expect(result.head).toBe(logged)
    })
  })
}

/**
 * Composite for a `LogHub`-shaped double: both clauses. {@link testMailboxAckConformance} and
 * {@link testLogAckConformance} are the finer-grained entry points a `MailboxHub`-shaped subject
 * (no `fetchTopic`) uses instead.
 */
export function testAckConformance<Hub extends ConformanceLogHub>(
  params: AckConformanceParams<Hub>,
): void {
  testMailboxAckConformance(params)
  testLogAckConformance(params)
}
