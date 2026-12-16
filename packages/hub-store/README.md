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

## Chain storage

`getHubStore` returns a `SQLHubStore` implementing the complete
`@kumiai/hub-protocol` store contract. The schema includes cumulative
proof history H, proof summaries with `epochProven`, `rendezvous`, distinct-event `revision`,
chain version, durable outgoing commit heads, accepted identities and permanent topic/node log
removal maxima.

Member inserts require declared `ChainPublish.nodeID`, exact proof at it and a live node. Node
existence and proof precede topic/publish-ID receipt lookup; lookup precedes liveness, so accepted
old-node retries keep the original tag and receipt after adoption without another insert/fan-out.
Bind accepts any live proved node. Dead/superseded proofs still add reads. Unknown node, missing
proof, superseded insert and dead insert retain their distinct errors. Rotations keep explicit
parent CAS, signatures, delegation, witness eligibility, controller authority and exact replay.

`fetchTopic({..., read: {chainID, node?, expect}})` requires subscription and returns exact-node
or union-H log frames, filtering before pagination and metadata. Missing bound member/commit read
authority fails closed. `expect` is `{version, proof: {did, revision}}`; stale/wrong identity,
version, revision or expected binding gives `StaleViewError` inside the read snapshot. H lookup
uses indexed predicates, without materialising the chain or copying H. Proofs imply no ancestors,
intervals or acceptance cutoffs. Missing/unknown frame tags do not match. Wire envelopes expose
stored tags as `node`, decoded to `StoredMessage.nodeID`; `PublishResult.nodeID` preserves tags
on deduplicated receipts even after payload deletion.

Normal `head` is the greatest authorised log position retained or removed. Commit reads aggregate
outgoing parent heads for the authorised nodes, without a child's own acceptance sequence.
`oldest` is first retained authorised frame, independent of `after`; `gap` tests authorised removals
after `after`, or any when omitted. Trim, depth and purge update permanent monotone per-topic/node
maxima atomically; rollback/reopen and concurrent deletions cannot lower them. Mailbox ack and
unsubscribe cleanup create no log gap. Unbound topic-level removal state remains separate.
No bound tombstone horizon, floor or conservative fallback remains.

`fetchTopic({..., liveHead: {chainID, node, expect}})` returns frame-free adopted-tip metadata
without subscription. `chain.info({chainID, nodes: [P]})` instead returns the explicit-parent
rotation CAS. Union/exact fetch heads and liveHead must never be substituted for CAS.

`fetchPending({recipientDID, chainID, expect, from?, limit})` filters surviving unacked deliveries
by H or rendezvous authority before limit/hasMore, in sequence order with inclusive `from`.
It requires the recipient's version/revision expectation, but no current subscription. Retained
rows survive reopen; explicit unsubscribe deletes them, idle subscription reaping leaves them.
`listPendingChains({recipientDID})` identifies chains with queued deliveries.

Chain state, proof history, spent delegation nonces and accepted rotations survive trim/purge.
`hub_chain_heads` preserves explicit-parent heads independently of payloads and collation.
Node records retain nullable delegation bytes for verification from genesis. Topic fences and
shared/exclusive chain locks preserve repeatable-read write conflicts. Callers supplying such
transactions must retry the whole transaction after serialisation failure. Lock order remains
chain, sorted topics, then sequence counters. Sequence allocation occurs immediately before
insertion; the global sequence row remains a hub-wide publish throughput ceiling.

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

`getChainVersion({chainID})` returns a version or null; `getChainView` reads view/version in one
snapshot. Registration starts at 1; accepted rotations and effective adoptions increment it.
Replays, no-op adoptions and proofs leave it unchanged. Proof revision independently increments
only for new H entries or first rendezvous authority. A duplicate proof cannot mask an intervening
addition. Member publishes read chain/proof/declared node; rendezvous omits the node lookup.
PostgreSQL uses shared chain locks for those publishes and exclusive locks for rotation/adoption.
Binding may scan H for a live node; adoption can still traverse the tree.

Normal reads use indexed H membership and bounded frame batches. Union scans and metadata
aggregation may inspect many rows/maxima and are not constant work. Snapshot expectations include
binding, chain version and reader revision. No compatibility fallback or historical read policy
survives. The portable rules run in hub conformance on memory, decorated memory, SQLite and
PostgreSQL; database races, restart, bounded-work and query-plan tests add backend evidence.

