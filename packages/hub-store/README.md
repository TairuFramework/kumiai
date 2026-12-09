# @kumiai/hub-store

A SQL `HubStore` for Kumiai hubs, registered as a Hozon store. It runs on any Hozon adapter
(node:sqlite, Postgres) and passes the `@kumiai/hub-conformance` suites on both.

Use `@kumiai/hub-http` to host a hub over HTTP. Use this package directly when composing a hub
server with a custom transport or when you need the store API separately.

## Exports

- `createHubStoreDefinition(options?)` -- the Hozon `StoreDefinition`, named `'kumiai-hub'`
  (`HUB_STORE`).
- `getHubStore(provider)` -- the `SQLHubStore` from a `HozonDB` or any Hozon `StoreProvider`.
- `HubStoreOptions`, `HubSubscriptionReaper`, and `SQLHubStore` (the hub contract, subscription reaping, occupancy and persistent store identity).

```ts
import { HozonDB } from '@hozon/db'
import { NodeSQLiteAdapter } from '@hozon/node-sqlite'
import { createHubStoreDefinition, getHubStore } from '@kumiai/hub-store'

const db = new HozonDB({ adapter: new NodeSQLiteAdapter({ database: 'hub.db' }) })
db.register(createHubStoreDefinition({ maxRetention: 30 * 24 * 60 * 60, maxDepth: 1000 }))
const store = await getHubStore(db)
```

The database applies the store migrations when `getHubStore` first resolves the registered
definition. Close the `HozonDB` when the host shuts down.

## Options

| Option                   | Default             | Meaning                                                                          |
| ------------------------ | ------------------- | -------------------------------------------------------------------------------- |
| `defaultRetention`       | `0`                 | Floor, in seconds, on how long a topic's frames are kept.                        |
| `maxRetention`           | `2592000` (30 days) | Ceiling, in seconds, a subscribe may request. Above it the subscribe is refused. |
| `tombstoneRetention`    | `2592000` (30 days) | Removal history horizon in seconds, measured from each removed frame's original storage time. |
| `maxDepth`               | `1000`              | Retained log frames per topic. The oldest log frames are evicted first.          |
| `maxKeyPackagesPerDID`   | `100`               | Ordinary key packages one DID may hold. An upload past it is refused.            |
| `maxSubscriptionsPerDID` | `1000`              | Distinct topics one DID may subscribe to.                                        |

Set `maxRetention` or `maxDepth` to `Infinity` to disable that bound explicitly.
These defaults match the memory store. Periodic purge applies the age policy.

## Storage

The migrations name tables without a prefix (`hub_messages`, `hub_topics`, ...). `HozonDB` applies
its `tablePrefix`, so several hubs can share one database under different prefixes.

`publish` claims the publish ID, then runs the head compare-and-set, sequence mint, append and the
head advance in one transaction. The head advance is a conditional write, so two hub processes on
one Postgres database cannot both accept a publish at the same head.

Concurrent retries of one publish ID wait for the accepting transaction and return its sequence ID with `deduped: true`.

## Chain storage and migration

