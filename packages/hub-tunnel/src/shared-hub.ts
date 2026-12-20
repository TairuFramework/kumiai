import type { StoredMessage } from '@kumiai/hub-protocol'

import { BackpressureError } from './errors.js'
import type {
  HubBaseReceiveParams,
  HubPublishParams,
  HubReceiveSubscription,
  LogHub,
  MailboxHub,
} from './transport.js'

export type SharedHubParams<Hub extends MailboxHub = MailboxHub> = {
  hub: Hub
  hubStoreID?: string
  inboxCapacity?: number
}

export type SharedHub<Hub extends MailboxHub = MailboxHub> = {
  hub: Hub
  createView: (params?: { hubStoreID?: string }) => Hub
  dispose: () => void
}

type Claim = {
  sequenceID: string
  holders: Set<Sink>
}

type Sink = {
  accepts: (topicID: string) => boolean
  buffers: (topicID: string) => boolean
  ended: boolean
  controller: ReadableStreamDefaultController<StoredMessage>
  pending: Map<string, Claim>
  stopped: boolean
  failure?: { error: unknown }
}

type Lane = {
  subscriberDID: string
  subscription: HubReceiveSubscription
  iterator: AsyncIterator<StoredMessage>
  sinks: Set<Sink>
  unmatched: Map<string, StoredMessage>
  stopped: boolean
}

