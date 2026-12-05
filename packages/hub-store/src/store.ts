import type { Adapter } from '@hozon/adapter'
import type { Kysely } from '@hozon/db'
import { sql, withStoreTransaction } from '@hozon/db'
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
  OccupancyRow,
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

import type { HubTables } from './tables.js'

export type HubStoreOptions = {
  now?: Now
  defaultRetention?: number
  maxRetention?: number
  maxDepth?: number
  maxKeyPackagesPerDID?: number
  maxSubscriptionsPerDID?: number
}

const PUBLISH_ID_RETENTION_SECONDS = 365 * 24 * 60 * 60

const DELETE_CHUNK_SIZE = 500

const DEFAULT_MAX_KEY_PACKAGES_PER_DID = 100
const DEFAULT_MAX_SUBSCRIPTIONS_PER_DID = 1000

function toBytes(value: Uint8Array): Uint8Array {
  return new Uint8Array(value as unknown as ArrayLike<number>)
}

export type CreateHubStoreParams = {
  db: Kysely<HubTables>
  adapter: Adapter
  options?: HubStoreOptions
}

export type HubSubscriptionReaper = {
  purgeSubscriptions(params: {
    olderThan: number
  }): Promise<Array<{ topicID: string; subscriberDID: string }>>
}

export type SQLHubStore = HubStore &
  HubSubscriptionReaper & {
    occupancy(): Promise<Array<OccupancyRow>>
    storeID(): Promise<string>
  }

