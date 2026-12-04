import type {
  AckParams,
  CountKeyPackagesParams,
  FetchKeyPackagesParams,
  FetchLastResortKeyPackageParams,
  FetchParams,
  FetchResult,
  FetchTopicParams,
  FetchTopicResult,
  GetSubscribersParams,
  HubStore,
  HubStoreEvents,
  PublishParams,
  PublishResult,
  PurgeParams,
  StoredMessage,
  StoreKeyPackageParams,
  StoreLastResortKeyPackageParams,
  SubscribeParams,
  TrimParams,
  UnsubscribeParams,
} from '@kumiai/hub-protocol'
import {
  HeadMismatchError,
  KeyPackageQuotaExceededError,
  NotSubscribedError,
  RetentionExceededError,
  SubscriptionQuotaExceededError,
} from '@kumiai/hub-protocol'
import { EventEmitter } from '@sozai/event'
import type { Now } from '@sozai/runtime'

type RetentionClass = 'log' | 'mailbox'

type LogEntry = {
  sequenceID: string
  senderDID: string
  topicID: string
  payload: Uint8Array
  storedAt: number
  retain: RetentionClass
  pendingFor: Set<string>
}

export type MemoryStoreRetention = {
  default?: number
  max?: number
}

export type MemoryStoreOptions = {
  now?: Now
  maxDepth?: number
  retention?: MemoryStoreRetention
  maxKeyPackagesPerDID?: number
  maxSubscriptionsPerDID?: number
}

const DEFAULT_MAX_DEPTH = 1000
const DEFAULT_MAX_RETENTION = 2_592_000

function formatSequenceID(counter: number): string {
  return String(counter).padStart(12, '0')
}

type StoredKeyPackage = { keyPackage: string; notAfter?: number }

function isLive(entry: StoredKeyPackage, nowSeconds: number): boolean {
  return entry.notAfter == null || entry.notAfter > nowSeconds
}

function asStoredMessage(entry: LogEntry): StoredMessage {
  return {
    sequenceID: entry.sequenceID,
    senderDID: entry.senderDID,
    topicID: entry.topicID,
    payload: entry.payload,
    ...(entry.retain === 'log' ? { logPosition: entry.sequenceID } : {}),
  }
}