`getHubStore` returns a `SQLHubStore` supporting every required chain method on `HubStore`.
These include registration, topic binding, chain views, node and proof reads, proof recording, pending deliveries, rotation lookup and controller adoption.
The [store contract](../hub-protocol/README.md#chain-store-contract) lists their inputs and results.
Hosts implementing `HubStore` must add these methods when upgrading.

Migration `3-hub-chain` adds chain, node, path-head, handover, nonce, binding, proof and proof-history tables.
Stored messages carry nullable node tags. `PublishResult.nodeID` returns the accepted tag, including on deduplicated retries.
`fetch` and `fetchPending` populate `StoredMessage.nodeID`. Wire receive frames do not expose these tags.
Existing unbound messages survive the upgrade.
The database applies this migration through the registered store definition.

`getChainView({ chainID })` returns the chain, nodes and durable commit heads, or null.
`fetchPending({ recipientDID, chainID, from?, limit })` pages unacked chain deliveries in ascending sequence order, with inclusive `from`.
`listPendingChains({ recipientDID })` lists distinct chains with pending deliveries.
Held frames remain unacked delivery rows and survive reopening the store.

`fetchTopic({ ..., scope })` returns path-visible messages, head, oldest retained sequence and removal gap.
`fetchTopic({ ..., liveHead: { chainID, node, expect } })` returns only the live-path commit head without requiring subscription.
The host must authorise these parameters before calling the store.
The [path-scoped fetch contract](../hub-protocol/README.md#path-scoped-topic-fetch) defines cutoffs, pagination and gap fallback.

Migration `4-hub-path-reads` adds `hub_publish_ids.node_id`, `hub_removed_frames` and `hub_topics.tombstone_floor`.
Migration 4 initialises the floor from existing `removed_through` markers because earlier removals have no node attribution.
Those removals use conservative gap detection. Historical member-topic heads cannot be reconstructed exactly from deleted attribution.
Removal tombstones cover tagged log frames deleted by trim, depth eviction and purge.
Purge prunes tombstones using `tombstoneRetention` and advances the floor. Older reads use conservative topic-level gap detection.
Spec H is unreleased. Existing chain-bound data written under migration 3 has no supported upgrade path.

Chain state, proof history, spent delegation nonces and accepted-rotation identities persist across reopen.
Trim and purge preserve chain authority and rotation replay, including the original accepted sequence.
The `hub_chain_heads` table preserves path heads after frame deletion, independently of database collation.
Node records retain nullable delegation bytes for verification from genesis.
Postgres topic occupancy uses persistent per-topic write-conflict rows.
Registration and binding no longer fence the global publish and subscription sequence rows.
SQLite serialises writers and refuses stale snapshot upgrades.
Publish and subscribe recheck topic bindings before writing.
Chain writes serialise authority checks and updates in one transaction.
Callers supplying repeatable-read transactions must retry the whole transaction after serialisation failures.

Unbound publish deduplication uses the topic and publish ID together.
Accepted rotations instead use chain and publish ID, with exact signed statement and issuer matching.

## Subscription reaping

`store.purgeSubscriptions({ olderThan })` removes subscriptions inactive for strictly more than `olderThan` seconds.
It returns exactly the deleted `{ topicID, subscriberDID }` pairs. A subscription refreshed at the boundary survives.
The delete and return happen atomically, so a refreshed subscription is neither removed nor reported.
This operation emits no event. `createHub` calls it after scheduled message purge when the store supports it.

## Attribution migration and occupancy

Migration `1-attribution` adds `payload_size`, nullable `account`, `actor` and `via` columns, plus the `hub_meta` table.
It backfills payload sizes and persists a generated `storeID` in `hub_meta`.
Existing message, retention and delivery semantics remain unchanged.

`publish({ ..., attribution? })` accepts `{ account, actor, via: 'direct' | 'delegated' | 'group' }`.
Without attribution, these columns remain null.
Legacy and unattributed rows fall back to `sender_did` for both account and actor, with `via: 'direct'`.

`store.occupancy()` returns retained payload bytes and frame counts grouped by account, actor and via.
Each physical frame counts once, regardless of recipient count.
Ack, trim, purge and unsubscribe affect occupancy through their existing frame deletion rules.
`store.storeID()` returns the persistent identifier shared by processes using the same store.

Publish results include `outcome` and `storedBytes`.
Only `outcome: 'inserted'` contributes payload bytes. Deduplicated and no-recipient publishes report zero stored bytes.

## Chain hot path

Migration `5-hub-hot-path` adds `ChainRecord.version` and persistent `hub_topic_fences` rows, respecting the database prefix.
Registration starts the version at 1. Accepted rotations and effective adoptions increment it atomically with their authority changes.
Rotation replays, no-op adoptions and proof changes leave it unchanged.
`getChainVersion({ chainID })` returns the version or null. `getChainView` returns the view and version from one snapshot.
`getChain` is a plain read without a locking transaction.

Member publishes read the chain, proof and target node rather than loading the full view.
Rendezvous publishes omit the target node read. Postgres takes `FOR SHARE` on the chain for both publish kinds.
Rotation and adoption retain `FOR UPDATE`. Proof recording retains its full view and exclusive lock.

Publish, subscribe, register and bind insert or actually update each affected topic fence before checking occupancy or bindings.
This creates repeatable-read write conflicts even when an operation waits for another writer.
An advisory lock or `INSERT ... DO NOTHING` alone cannot provide that guarantee.
Lock order remains chain, sorted topics, then sequence counters.


`FetchTopicParams.expectedBinding` optionally supplies the server's assumed binding.
Explicit `null` requires an unbound topic. The store checks it inside the frame-read snapshot and throws internal `StaleViewError` on mismatch.
Publish deduplication is scoped to `(topicID, publishID)` in both SQL and memory implementations.

`FetchTopicParams.scope` includes `expect: { version, proof: { did, firstNode, latestNode } }`.
`liveHead` includes the chain ID, live node and the same expectation.
The store validates both the chain version and proof tuple inside its read snapshot.
A proof can move without changing the version.
Expectation mismatches throw `StaleViewError` without returning data.
A version match proves node completeness: every node insert increments the version atomically, and nodes are never deleted.
Scoped fetch filters off-path or unknown-node frames through `isFrameVisible`, failing closed.
Missing node tags fail closed with `NodeUnknownError`.
`fetch` and `fetchPending` return `StoredMessage.binding` from the same snapshot, including null for unbound topics.
Rendezvous bindings remain explicit even when a message has a null node tag.

Sequence allocation happens immediately before message insertion.
The global `hub_sequence` row still serialises hub-wide publishes until transaction commit.
Topic fences and shared chain locks remove other contention, but do not remove this throughput ceiling.

## Hot-path benchmark

Run `CI=true pnpm --filter @kumiai/hub-store bench --maxWorkers=2` with Docker or `HOZON_POSTGRES_URL` available.
The benchmark command builds the server and its workspace dependencies before loading their package exports.
Postgres cases are excluded without `CI=true`. The `.bench.ts` file is excluded from the unit test discovery pattern.
The benchmark uses in-memory SQLite and Postgres with fresh table prefixes.

Publish cases use 256-byte retained log frames and `maxDepth: 1`, without subscribers on the measured publish topics.
Chains contain 10, 100 or 1000 nodes. Concurrent cases issue eight publishes per batch on one chain or eight distinct chains.
Every concurrent chain contains 1000 nodes. Signed linear histories and reader proofs are prepared outside timed operations.

Read cases use a separate topic with one retained frame and warm server caches on a 1000-node chain.
Scoped fetch requests one message. Receive measures connection setup, one pump delivery and connection teardown, without acknowledging the frame.
The same pending frame is replayed each iteration. Handler rate limits are disabled for this workload.
CPU work in path traversal can still grow with chain length.

Vitest reports mean latency in milliseconds and operations per second.
For concurrent cases, latency is per eight-publish batch. Multiply operations per second by eight for publish throughput.
The query plugin counts returned chain, proof, node and head rows using the bounded-reads test's counter semantics.
Counts exclude bindings, proof-history rows and non-authority tables. Joined authority tables count each returned row per referenced authority table.
Row counts are sampled outside timed operations after warming caches.

Measured on 9 December 2026 using a MacBook Pro (Mac14,5), Apple M2 Max (12 cores), 32 GB RAM and macOS 27.2.
Both commands ran back to back with `CI=true`, Node v26.14.0, pnpm 12.26.0 and Vitest 5.1.2.
Postgres used Docker `postgres:18-alpine`. Each figure comes from a single paired run - timings are indicative, without repeated independent trials.
Baseline `2c3e2b8a` ran publish cases only. The branch ran every case after rebuilding server dependencies.

Throughput is publishes/s for publish cases and operations/s for reads, using Vitest's mean throughput rather than reciprocal mean latency.
Authority rows cover one operation or one eight-publish batch. The counter remains installed during timing.
Each case uses 1000 ms measurement, 250 ms warm-up and at least 20 iterations.

| Backend | Case | Before mean ms / throughput / authority rows | After mean ms / throughput / authority rows |
| --- | --- | ---: | ---: |
| SQLite | Member publish 10 nodes | 0.3552 / 3307.05 / 21 | 0.2640 / 3941.80 / 3 |
| SQLite | Member publish 100 nodes | 0.6529 / 1702.25 / 201 | 0.2631 / 3993.98 / 3 |
| SQLite | Member publish 1000 nodes | 4.1515 / 264.49 / 2001 | 0.2582 / 4044.26 / 3 |
| SQLite | Eight concurrent publishes, one chain | 34.8124 / 242.72 / 16008 | 2.0481 / 3985.71 / 24 |
| SQLite | Eight concurrent publishes, eight chains | 34.7559 / 237.73 / 16008 | 2.0480 / 3969.07 / 24 |
| SQLite | Warm scoped fetch, one frame | N/A | 0.3845 / 2694.92 / 5 |
| SQLite | Warm receive pump, one frame | N/A | 0.3147 / 3335.86 / 3 |
| Postgres | Member publish 10 nodes | 6.4639 / 175.97 / 21 | 5.7433 / 186.74 / 3 |
| Postgres | Member publish 100 nodes | 40.4311 / 25.26 / 201 | 5.4799 / 191.41 / 3 |
| Postgres | Member publish 1000 nodes | 40.9606 / 24.52 / 2001 | 5.4985 / 194.82 / 3 |
| Postgres | Eight concurrent publishes, one chain | 318.2614 / 25.15 / 16008 | 41.7834 / 194.11 / 24 |
| Postgres | Eight concurrent publishes, eight chains | 81.0940 / 100.27 / 16008 | 28.5938 / 285.27 / 24 |
| Postgres | Warm scoped fetch, one frame | N/A | 5.0626 / 210.04 / 5 |
| Postgres | Warm receive pump, one frame | N/A | 2.2001 / 492.32 / 3 |
