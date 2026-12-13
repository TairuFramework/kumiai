# @kumiai/hub-conformance

The contract suites cover the `HubStore` storage and chain authority contracts of `@kumiai/hub-protocol`,
and the `LogHub` / `MailboxHub` seam. Callers run these vitest suites inside their own test run.

**Deployment: hub stores must start fresh. There is no migration or old-schema reader.** Do not open an existing hub database with this release. The coordinated 0.14 contract changes do not activate bound peers.

## The rule

**Every hub implementation passes these, and so does every double that stands in for one.** A double
that answers where its real hub refuses hides a production defect behind a green suite: the code
under test never meets the refusal it will meet in production, so the bug it has cannot fail. That
is what the `LogHub` suite was written for - three separate in-repo doubles had an infallible
`subscribe` while the real hub refuses a retention above its ceiling, and that hid a swallowed
subscribe failure that stalls a peer permanently.

Each clause here exists because a plausible implementation gets it wrong. Three on the store suite
are load-bearing: a store treating `retain` as a no-op passes all but "the retention class governs
deletion"; one deriving all retention from delivery passes all but "publish with no subscribers is
retained"; one hanging the idempotency key off the message row passes all but "the dedup record
outlives the log".

## Exports

- `testHubStoreConformance({ createStore, maxRetention, maxDepth? })` - the `HubStore` contract.
- `testHubChainConformance({ createStore })` - the chain authority contract. `HubChainConformanceParams` is its public parameter type.
- `testLogHubConformance({ createHub, maxRetention, maxDepth, label })` - the log seam.
- `testMailboxHubConformance({ createHub, maxRetention, maxDepth, label })` - the mailbox subset,
  which every `LogHub` run includes.
- `testMailboxAckConformance({ createHub, maxRetention, maxDepth, label, redeliver })` - the
  redelivery clause a hub that declares an `ack` must answer for. Needs only
  `subscribe`/`publish`/`receive`, so a `MailboxHub`-shaped subject with no readable log can opt in
  directly. `redeliver` is **required**, not optional - it must trigger the hub's reconnect-backlog
  replay for a subscriber, not merely whatever a still-open `receive` would push on its own. Opting
  into this suite is a claim that the hub's ack suppresses a redelivery; a hub that cannot
  demonstrate the redelivery its ack is meant to suppress cannot substantiate that claim, and every
  "not redelivered" clause would otherwise pass against a hub that never redelivers anything, acked
  or not.
- `testLogAckConformance({ createHub, maxRetention, maxDepth, label })` - the log-survives-ack
  clause, needing `fetchTopic`, so it stays `LogHub`-shaped only.
- `testAckConformance({ createHub, maxRetention, maxDepth, label, redeliver })` - the composite of
  the two above, for a `LogHub`-shaped double. `testMailboxAckConformance` and
  `testLogAckConformance` are the finer-grained entry points a `MailboxHub`-shaped subject (no
  `fetchTopic`) must use instead. All three are opt-in and separate from the two suites above:
  `ack?` is optional on the contract, so folding these clauses into the main suite would make them
  pass vacuously on a hub with no ack at all.

```ts
import { testHubStoreConformance } from '@kumiai/hub-conformance'
import { createMemoryStore } from '@kumiai/hub-server'

testHubStoreConformance({
  createStore: () => createMemoryStore({ retention: { max: 3600 } }),
  maxRetention: 3600,
})
```

`createStore` must return a fresh empty store per case, configured with **default retention zero**,
so `purge({ olderThan: 0 })` can empty a topic whose only subscriber holds the default. A non-zero
default floors the age bound and the purge-empties clauses never fire. `maxDepth` is optional and
counts log frames only: omit it and the depth clause is skipped.

## Chain conformance

`testHubChainConformance` runs alongside `testHubStoreConformance` for every `HubStore` implementation and double.
Its `createStore(options?)` callback returns a fresh empty `HubStore`, directly or through a promise.
`ChainConformanceStoreOptions` supplies optional `now` (Unix milliseconds) and `maxDepth`.
Factories must honour these options for deterministic eviction and permanent removal-maxima cases.
Use default retention zero so its trim-and-purge replay case can remove the retained frames.