export function createMemoryStore(options: MemoryStoreOptions = {}): HubStore {
  const wallNow = options.now ?? (() => Date.now())
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH
  const defaultRetention = options.retention?.default ?? 0
  const maxRetention = options.retention?.max ?? DEFAULT_MAX_RETENTION
  const maxKeyPackagesPerDID = options.maxKeyPackagesPerDID ?? 100
  const maxSubscriptionsPerDID = options.maxSubscriptionsPerDID ?? 1000
  let counter = 0
  const entries = new Map<string, LogEntry>()
  const topicLogs = new Map<string, Array<string>>()
  const heads = new Map<string, string>()
  const removedThrough = new Map<string, string>()
  const deliveries = new Map<string, Array<string>>()
  const publishRecords = new Map<string, string>()
  const subscriptions = new Map<string, Map<string, { retention: number; generation: string }>>()
  let subscriptionCounter = 0n
  const subsByDID = new Map<string, Set<string>>()
  const keyPackages = new Map<string, Array<StoredKeyPackage>>()
  const lastResortKeyPackages = new Map<string, string>()
  const events = new EventEmitter<HubStoreEvents>()

  function retentionOf(topicID: string, floor: number): number {
    let retention = Math.max(floor, defaultRetention)
    const subscribers = subscriptions.get(topicID)
    if (subscribers != null) {
      for (const requested of subscribers.values()) {
        if (requested.retention > retention) retention = requested.retention
      }
    }
    return retention
  }

  function removeEntry(sequenceID: string): void {
    const entry = entries.get(sequenceID)
    if (entry == null) return
    if (entry.retain === 'log') {
      const removed = removedThrough.get(entry.topicID)
      if (removed == null || sequenceID > removed) removedThrough.set(entry.topicID, sequenceID)
    }
    for (const recipientDID of entry.pendingFor) {
      const list = deliveries.get(recipientDID)
      if (list != null) {
        const index = list.indexOf(sequenceID)
        if (index !== -1) list.splice(index, 1)
      }
    }
    const log = topicLogs.get(entry.topicID)
    if (log != null) {
      const index = log.indexOf(sequenceID)
      if (index !== -1) log.splice(index, 1)
      if (log.length === 0) topicLogs.delete(entry.topicID)
    }
    entries.delete(sequenceID)
  }

  function dropDelivery(recipientDID: string, sequenceID: string): void {
    const list = deliveries.get(recipientDID)
    if (list != null) {
      const index = list.indexOf(sequenceID)
      if (index !== -1) list.splice(index, 1)
    }
    const entry = entries.get(sequenceID)
    if (entry == null) return
    entry.pendingFor.delete(recipientDID)
    if (entry.retain === 'mailbox' && entry.pendingFor.size === 0) {
      removeEntry(sequenceID)
    }
  }

  return {
    events,

    async publish(params: PublishParams): Promise<PublishResult> {
      const retain: RetentionClass = params.retain ?? 'mailbox'

      if (params.publishID != null) {
        const accepted = publishRecords.get(params.publishID)
        if (accepted !== undefined) {
          return { sequenceID: accepted, deduped: true, outcome: 'deduplicated', storedBytes: 0 }
        }
      }

      if (params.expectedHead !== undefined) {
        const head = heads.get(params.topicID) ?? null
        if (head !== params.expectedHead) {
          throw new HeadMismatchError(
            `Publish to ${params.topicID} expected head ${params.expectedHead ?? 'null'}, but the head is ${head ?? 'null'}`,
          )
        }
      }

      counter++
      const sequenceID = formatSequenceID(counter)
      if (params.publishID != null) {
        publishRecords.set(params.publishID, sequenceID)
      }

      if (retain === 'log') {
        heads.set(params.topicID, sequenceID)
      }

      const recipients = new Set<string>()
      const subscribers = subscriptions.get(params.topicID)
      if (subscribers != null) {
        for (const subscriberDID of subscribers.keys()) {
          if (subscriberDID !== params.senderDID) recipients.add(subscriberDID)
        }
      }

      if (retain === 'mailbox' && recipients.size === 0) {
        return { sequenceID, deduped: false, outcome: 'no-recipients', storedBytes: 0 }
      }

      const entry: LogEntry = {
        sequenceID,
        senderDID: params.senderDID,
        topicID: params.topicID,
        payload: params.payload,
        storedAt: wallNow(),
        retain,
        pendingFor: recipients,
      }
      entries.set(sequenceID, entry)

      let log = topicLogs.get(params.topicID)
      if (log == null) {
        log = []
        topicLogs.set(params.topicID, log)
      }
      log.push(sequenceID)

      for (const recipientDID of recipients) {
        let list = deliveries.get(recipientDID)
        if (list == null) {
          list = []
          deliveries.set(recipientDID, list)
        }
        list.push(sequenceID)
      }

      if (retain === 'log') {
        let logDepth = 0
        for (const id of log) {
          if (entries.get(id)?.retain === 'log') logDepth++
        }
        while (logDepth > maxDepth) {
          const oldestLog = log.find((id) => entries.get(id)?.retain === 'log')
          if (oldestLog == null) break
          removeEntry(oldestLog)
          logDepth--
        }
      }

      return {
        sequenceID,
        deduped: false,
        outcome: 'inserted',
        storedBytes: params.payload.byteLength,
      }
    },

    async fetch(params: FetchParams): Promise<FetchResult> {
      if (params.ack != null && params.ack.length > 0) {
        for (const sequenceID of params.ack) {
          dropDelivery(params.recipientDID, sequenceID)
        }
      }

      const pending = deliveries.get(params.recipientDID)
      if (pending == null || pending.length === 0) {
        return { messages: [], cursor: null }
      }

      let startIndex = pending.length
      if (params.after == null) {
        startIndex = 0
      } else {
        for (let index = 0; index < pending.length; index++) {
          const sequenceID = pending[index]
          if (sequenceID !== undefined && sequenceID > params.after) {
            startIndex = index
            break
          }
        }
      }

      const available = pending.slice(startIndex)
      const limit = params.limit ?? available.length
      const selected = available.slice(0, limit)
      const hasMore = available.length > limit

      const resultMessages: Array<StoredMessage> = []
      for (const sequenceID of selected) {
        const entry = entries.get(sequenceID)
        if (entry != null) {
          resultMessages.push(asStoredMessage(entry))
        }
      }

      const cursor = resultMessages.at(-1)?.sequenceID ?? null

      const result: FetchResult = { messages: resultMessages, cursor }
      if (hasMore) {
        result.hasMore = true
      }
      return result
    },

    async fetchTopic(params: FetchTopicParams): Promise<FetchTopicResult> {
      if (!subscriptions.get(params.topicID)?.has(params.subscriberDID)) {
        throw new NotSubscribedError(
          `${params.subscriberDID} is not a subscriber of ${params.topicID}`,
        )
      }

      const log = (topicLogs.get(params.topicID) ?? []).filter(
        (sequenceID) => entries.get(sequenceID)?.retain === 'log',
      )
      const after = params.after
      const selected = after == null ? log : log.filter((sequenceID) => sequenceID > after)
      const limited = params.limit == null ? selected : selected.slice(0, params.limit)

      const messages: Array<StoredMessage> = []
      for (const sequenceID of limited) {
        const entry = entries.get(sequenceID)
        if (entry != null) {
          messages.push(asStoredMessage(entry))
        }
      }

      return {
        messages,
        head: heads.get(params.topicID) ?? null,
        oldest: log[0] ?? null,
        gap:
          removedThrough.has(params.topicID) &&
          (after == null || (removedThrough.get(params.topicID) as string) > after),
      }
    },

    async trim(params: TrimParams): Promise<void> {
      const log = topicLogs.get(params.topicID)
      if (log == null) return
      for (const sequenceID of [...log]) {
        if (sequenceID < params.before && entries.get(sequenceID)?.retain === 'log') {
          removeEntry(sequenceID)
        }
      }
    },

    async ack(params: AckParams): Promise<void> {
      for (const sequenceID of params.sequenceIDs) {
        dropDelivery(params.recipientDID, sequenceID)
      }
    },

    async purge(params: PurgeParams): Promise<Array<string>> {
      const now = wallNow()
      const purgedIDs: Array<string> = []
      const retainedTopics = new Set<string>()
      for (const [sequenceID, entry] of entries) {
        if (entry.retain === 'log' && retainedTopics.has(entry.topicID)) continue
        const retention = retentionOf(entry.topicID, params.olderThan)
        if (entry.storedAt <= now - retention * 1000) {
          purgedIDs.push(sequenceID)
        } else if (entry.retain === 'log') {
          retainedTopics.add(entry.topicID)
        }
      }
      for (const sequenceID of purgedIDs) {
        removeEntry(sequenceID)
      }
      if (purgedIDs.length > 0) {
        await events.emit('purge', { sequenceIDs: purgedIDs })
      }
      return purgedIDs
    },

    async subscribe(params: SubscribeParams): Promise<string> {
      const requested = params.retention ?? defaultRetention
      if (requested > maxRetention) {
        throw new RetentionExceededError(
          `Requested retention of ${requested}s exceeds the maximum of ${maxRetention}s`,
        )
      }

      const held = subsByDID.get(params.subscriberDID)
      const alreadyHeld = held?.has(params.topicID) ?? false
      if (!alreadyHeld && (held?.size ?? 0) >= maxSubscriptionsPerDID) {
        throw new SubscriptionQuotaExceededError(
          `DID ${params.subscriberDID} exceeds the maximum of ${maxSubscriptionsPerDID} subscriptions`,
        )
      }

      let subscribers = subscriptions.get(params.topicID)
      if (subscribers == null) {
        subscribers = new Map()
        subscriptions.set(params.topicID, subscribers)
      }
      const generation = String(++subscriptionCounter)
      subscribers.set(params.subscriberDID, { retention: requested, generation })

      let ownTopics = subsByDID.get(params.subscriberDID)
      if (ownTopics == null) {
        ownTopics = new Set()
        subsByDID.set(params.subscriberDID, ownTopics)
      }
      ownTopics.add(params.topicID)
      return generation
    },

    async unsubscribe({
      subscriberDID,
      topicID,
      expectedGeneration,
    }: UnsubscribeParams): Promise<boolean> {
      const subscribers = subscriptions.get(topicID)
      const current = subscribers?.get(subscriberDID)
      if (expectedGeneration != null && current?.generation !== expectedGeneration) return false
      const removed = current != null
      if (subscribers != null) {
        subscribers.delete(subscriberDID)
        if (subscribers.size === 0) {
          subscriptions.delete(topicID)
        }
      }
      const ownTopics = subsByDID.get(subscriberDID)
      if (ownTopics != null) {
        ownTopics.delete(topicID)
        if (ownTopics.size === 0) subsByDID.delete(subscriberDID)
      }
      const pending = deliveries.get(subscriberDID)
      if (pending != null) {
        for (const sequenceID of [...pending]) {
          if (entries.get(sequenceID)?.topicID === topicID) {
            dropDelivery(subscriberDID, sequenceID)
          }
        }
      }
      return removed
    },

    async getSubscribers({ topicID }: GetSubscribersParams): Promise<Array<string>> {
      const subscribers = subscriptions.get(topicID)
      return subscribers == null ? [] : [...subscribers.keys()]
    },

    async storeKeyPackage({
      ownerDID,
      keyPackage,
      notAfter,
    }: StoreKeyPackageParams): Promise<void> {
      let packages = keyPackages.get(ownerDID)
      if (packages == null) {
        packages = []
        keyPackages.set(ownerDID, packages)
      }
      const nowSeconds = Math.floor(wallNow() / 1000)
      const live = packages.filter((entry) => isLive(entry, nowSeconds))
      if (live.length !== packages.length) {
        packages.length = 0
        packages.push(...live)
      }
      if (packages.length >= maxKeyPackagesPerDID) {
        throw new KeyPackageQuotaExceededError(
          `DID ${ownerDID} exceeds the maximum of ${maxKeyPackagesPerDID} stored key packages`,
        )
      }
      packages.push({ keyPackage, ...(notAfter != null ? { notAfter } : {}) })
    },

    async fetchKeyPackages({ ownerDID, count }: FetchKeyPackagesParams): Promise<Array<string>> {
      const packages = keyPackages.get(ownerDID)
      if (packages == null || packages.length === 0) return []
      const nowSeconds = Math.floor(wallNow() / 1000)
      const served: Array<string> = []
      const n = count ?? 1
      while (packages.length > 0 && served.length < n) {
        const entry = packages.shift() as StoredKeyPackage
        if (isLive(entry, nowSeconds)) served.push(entry.keyPackage)
      }
      return served
    },

    async countKeyPackages({ ownerDID }: CountKeyPackagesParams): Promise<number> {
      const packages = keyPackages.get(ownerDID)
      if (packages == null) return 0
      const nowSeconds = Math.floor(wallNow() / 1000)
      return packages.filter((entry) => isLive(entry, nowSeconds)).length
    },

    async storeLastResortKeyPackage({
      ownerDID,
      keyPackage,
    }: StoreLastResortKeyPackageParams): Promise<void> {
      lastResortKeyPackages.set(ownerDID, keyPackage)
    },

    async fetchLastResortKeyPackage({
      ownerDID,
    }: FetchLastResortKeyPackageParams): Promise<string | null> {
      return lastResortKeyPackages.get(ownerDID) ?? null
    },
  }
}
