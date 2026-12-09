# @kumiai/hub-conformance

The contract suites cover the `HubStore` storage and chain authority contracts of `@kumiai/hub-protocol`,
and the `LogHub` / `MailboxHub` seam. Callers run these vitest suites inside their own test run.

## The rule

**Every hub implementation passes these, and so does every double that stands in for one.** A double
that answers where its real hub refuses hides a production defect behind a green suite: the code
under test never meets the refusal it will meet in production, so the bug it has cannot fail. That
is what the `LogHub` suite was written for — three separate in-repo doubles had an infallible
`subscribe` while the real hub refuses a retention above its ceiling, and that hid a swallowed
subscribe failure that stalls a peer permanently.

Each clause here exists because a plausible implementation gets it wrong. Three on the store suite
are load-bearing: a store treating `retain` as a no-op passes all but "the retention class governs
deletion"; one deriving all retention from delivery passes all but "publish with no subscribers is
retained"; one hanging the idempotency key off the message row passes all but "the dedup record
outlives the log".

## Exports

- `testHubStoreConformance({ createStore, maxRetention, maxDepth? })` — the `HubStore` contract.
- `testHubChainConformance({ createStore })` - the chain authority contract. `HubChainConformanceParams` is its public parameter type.
- `testLogHubConformance({ createHub, maxRetention, maxDepth, label })` — the log seam.
- `testMailboxHubConformance({ createHub, maxRetention, maxDepth, label })` — the mailbox subset,
  which every `LogHub` run includes.
- `testMailboxAckConformance({ createHub, maxRetention, maxDepth, label, redeliver })` — the
  redelivery clause a hub that declares an `ack` must answer for. Needs only
  `subscribe`/`publish`/`receive`, so a `MailboxHub`-shaped subject with no readable log can opt in
  directly. `redeliver` is **required**, not optional — it must trigger the hub's reconnect-backlog
  replay for a subscriber, not merely whatever a still-open `receive` would push on its own. Opting
  into this suite is a claim that the hub's ack suppresses a redelivery; a hub that cannot
  demonstrate the redelivery its ack is meant to suppress cannot substantiate that claim, and every
  "not redelivered" clause would otherwise pass against a hub that never redelivers anything, acked
  or not.
- `testLogAckConformance({ createHub, maxRetention, maxDepth, label })` — the log-survives-ack
  clause, needing `fetchTopic`, so it stays `LogHub`-shaped only.
- `testAckConformance({ createHub, maxRetention, maxDepth, label, redeliver })` — the composite of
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
`ChainConformanceStoreOptions` supplies optional `now` (Unix milliseconds), `maxDepth` and `tombstoneRetention` (seconds).
Factories must honour these options for deterministic eviction and tombstone-horizon cases.
Use default retention zero so its trim-and-purge replay case can remove the retained frames.

```ts
import { testHubChainConformance } from '@kumiai/hub-conformance'
import { createMemoryStore } from '@kumiai/hub-server'

testHubChainConformance({ createStore: (options) => createMemoryStore(options) })
```

The suite covers genesis idempotency, topic occupancy, proof history, live-node publishing, rotation replay, delegation nonces and witness/controller adoption.
It also checks controller handovers and replay after trim and purge.

Chain view and pending-delivery cases exercise `getChainView`, `fetchPending` and `listPendingChains`, including inclusive pagination and rendezvous deliveries.
Publish cases verify `PublishResult.nodeID` and populated delivery tags, including deduplicated receipts after proof changes and frame deletion.
Scoped fetch cases verify path cutoffs, read floors, hidden-row pagination, durable commit heads and visible removal gaps.
Tombstone cases cover exact gaps within the horizon and conservative fallback after pruning.
Live-head cases require no subscription and return only the adopted path's head.

Run it against memory, frozen memory through the reaping decorator, SQLite and Postgres.
Separate-connection database races and reopen checks remain necessary alongside this suite.

## Store suites and hub seam suites

`testHubStoreConformance` and `testHubChainConformance` check a `HubStore`. What the rpc
and tunnel suites execute against are `LogHub`s — a different, narrower shape — and until the second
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
Hosts **must** also run it against their real database over **separate connections** — that is the
only version that proves the head comparison, sequence mint, append and head advance happen in one
transaction.