## Delivery and storage limits

Held, unproved rows remain in storage until explicit acknowledgement, unsubscribe cleanup,
trim/depth or retention deletion removes them; later proof releases only surviving rows. They use
no receive credit or buffer while held. Receipts are per DID, so one same-DID device's explicit
mailbox acknowledgement affects the others. Mailboxes guarantee live completion or expiry:
passing the sealing epoch can lose a message even on one device. A future-node frame already
transmitted may return on reconnect; duplicate proof need not resend it on the same channel.
No mailbox drain barrier is supplied.

Default log depth is 1,000 per topic and maximum requested retention is 30 days, configurable.
Depth does not bound mailboxes or recipient bytes. Purge uses max(requested age, store default,
subscriber retention); `createHub` defaults hourly with a seven-day age floor and can disable it.
SQL's default 90-day idle subscription reaper stops new fan-out but leaves queued rows deliverable
under proof without re-subscription until payload expiry; memory has no reaper. A subscribed frame
can create one delivery row per recipient DID; a mailbox payload remains while any row remains.
There is no hard recipient row/byte quota. Without timely purge, finite retention and bounded
inputs there is no finite storage bound. Quotas and proof-age subscription policy are separate work.

## Hot-path benchmark

The dated figures below precede the exact-node read amendment. Current bounded-read tests supply
work counts and query plans for the final contract; no new latency measurements are claimed here.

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

Authenticated `hub/v1/info` accepts `{}` and returns `{ storeID: string }`.
`HubClient.info()` validates this response. Hub and mailbox views may expose
`info()` and shared views forward it. This is separate from unauthenticated
HTTP DID/protocol discovery. Info requires an authenticated caller and consumes
the per-DID rate limit. Each server start reads and caches the store ID once.

The SQL `hub_meta` identity survives reopen. A memory store generates a new ID
for each construction. IDs support equality and linkability only: cloning or
restoring an ID does not certify unchanged data. Restart the hub when replacing
or recreating its database so old connections and queued work are dropped.


## Host source ownership and handoff

Start deployments with fresh hub, anchor and cursor stores. There is no legacy reader or
migration service. The host durably associates each group's stores with its log before peer
construction and before the first source-dependent normal or recovery journal write. A
`logSource` is a non-empty string of at most 128 printable ASCII characters, compared only
for equality. For a new hub association, call authenticated `HubClient.info()` directly and
persist the association with `logSource: "hub:<storeID>"` and `hubStoreID: storeID`. Obtain loopback IDs from the
durable log owner and persist `loopback:<id>` for that log. Endpoint URLs, server DIDs and
absence of cursors cannot establish ownership.

On restart, use the saved association, including when either journal exists without a cursor
or the hub was reset while stopped. Fresh `info()` must never overwrite that association.
Resolve uncertain metadata writes by inspecting durable storage before allowing construction
or journal writes. Construct adapters and peers from saved expectations without awaiting
adapter readiness: offline construction is supported. Supply the same `hubStoreID` to the
adapter and its views. The checked connection gates first use and every reconnect. Conflicting
view expectations fail before topic use. Omitting `hubStoreID` leaves change detection to the
host. Keep the live log, source and adapter expectation immutable.

An unanchored source switch requires idempotent settlement and durable clearance of the
normal `CommitJournal` against its original log. Disposal and `drained()` follow. Durable
cleanup then removes the recovery record and abandoned positions while preserving
owed-entry intent. Disposal and
drain alone do not establish journal clearance. An accepted journal's `acceptedAs` and an
unaccepted journal's exact signed commit and `expectedHead` belong only to the original log.
If that log is unavailable, reset or uncleared, retain the journal and original ownership and
block replacement construction. Retain original ownership metadata through uncertain cleanup
or reassignment writes until durable inspection resolves the outcome. Reassign ownership
only after every obligation completes. Then use the new source namespace with empty pending
stores and no copied commit or app coverage, so initial fetches omit `after`. Anchored source
reassignment is unsupported. Own a group with one peer and complete disposal and drain before
handover. Shared hubs remain host-owned.

Restart the hub whenever replacing or recreating its database. Drop existing connections and
invalidate queued work before serving the new log. Continuously connected replacement is
unsupported. Each server start reads and caches `storeID()` once. SQL `hub_meta` identity
survives reopen. Memory identity lasts one store construction. IDs provide equality and
linkability only: cloning or restoring an ID does not certify unchanged data.