export function createSharedHub(params: SharedHubParams<LogHub>): SharedHub<LogHub>
export function createSharedHub(params: SharedHubParams): SharedHub
export function createSharedHub({
  hub,
  inboxCapacity = 1024,
  hubStoreID,
}: SharedHubParams<MailboxHub | LogHub>): SharedHub<MailboxHub | LogHub> {
  if (!Number.isSafeInteger(inboxCapacity) || inboxCapacity < 1) {
    throw new Error('Shared hub inbox capacity must be a positive integer')
  }
  const assertExpectation = (expected = hubStoreID): void => {
    if (expected != null && hub.connectionGate?.expectedStoreID !== expected) {
      throw new Error('Shared hub store expectation conflicts with the connection gate')
    }
  }
  assertExpectation()
  const lanes = new Map<string, Lane>()
  const consumers = new Map<Sink, Lane>()
  let disposed = false

  type StopSinkParams = {
    lane: Lane
    sink: Sink
    failure?: { error: unknown }
  }

  const stopSink = ({ lane, sink, failure }: StopSinkParams): void => {
    if (sink.stopped) return
    sink.stopped = true
    sink.failure = failure
    lane.sinks.delete(sink)
    consumers.delete(sink)
    for (const [sequenceID, message] of lane.unmatched) {
      if (![...lane.sinks].some((other) => other.buffers(message.topicID))) {
        lane.unmatched.delete(sequenceID)
      }
    }
    for (const claim of sink.pending.values()) {
      for (const holder of claim.holders) holder.pending.delete(claim.sequenceID)
      claim.holders.clear()
    }
    sink.pending.clear()
    if (failure != null) sink.controller.error(failure.error)
    else if (!sink.ended) sink.controller.close()
    if (lane.sinks.size === 0) stopLane({ lane })
  }

  type StopLaneParams = {
    lane: Lane
    failure?: { error: unknown }
    drainQueued?: boolean
  }

  const stopLane = ({ lane, failure, drainQueued = false }: StopLaneParams): void => {
    if (lane.stopped) return
    lane.stopped = true
    if (lanes.get(lane.subscriberDID) === lane) lanes.delete(lane.subscriberDID)
    lane.unmatched.clear()
    for (const sink of lane.sinks) {
      if (drainQueued) {
        sink.ended = true
        sink.controller.close()
      } else {
        stopSink({ lane, sink, failure })
      }
    }
    try {
      const closed =
        lane.subscription.return != null ? lane.subscription.return() : lane.iterator.return?.()
      void Promise.resolve(closed).catch(() => {})
    } catch {}
  }

  const deliver = (lane: Lane, message: StoredMessage): void => {
    const sinks = [...lane.sinks].filter((sink) => sink.accepts(message.topicID))
    if (sinks.length === 0) {
      if (![...lane.sinks].some((sink) => sink.buffers(message.topicID))) return
      lane.unmatched.set(message.sequenceID, message)
      if (lane.unmatched.size > inboxCapacity) {
        const oldest = lane.unmatched.keys().next().value
        if (oldest != null) lane.unmatched.delete(oldest)
      }
      return
    }
    const claim: Claim = { sequenceID: message.sequenceID, holders: new Set(sinks) }
    if (lane.subscription.ack != null) {
      for (const sink of sinks) sink.pending.set(message.sequenceID, claim)
    }
    for (const sink of sinks) {
      if ((sink.controller.desiredSize ?? 0) <= 0 || sink.pending.size > inboxCapacity) {
        stopSink({
          lane,
          sink,
          failure: {
            error: new BackpressureError(`Shared hub inbox capacity exceeded: ${inboxCapacity}`),
          },
        })
      } else {
        sink.controller.enqueue(message)
      }
    }
  }

  const replay = (subscriberDID: string): void => {
    const lane = lanes.get(subscriberDID)
    if (lane == null) return
    for (const [sequenceID, message] of lane.unmatched) {
      if (![...lane.sinks].some((sink) => sink.accepts(message.topicID))) continue
      lane.unmatched.delete(sequenceID)
      deliver(lane, message)
    }
  }

  const drain = async (lane: Lane): Promise<void> => {
    try {
      while (!lane.stopped) {
        const result = await lane.iterator.next()
        if (lane.stopped) return
        if (result.done) break
        deliver(lane, result.value)
      }
      stopLane({ lane, drainQueued: true })
    } catch (error) {
      stopLane({ lane, failure: { error } })
    }
  }

  type ReceiveParams = {
    subscription: HubBaseReceiveParams
    accepts?: (topicID: string) => boolean
    bufferUnmatched?: boolean
  }

  const receive = ({
    subscription: { subscriberDID, topicID },
    accepts = () => true,
    bufferUnmatched = false,
  }: ReceiveParams): HubReceiveSubscription => {
    if (disposed) throw new Error('Shared hub is disposed')
    let lane = lanes.get(subscriberDID)
    const starting = lane == null
    if (lane == null) {
      const subscription = hub.receive({ subscriberDID })
      lane = {
        subscriberDID,
        subscription,
        iterator: subscription[Symbol.asyncIterator](),
        sinks: new Set(),
        unmatched: new Map(),
        stopped: false,
      }
      lanes.set(subscriberDID, lane)
    }
    const current = lane
    let sink: Sink | undefined
    const stream = new ReadableStream<StoredMessage>(
      {
        start(controller) {
          sink = {
            accepts: (topic) => (topicID == null || topicID === topic) && accepts(topic),
            buffers: (topic) => bufferUnmatched && (topicID == null || topicID === topic),
            controller,
            pending: new Map(),
            stopped: false,
            ended: false,
          }
          current.sinks.add(sink)
          consumers.set(sink, current)
        },
      },
      { highWaterMark: inboxCapacity },
    )
    if (sink == null) throw new Error('Shared hub stream did not initialise')
    const consumer = sink
    const reader = stream.getReader()
    void reader.closed.catch(() => {})
    const close = (): void => stopSink({ lane: current, sink: consumer })
    const iterator: AsyncIterableIterator<StoredMessage> = {
      [Symbol.asyncIterator]() {
        return this
      },
      async next() {
        if (consumer.failure != null) throw consumer.failure.error
        if (consumer.stopped) return { done: true, value: undefined }
        const result = await reader.read()
        if (result.done) close()
        return result.done ? { done: true, value: undefined } : { done: false, value: result.value }
      },
      async return() {
        close()
        return { done: true, value: undefined }
      },
    }
    replay(subscriberDID)
    if (starting) void drain(current)
    return {
      [Symbol.asyncIterator]: () => iterator,
      return: close,
      ack: (sequenceID) => {
        const claim = consumer.pending.get(sequenceID)
        if (claim == null) return
        consumer.pending.delete(sequenceID)
        claim.holders.delete(consumer)
        if (claim.holders.size === 0) return current.subscription.ack?.(sequenceID)
      },
    }
  }

  const shared: MailboxHub | LogHub = {
    connectionGate: hub.connectionGate,
    ...(hub.info == null ? {} : { info: hub.info.bind(hub) }),
    subscribe: (subscription) => hub.subscribe(subscription),
    ...(hub.unsubscribe == null ? {} : { unsubscribe: hub.unsubscribe.bind(hub) }),
    publish: (publication: HubPublishParams) => hub.publish(publication),
    ...('fetchTopic' in hub ? { fetchTopic: hub.fetchTopic.bind(hub) } : {}),
    get chain() {
      return 'fetchTopic' in hub ? hub.chain : undefined
    },
    ...('publishSignal' in hub ? { publishSignal: hub.publishSignal } : {}),
    events: hub.events,
    receive: (subscription) => receive({ subscription }),
  }
  const createView = (params?: { hubStoreID?: string }): MailboxHub | LogHub => {
    assertExpectation(params?.hubStoreID)
    type Topic = { held: boolean; pending: Set<symbol> }
    const topics = new Map<string, Map<string, Topic>>()
    return {
      ...shared,
      get chain() {
        return 'fetchTopic' in hub ? hub.chain : undefined
      },
      subscribe: async (subscription) => {
        const { subscriberDID, topicID } = subscription
        let member = topics.get(subscriberDID)
        if (member == null) {
          member = new Map()
          topics.set(subscriberDID, member)
        }
        let topic = member.get(topicID)
        if (topic == null) {
          topic = { held: false, pending: new Set() }
          member.set(topicID, topic)
        }
        const attempt = Symbol('subscribe')
        topic.pending.add(attempt)
        replay(subscriberDID)
        try {
          await hub.subscribe(subscription)
          topic.held = true
        } finally {
          topic.pending.delete(attempt)
          if (!topic.held && topic.pending.size === 0) member.delete(topicID)
          if (member.size === 0) topics.delete(subscriberDID)
        }
      },
      ...(hub.unsubscribe == null
        ? {}
        : {
            unsubscribe: async (subscription) => {
              await hub.unsubscribe?.(subscription)
              const member = topics.get(subscription.subscriberDID)
              member?.delete(subscription.topicID)
              if (member?.size === 0) topics.delete(subscription.subscriberDID)
            },
          }),
      receive: (subscription) => {
        return receive({
          subscription,
          accepts: (topicID) => topics.get(subscription.subscriberDID)?.has(topicID) === true,
          bufferUnmatched: true,
        })
      },
    }
  }
  return {
    hub: shared,
    createView,
    dispose: () => {
      disposed = true
      for (const [sink, lane] of consumers) stopSink({ lane, sink })
    },
  }
}