```ts
import { testHubChainConformance } from '@kumiai/hub-conformance'
import { createMemoryStore } from '@kumiai/hub-server'

testHubChainConformance({ createStore: (options) => createMemoryStore(options) })
```

The suite covers genesis idempotency, topic occupancy, cumulative exact H, any-live binding,
declared live-node publishing, node/proof checks before ordinary dedup and liveness after receipt
lookup, rotation replay, delegation nonces and witness/controller adoption. Dead/superseded
proofs retain reads; no implicit ancestor, intervening epoch or acceptance cut remains.

`getProof` exposes `epochProven`, `rendezvous`, distinct-event `revision` and chain/DID identity.
`BoundRead` is `{chainID, node?, expect: {version, proof: {did, revision}}}`; pending reads require
that recipient expectation too. Wrong DID/stale expectations fail without data or deletion.
Exact/union fetch filters before pagination and metadata. `head`/`oldest`/`gap` follow H, permanent
monotone topic/node removal maxima survive deletion/reopen, and mailbox cleanup creates no log gap.
A child acceptance never leaks into its normal commit head. Explicit-parent CAS stays separate.
`liveHead` is frame-free and needs no subscription. Rendezvous retains its exemption.

Pending scans filter by H or rendezvous before limit/hasMore, use inclusive cursors and require
no current subscription. No-chain stores return empty pending pages and keep unbound fetch.
Rows without exact proof remain held without automatic acknowledgement. Proof releases only
surviving rows. SQL reaping leaves queued rows; unsubscribe cleans them up. Pump-specific tests
cover selector refresh, malformed tags, credit waits, restarts and channel replacement.

Publish cases check accepted `nodeID` on receipts after frame deletion. Wire integration verifies
caller `node` forwarding, fetched/received `nodeID`, transition bytes and log positions. Unsupported
chain doubles must reject node-bearing operations, never silently accept them as unbound.
Run both store suites on memory, frozen memory through the reaping decorator, SQLite and
PostgreSQL. Seam suites run against real adapters and every double. Separate-connection races,
reopen, bounded-read/query-plan tests and authenticated integration remain necessary.

[`hub-proof-authority.test.ts`](../../tests/integration/test/hub-proof-authority.test.ts) covers
same-DID P/C/late-P authority, other-DID/controller adoption, sparse nodes 1/8, exact/union
pagination, parent CAS versus read heads, R/liveHead, receipt/replay and held rows below receive
`after`, on memory, SQLite and PostgreSQL. Peer activation and reachable cursor/sibling/watch
scenarios remain prerequisites in the persistent slice 3 plan; no bound peer is activated here.

## Store suites and hub seam suites

`testHubStoreConformance` and `testHubChainConformance` check a `HubStore`. What the rpc
and tunnel suites execute against are `LogHub`s - a different, narrower shape - and until the second
suite existed those were checked by nothing.

The log suite is deliberately **not** the store suite behind an adapter. A `HubStore` adapter over a
`LogHub` would have to implement the storage semantics the store suite checks (delivery-derived
mailbox GC, the age bound, ack accounting), at which point the suite is testing the adapter. Only
the clauses a `LogHub` can answer for on its own live there; the rest stay on the store suite.

The hub shapes in the log suite are re-declared structurally rather than imported from
`@kumiai/hub-tunnel`, because `hub-tunnel` runs the suite over its own double and the import would
put a cycle in the package graph. Structural typing means a real `LogHub` satisfies them without a
cast.

## Atomicity cannot be proven in-process

The racing-publish clause runs N publishes concurrently against one instance, which a
non-transactional read-then-write compare-and-set store still passes, because nothing interleaves.
Hosts **must** also run it against their real database over **separate connections** - that is the
only version that proves the head comparison, sequence mint, append and head advance happen in one
transaction.

## Storage limits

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