export function createHubStore(params: CreateHubStoreParams): SQLHubStore {
  const { db, adapter, options = {} } = params
  const wallNow = options.now ?? (() => Date.now())
  const nowSeconds = (): number => Math.floor(wallNow() / 1000)
  const defaultRetention = options.defaultRetention ?? 0
  const maxRetention = options.maxRetention ?? 30 * 24 * 60 * 60
  const maxDepth = options.maxDepth ?? 1000
  const maxKeyPackagesPerDID = options.maxKeyPackagesPerDID ?? DEFAULT_MAX_KEY_PACKAGES_PER_DID
  const maxSubscriptionsPerDID = options.maxSubscriptionsPerDID ?? DEFAULT_MAX_SUBSCRIPTIONS_PER_DID

  const events = new EventEmitter<HubStoreEvents>()

  function readSnapshot<Result>(fn: (trx: Kysely<HubTables>) => Promise<Result>): Promise<Result> {
    return db.isTransaction
      ? fn(db)
      : db.transaction().setIsolationLevel('repeatable read').execute(fn)
  }

  async function deleteFrames(
    executor: Kysely<HubTables>,
    sequenceIDs: Array<string>,
  ): Promise<void> {
    for (let index = 0; index < sequenceIDs.length; index += DELETE_CHUNK_SIZE) {
      const chunk = sequenceIDs.slice(index, index + DELETE_CHUNK_SIZE)
      await executor.deleteFrom('hub_deliveries').where('sequence_id', 'in', chunk).execute()
      await executor.deleteFrom('hub_messages').where('sequence_id', 'in', chunk).execute()
    }
  }

  type AdvanceRemovedThroughParams = {
    executor: Kysely<HubTables>
    topicID: string
    sequenceID: string
  }

  async function advanceRemovedThrough({
    executor,
    topicID,
    sequenceID,
  }: AdvanceRemovedThroughParams): Promise<void> {
    await executor
      .updateTable('hub_topics')
      .set({ removed_through: sequenceID })
      .where('topic_id', '=', topicID)
      .where((eb) => {
        return eb.or([eb('removed_through', 'is', null), eb('removed_through', '<', sequenceID)])
      })
      .execute()
  }

  async function lockTopic(trx: Kysely<HubTables>, topicID: string): Promise<string | null> {
    const row = await trx
      .selectFrom('hub_topics')
      .select('head')
      .where('topic_id', '=', topicID)
      .$if(adapter.kind === 'postgres', (qb) => qb.forUpdate())
      .executeTakeFirst()
    return row?.head ?? null
  }

  async function nextSequenceID(trx: Kysely<HubTables>): Promise<string> {
    const row = await trx
      .updateTable('hub_sequence')
      .set((eb) => ({ counter: eb('counter', '+', 1) }))
      .where('id', '=', 0)
      .returning('counter')
      .executeTakeFirstOrThrow()
    return String(row.counter).padStart(12, '0')
  }

  async function evictDepth(trx: Kysely<HubTables>, topicID: string): Promise<void> {
    if (maxDepth === Number.POSITIVE_INFINITY) return
    const logRows = await trx
      .selectFrom('hub_messages')
      .select('sequence_id')
      .where('topic_id', '=', topicID)
      .where('retain', '=', 'log')
      .orderBy('sequence_id', 'asc')
      .execute()
    if (logRows.length <= maxDepth) return
    const evict = logRows.slice(0, logRows.length - maxDepth).map((r) => r.sequence_id)
    await deleteFrames(trx, evict)
    await advanceRemovedThrough({
      executor: trx,
      topicID,
      sequenceID: evict[evict.length - 1] as string,
    })
  }

  async function publish(publishParams: PublishParams): Promise<PublishResult> {
    const retain = publishParams.retain ?? 'mailbox'
    const { senderDID, topicID } = publishParams

    return await withStoreTransaction(db, async (trx) => {
      if (publishParams.publishID != null) {
        const claimed = await trx
          .insertInto('hub_publish_ids')
          .values({
            topic_id: topicID,
            publish_id: publishParams.publishID,
            sequence_id: null,
            recorded_at: wallNow(),
          })
          .onConflict((oc) => oc.columns(['topic_id', 'publish_id']).doNothing())
          .executeTakeFirst()
        if (Number(claimed.numInsertedOrUpdatedRows ?? 0n) === 0) {
          const existing = await trx
            .selectFrom('hub_publish_ids')
            .select('sequence_id')
            .where('topic_id', '=', topicID)
            .where('publish_id', '=', publishParams.publishID)
            .executeTakeFirstOrThrow()
          if (existing.sequence_id == null) throw new Error('Incomplete publish-id record')
          return {
            sequenceID: existing.sequence_id,
            deduped: true,
            outcome: 'deduplicated',
            storedBytes: 0,
          }
        }
      }

      const topicRow = await trx
        .selectFrom('hub_topics')
        .select('head')
        .where('topic_id', '=', topicID)
        .executeTakeFirst()
      const currentHead = topicRow?.head ?? null

      if (publishParams.expectedHead !== undefined && currentHead !== publishParams.expectedHead) {
        throw new HeadMismatchError(
          `head mismatch: expected ${String(publishParams.expectedHead)}, current ${String(currentHead)}`,
        )
      }

      const sequenceID = await nextSequenceID(trx)

      const subscriberRows = await trx
        .selectFrom('hub_subscriptions')
        .select('subscriber_did')
        .where('topic_id', '=', topicID)
        .execute()
      const recipients = subscriberRows
        .map((r) => r.subscriber_did)
        .filter((did) => did !== senderDID)

      let storedBytes = 0
      const inserted = retain === 'log' || recipients.length > 0
      if (inserted) {
        const payload = adapter.encodeBinary(publishParams.payload) as Uint8Array
        storedBytes = payload.byteLength
        await trx
          .insertInto('hub_messages')
          .values({
            sequence_id: sequenceID,
            sender_did: senderDID,
            topic_id: topicID,
            payload,
            payload_size: storedBytes,
            account: publishParams.attribution?.account ?? null,
            actor: publishParams.attribution?.actor ?? null,
            via: publishParams.attribution?.via ?? null,
            stored_at: wallNow(),
            retain,
          })
          .execute()

        if (recipients.length > 0) {
          await trx
            .insertInto('hub_deliveries')
            .values(recipients.map((did) => ({ sequence_id: sequenceID, recipient_did: did })))
            .execute()
        }
      }

      if (retain === 'log') {
        if (publishParams.expectedHead === undefined) {
          await trx
            .insertInto('hub_topics')
            .values({ topic_id: topicID, head: sequenceID })
            .onConflict((oc) => oc.column('topic_id').doUpdateSet({ head: sequenceID }))
            .execute()
        } else if (publishParams.expectedHead === null) {
          const inserted = await trx
            .insertInto('hub_topics')
            .values({ topic_id: topicID, head: sequenceID })
            .onConflict((oc) => oc.column('topic_id').doNothing())
            .executeTakeFirst()
          if (Number(inserted.numInsertedOrUpdatedRows ?? 0n) === 0) {
            throw new HeadMismatchError(
              'head mismatch: expected null, a concurrent publish set the head first',
            )
          }
        } else {
          const updated = await trx
            .updateTable('hub_topics')
            .set({ head: sequenceID })
            .where('topic_id', '=', topicID)
            .where('head', '=', publishParams.expectedHead)
            .executeTakeFirst()
          if (Number(updated.numUpdatedRows ?? 0n) === 0) {
            throw new HeadMismatchError(
              `head mismatch: expected ${publishParams.expectedHead}, a concurrent publish advanced it`,
            )
          }
        }
        await evictDepth(trx, topicID)
      }

      if (publishParams.publishID != null) {
        await trx
          .updateTable('hub_publish_ids')
          .set({ sequence_id: sequenceID })
          .where('topic_id', '=', topicID)
          .where('publish_id', '=', publishParams.publishID)
          .execute()
      }

      return {
        sequenceID,
        deduped: false,
        outcome: inserted ? 'inserted' : 'no-recipients',
        storedBytes,
      }
    })
  }

  async function fetch(fetchParams: FetchParams): Promise<FetchResult> {
    if (fetchParams.ack != null && fetchParams.ack.length > 0) {
      await ack({ recipientDID: fetchParams.recipientDID, sequenceIDs: fetchParams.ack })
    }

    let query = db
      .selectFrom('hub_deliveries')
      .innerJoin('hub_messages', 'hub_messages.sequence_id', 'hub_deliveries.sequence_id')
      .select([
        'hub_messages.sequence_id',
        'hub_messages.sender_did',
        'hub_messages.topic_id',
        'hub_messages.payload',
        'hub_messages.retain',
      ])
      .where('hub_deliveries.recipient_did', '=', fetchParams.recipientDID)
      .orderBy('hub_messages.sequence_id', 'asc')

    if (fetchParams.after != null) {
      query = query.where('hub_messages.sequence_id', '>', fetchParams.after)
    }

    const limit = fetchParams.limit
    if (limit != null) {
      query = query.limit(limit + 1)
    }

    const rows = await query.execute()

    let hasMore = false
    let resultRows = rows
    if (limit != null && rows.length > limit) {
      hasMore = true
      resultRows = rows.slice(0, limit)
    }

    const messages: Array<StoredMessage> = resultRows.map((row) => ({
      sequenceID: row.sequence_id,
      senderDID: row.sender_did,
      topicID: row.topic_id,
      payload: toBytes(row.payload),
      ...(row.retain === 'log' ? { logPosition: row.sequence_id } : {}),
    }))

    const cursor = messages.at(-1)?.sequenceID ?? null

    return { messages, cursor, hasMore }
  }

  async function fetchTopic(fetchParams: FetchTopicParams): Promise<FetchTopicResult> {
    const { subscriberDID, topicID, after } = fetchParams

    return await readSnapshot(async (trx) => {
      const subscription = await trx
        .selectFrom('hub_subscriptions')
        .select('subscriber_did')
        .where('topic_id', '=', topicID)
        .where('subscriber_did', '=', subscriberDID)
        .executeTakeFirst()
      if (subscription == null) {
        throw new NotSubscribedError(`${subscriberDID} is not subscribed to ${topicID}`)
      }

      const topicRow = await trx
        .selectFrom('hub_topics')
        .select(['head', 'removed_through'])
        .where('topic_id', '=', topicID)
        .executeTakeFirst()
      const head = topicRow?.head ?? null
      const removedThrough = topicRow?.removed_through ?? null

      const oldestRow = await trx
        .selectFrom('hub_messages')
        .select((eb) => eb.fn.min('sequence_id').as('oldest'))
        .where('topic_id', '=', topicID)
        .where('retain', '=', 'log')
        .executeTakeFirst()
      const oldest = (oldestRow?.oldest as string | null | undefined) ?? null

      let query = trx
        .selectFrom('hub_messages')
        .select(['sequence_id', 'sender_did', 'topic_id', 'payload'])
        .where('topic_id', '=', topicID)
        .where('retain', '=', 'log')
        .orderBy('sequence_id', 'asc')
      if (after != null) {
        query = query.where('sequence_id', '>', after)
      }
      if (fetchParams.limit != null) {
        query = query.limit(fetchParams.limit)
      }
      const rows = await query.execute()

      const messages: Array<StoredMessage> = rows.map((row) => ({
        sequenceID: row.sequence_id,
        senderDID: row.sender_did,
        topicID: row.topic_id,
        payload: toBytes(row.payload),
        logPosition: row.sequence_id,
      }))

      const gap = removedThrough != null && (after == null || removedThrough > after)

      return { messages, head, oldest, gap }
    })
  }

  async function ack(ackParams: AckParams): Promise<void> {
    if (ackParams.sequenceIDs.length === 0) return

    await db
      .deleteFrom('hub_deliveries')
      .where('recipient_did', '=', ackParams.recipientDID)
      .where('sequence_id', 'in', ackParams.sequenceIDs)
      .execute()

    const withDeliveries = await db
      .selectFrom('hub_deliveries')
      .select('sequence_id')
      .where('sequence_id', 'in', ackParams.sequenceIDs)
      .execute()

    const stillDelivered = new Set(withDeliveries.map((r) => r.sequence_id))
    const fullyAcked = ackParams.sequenceIDs.filter((id) => !stillDelivered.has(id))

    if (fullyAcked.length > 0) {
      await db
        .deleteFrom('hub_messages')
        .where('sequence_id', 'in', fullyAcked)
        .where('retain', '=', 'mailbox')
        .execute()
    }
  }

  async function trim(trimParams: TrimParams): Promise<void> {
    await withStoreTransaction(db, async (trx) => {
      await lockTopic(trx, trimParams.topicID)
      const logRows = await trx
        .selectFrom('hub_messages')
        .select('sequence_id')
        .where('topic_id', '=', trimParams.topicID)
        .where('retain', '=', 'log')
        .where('sequence_id', '<', trimParams.before)
        .orderBy('sequence_id', 'asc')
        .execute()

      const sequenceIDs = logRows.map((r) => r.sequence_id)
      if (sequenceIDs.length === 0) return

      await deleteFrames(trx, sequenceIDs)
      await advanceRemovedThrough({
        executor: trx,
        topicID: trimParams.topicID,
        sequenceID: sequenceIDs.at(-1) as string,
      })
    })
  }

  async function purge(purgeParams: PurgeParams): Promise<Array<string>> {
    const now = wallNow()
    const olderThan = purgeParams.olderThan

    await db
      .deleteFrom('hub_publish_ids')
      .where('recorded_at', '<=', now - PUBLISH_ID_RETENTION_SECONDS * 1000)
      .execute()

    const topicRows = await db
      .selectFrom('hub_messages')
      .select('topic_id')
      .distinct()
      .orderBy('topic_id', 'asc')
      .execute()

    const retentionRows = await db
      .selectFrom('hub_subscriptions')
      .select((eb) => ['topic_id', eb.fn.max('retention').as('maxRetention')])
      .groupBy('topic_id')
      .execute()
    const retentionByTopic = new Map(
      retentionRows.map((row) => [row.topic_id, Number(row.maxRetention ?? 0)]),
    )

    const removed: Array<string> = []
    for (const { topic_id } of topicRows) {
      const subscriberRetention = retentionByTopic.get(topic_id) ?? 0
      const effective = Math.max(olderThan, subscriberRetention, defaultRetention)
      const threshold = now - effective * 1000

      const ids = await withStoreTransaction(db, async (trx) => {
        const head = await lockTopic(trx, topic_id)

        const keptRow = await trx
          .selectFrom('hub_messages')
          .select((eb) => eb.fn.min('sequence_id').as('firstKept'))
          .where('topic_id', '=', topic_id)
          .where('retain', '=', 'log')
          .where('stored_at', '>', threshold)
          .executeTakeFirst()
        const firstKept = (keptRow?.firstKept as string | null | undefined) ?? null

        const frames = await trx
          .selectFrom('hub_messages')
          .select(['sequence_id', 'retain'])
          .where('topic_id', '=', topic_id)
          .where((eb) => {
            const mailbox = eb.and([eb('retain', '=', 'mailbox'), eb('stored_at', '<=', threshold)])
            if (head == null) return mailbox
            const log = [eb('retain', '=', 'log'), eb('sequence_id', '<=', head)]
            if (firstKept != null) log.push(eb('sequence_id', '<', firstKept))
            return eb.or([mailbox, eb.and(log)])
          })
          .orderBy('sequence_id', 'asc')
          .execute()
        if (frames.length === 0) return []

        const frameIDs = frames.map((frame) => frame.sequence_id)
        await deleteFrames(trx, frameIDs)
        const lastLog = frames.findLast((frame) => frame.retain === 'log')
        if (lastLog != null) {
          await advanceRemovedThrough({
            executor: trx,
            topicID: topic_id,
            sequenceID: lastLog.sequence_id,
          })
        }
        return frameIDs
      })
      removed.push(...ids)
    }
    removed.sort()

    if (removed.length === 0) return []
    await events.emit('purge', { sequenceIDs: removed })
    return removed
  }

  async function purgeSubscriptions({
    olderThan,
  }: {
    olderThan: number
  }): Promise<Array<{ topicID: string; subscriberDID: string }>> {
    const rows = await db
      .deleteFrom('hub_subscriptions')
      .where('last_active_at', '<', wallNow() - olderThan * 1000)
      .returning(['topic_id', 'subscriber_did'])
      .execute()
    return rows.map((row) => ({ topicID: row.topic_id, subscriberDID: row.subscriber_did }))
  }

  async function deleteExpiredKeyPackages(ownerDID: string): Promise<void> {
    await db
      .deleteFrom('hub_key_packages')
      .where('owner_did', '=', ownerDID)
      .where('not_after', 'is not', null)
      .where('not_after', '<=', nowSeconds())
      .execute()
  }

  async function storeKeyPackage({
    ownerDID,
    keyPackage,
    notAfter,
  }: StoreKeyPackageParams): Promise<void> {
    await deleteExpiredKeyPackages(ownerDID)
    const row = await db
      .selectFrom('hub_key_packages')
      .select((eb) => eb.fn.countAll().as('count'))
      .where('owner_did', '=', ownerDID)
      .executeTakeFirst()
    if (Number(row?.count ?? 0) >= maxKeyPackagesPerDID) {
      throw new KeyPackageQuotaExceededError(
        `DID ${ownerDID} exceeds the maximum of ${maxKeyPackagesPerDID} stored key packages`,
      )
    }
    await db
      .insertInto('hub_key_packages')
      .values({ owner_did: ownerDID, key_package: keyPackage, not_after: notAfter ?? null })
      .execute()
  }

  async function fetchKeyPackages({
    ownerDID,
    count,
  }: FetchKeyPackagesParams): Promise<Array<string>> {
    await deleteExpiredKeyPackages(ownerDID)
    const rows = await db
      .deleteFrom('hub_key_packages')
      .where(
        'id',
        'in',
        db
          .selectFrom('hub_key_packages')
          .select('id')
          .where('owner_did', '=', ownerDID)
          .orderBy('id', 'asc')
          .limit(count ?? 1),
      )
      .returning('key_package')
      .execute()

    return rows.map((r) => r.key_package)
  }

  async function countKeyPackages({ ownerDID }: CountKeyPackagesParams): Promise<number> {
    const row = await db
      .selectFrom('hub_key_packages')
      .select((eb) => eb.fn.countAll().as('count'))
      .where('owner_did', '=', ownerDID)
      .where((eb) => eb.or([eb('not_after', 'is', null), eb('not_after', '>', nowSeconds())]))
      .executeTakeFirst()
    return Number(row?.count ?? 0)
  }

  async function storeLastResortKeyPackage({
    ownerDID,
    keyPackage,
  }: StoreLastResortKeyPackageParams): Promise<void> {
    await db
      .insertInto('hub_last_resort_key_packages')
      .values({ owner_did: ownerDID, key_package: keyPackage })
      .onConflict((oc) => {
        return oc
          .column('owner_did')
          .doUpdateSet({ key_package: (eb) => eb.ref('excluded.key_package') })
      })
      .execute()
  }

  async function fetchLastResortKeyPackage({
    ownerDID,
  }: FetchLastResortKeyPackageParams): Promise<string | null> {
    const row = await db
      .selectFrom('hub_last_resort_key_packages')
      .select('key_package')
      .where('owner_did', '=', ownerDID)
      .executeTakeFirst()
    return row?.key_package ?? null
  }

  async function subscribe(subscribeParams: SubscribeParams): Promise<string> {
    const { subscriberDID, topicID } = subscribeParams
    if (
      subscribeParams.retention != null &&
      maxRetention != null &&
      subscribeParams.retention > maxRetention
    ) {
      throw new RetentionExceededError(
        `requested retention ${subscribeParams.retention} exceeds the hub maximum ${maxRetention}`,
      )
    }
    const retention = subscribeParams.retention ?? defaultRetention

    return await withStoreTransaction(db, async (trx) => {
      const row = await trx
        .updateTable('hub_subscription_sequence')
        .set((eb) => ({ counter: eb('counter', '+', 1) }))
        .where('id', '=', 0)
        .returning(sql<string>`cast(${sql.ref('counter')} as text)`.as('generation'))
        .executeTakeFirstOrThrow()

      const held = await trx
        .selectFrom('hub_subscriptions')
        .select('topic_id')
        .where('subscriber_did', '=', subscriberDID)
        .execute()
      if (!held.some((row) => row.topic_id === topicID) && held.length >= maxSubscriptionsPerDID) {
        throw new SubscriptionQuotaExceededError(
          `DID ${subscriberDID} exceeds the maximum of ${maxSubscriptionsPerDID} subscriptions`,
        )
      }
      await trx
        .insertInto('hub_subscriptions')
        .values({
          topic_id: topicID,
          subscriber_did: subscriberDID,
          last_active_at: wallNow(),
          retention,
          generation: row.generation,
        })
        .onConflict((oc) => {
          return oc.columns(['topic_id', 'subscriber_did']).doUpdateSet({
            last_active_at: (eb) => eb.ref('excluded.last_active_at'),
            retention: (eb) => eb.ref('excluded.retention'),
            generation: (eb) => eb.ref('excluded.generation'),
          })
        })
        .execute()
      return row.generation
    })
  }

  async function unsubscribe({
    subscriberDID,
    topicID,
    expectedGeneration,
  }: UnsubscribeParams): Promise<boolean> {
    return await withStoreTransaction(db, async (trx) => {
      let deletion = trx
        .deleteFrom('hub_subscriptions')
        .where('topic_id', '=', topicID)
        .where('subscriber_did', '=', subscriberDID)
      if (expectedGeneration != null) {
        deletion = deletion.where('generation', '=', expectedGeneration)
      }
      const deleted = await deletion.returning('generation').executeTakeFirst()
      const removed = deleted != null
      if (!removed && expectedGeneration != null) return false

      const pending = await trx
        .selectFrom('hub_deliveries')
        .innerJoin('hub_messages', 'hub_messages.sequence_id', 'hub_deliveries.sequence_id')
        .select('hub_deliveries.sequence_id')
        .where('hub_deliveries.recipient_did', '=', subscriberDID)
        .where('hub_messages.topic_id', '=', topicID)
        .execute()

      if (pending.length === 0) return removed
      const sequenceIDs = pending.map((r) => r.sequence_id)

      await trx
        .deleteFrom('hub_deliveries')
        .where('recipient_did', '=', subscriberDID)
        .where('sequence_id', 'in', sequenceIDs)
        .execute()

      const remaining = await trx
        .selectFrom('hub_deliveries')
        .select('sequence_id')
        .where('sequence_id', 'in', sequenceIDs)
        .execute()

      const stillDelivered = new Set(remaining.map((r) => r.sequence_id))
      const orphaned = sequenceIDs.filter((id) => !stillDelivered.has(id))

      if (orphaned.length > 0) {
        await trx
          .deleteFrom('hub_messages')
          .where('sequence_id', 'in', orphaned)
          .where('retain', '=', 'mailbox')
          .execute()
      }
      return removed
    })
  }

  async function getSubscribers({ topicID }: GetSubscribersParams): Promise<Array<string>> {
    const rows = await db
      .selectFrom('hub_subscriptions')
      .select('subscriber_did')
      .where('topic_id', '=', topicID)
      .execute()
    return rows.map((r) => r.subscriber_did)
  }

  async function occupancy(): Promise<Array<OccupancyRow>> {
    const rows = await db
      .selectFrom('hub_messages')
      .select((eb) => {
        return [
          eb.fn.coalesce('account', 'sender_did').as('account'),
          eb.fn.coalesce('actor', 'sender_did').as('actor'),
          eb.fn.coalesce(eb.ref('via'), sql<'direct'>`'direct'`).as('via'),
          eb.fn.sum<number>('payload_size').as('bytes'),
          eb.fn.countAll<number>().as('frames'),
        ]
      })
      .groupBy((eb) => {
        return [
          eb.fn.coalesce('account', 'sender_did'),
          eb.fn.coalesce('actor', 'sender_did'),
          eb.fn.coalesce(eb.ref('via'), sql<'direct'>`'direct'`),
        ]
      })
      .execute()
    return rows.map((row) => ({ ...row, bytes: Number(row.bytes), frames: Number(row.frames) }))
  }

  async function storeID(): Promise<string> {
    const row = await db
      .selectFrom('hub_meta')
      .select('value')
      .where('key', '=', 'storeID')
      .executeTakeFirstOrThrow()
    return row.value
  }

  return {
    occupancy,
    storeID,
    events,
    publish,
    fetch,
    fetchTopic,
    ack,
    purge,
    purgeSubscriptions,
    trim,
    storeKeyPackage,
    fetchKeyPackages,
    countKeyPackages,
    storeLastResortKeyPackage,
    fetchLastResortKeyPackage,
    subscribe,
    unsubscribe,
    getSubscribers,
  }
}
