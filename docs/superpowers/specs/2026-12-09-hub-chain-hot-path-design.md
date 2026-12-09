# Hub chain hot path - design

## Intent

Spec H slice 3 binds every group's topics to its chain. After that, every group publish, fetch, subscribe and receive frame runs through the chain authority layer. Today that layer costs work proportional to the chain's length, and a chain gains one node per epoch forever. This work makes the chain-authority database rows read per action independent of chain length, so slice 3 can ship without groups slowing down as they age.

Source: `docs/agents/plans/next/2026-12-08-hub-chain-hot-path.md`. It must land before slice 3.

## Goals

- A member or rendezvous publish reads a bounded number of rows, independent of chain length.
- Concurrent member publishes on one group do not serialise on the chain row.
- Chain authority reads on the hot paths (publish, scoped fetch, subscribe, receive gate, receive pump) do not load the whole chain on every call.
- Registration and binding stop fencing every publish and subscribe on the hub.
- A repeatable benchmark shows before and after numbers.

## Non-goals

- Replacing the global `hub_sequence` counter (see Approaches). It stays the hub-wide publish serialisation point.
- Cross-instance cache notification.
- Changing wire formats, error codes or chain rules.
- Client pacing for bound fetches. `HubLike.fetchTopic` sends no proof and the client does not know which topics are bound, so the rule has nothing to key on yet. It moves to slice 3, where clients learn their bindings (builder's call, recorded here).
- Proof recording. Spec H costs one prove per group per epoch, so `recordProof` keeps its full view and `FOR UPDATE`.

## Anti-goals

- Any fail-open read. A stale cache must never let a bound topic be read through the host hook, or let a frame off the reader's proven path leave the hub.
- Breaking the ordering premise of the 2b receive pump: per chain, frames commit in sequence order.
- Weakening repeatable-read safety on Postgres, or the existing race tests.

## Constraints

- Both contract suites run against the memory store, SQLite, Postgres and ICU Postgres. A double may be stricter than its port, never more permissive.
- Repo conventions apply (no internal-access hacks, no module mocking, no `/testing` exports, prefer `@sozai` utilities).
- Kumiai is in dev mode until 0.14, so port changes are allowed and need a release intent.

## Approaches

Considered for the global sequence counter, which serialises every Postgres publish until commit:

- **A. Keep the counter, take it last (chosen).** Do the hot-path items, and allocate the sequence number as the last step before the insert, so its lock is held as briefly as possible. No change to ordering or wire. Hub-wide publish throughput keeps a single-row ceiling, measured by the benchmark.
- **B. Per-topic counters.** Removes cross-topic contention, but receive `after` cursors and delivery IDs are hub-wide, so it breaks the wire contract and every cursor consumer. Rejected.
- **C. Postgres `SEQUENCE` with a safe-visibility watermark.** Removes the ceiling, but delays visibility and touches fetch, receive, the pump and conformance. High ordering risk. Becomes its own spec if the benchmark shows the ceiling matters.

The user picked A.

## Design

### 1. Store: bounded publish reads

- Member publish reads the proof row and the one target node row, not the chain view.
- Rendezvous publish reads only the proof row.
- Rotation and adoption keep the full view and `FOR UPDATE`. Rotation replay uses the existing indexed accepted-rotation lookup instead of scanning nodes.
- On Postgres, member and rendezvous publishes lock the chain row `FOR SHARE`. Adoption and rotation keep `FOR UPDATE`, so a member publish still cannot interleave with an adoption that would supersede its node.
- `nextSequenceID` moves as late as possible in the publish transaction.

### 2. Store: `getChain` is a plain read

`getChain` stops taking a locking transaction on SQL. A new cheap existence or version read serves callers that only need to know the chain exists (`resolveBinding`).

### 3. Server: chain view cache keyed by a chain version

Scoped and live-head fetches stop building a full view inside the store. The server computes the reader's scope from its cached view and passes the scope with the chain version and the exact proof tuple (latest node, first node) it used. Inside its snapshot the store compares both with the chain row and the reader's proof row. A proof can move without changing the chain version, so both checks are required. On any mismatch, or a frame whose node is unknown to the passed state, the store refuses with a stale-view result and returns no data. The server then recomputes and retries once, and fails closed after that. The memory store enforces the same checks, so it is never more permissive than SQL.


- The chain row gains a monotonic version. Registration sets it atomically with the root node. An accepted rotation bumps it with the child insert and commit-head advance. Controller adoption and witness adoption inside `recordProof` bump it with every node-state and controller change. A replayed rotation and a no-op adoption do not bump it.
- Proof changes do not bump the version. Every consumer of cached state also validates the reader's proof tuple, as in fetch above.
- A view and its version always come from one snapshot, preserving the existing `getChainView` snapshot boundary.
- In the receive pump, a frame whose node is unknown to the cached view forces a reload. It is never written or acknowledged on stale state. A frame that is merely off the reader's path is filtered as today. Before writing a frame, the pump re-checks the proof tuple, so a proof moved by another instance while the pump waited for credit is caught.
- The hub-server caches chain views in process, keyed by chain ID and version. A hot path reads the version (one row) and the proof (one row), and reloads the view only when the version moved.
- This keeps the 2b fail-closed rule: each pump run and each scoped read still observes the latest stored proof and chain state, including changes made by another hub instance.

### 4. Server: binding cache, positive only

- Bound results are cached for the process lifetime. Bindings never change once written.
- Unbound results are not cached. A stale "unbound" would route a later-bound topic through the host hook and fail open.
- `handlers.ts` passes the binding it already read into the chain layer, so one action performs one binding lookup.
- The per-frame unbound lookup in the receive drain and gate goes away another way: the store's pending and fetch reads return each row's `TopicBinding | null` from a join in the same snapshot (a port change). General fetch uses a left join, and the chain-filtered pending join stays. A row with a null binding is authorised by the host hook as today. Binding kind is returned, not inferred from `nodeID`, because rendezvous frames on bound topics carry a null node.

### 5. Store: topic-scoped serialisation replaces the hub-wide fence

- An advisory lock alone is not enough on Postgres. Under repeatable read the snapshot is taken when the lock statement starts, before it waits, and an advisory lock causes no write conflict. A bind could then miss a frame or subscription committed while it waited, and fail open.
- The replacement is a persistent per-topic write-conflict row in its own table, keyed by topic ID and honouring the database prefix. Every publish, subscribe, register and bind performs an insert-or-actual-update on its topic's row before any binding or occupancy check, even when the row does not exist yet. `INSERT ... DO NOTHING` is not enough, because it causes no write conflict. A concurrent write on the same topic then aborts the bind with `40001`, as the global fence does today, but only for that topic. The migration creates rows for existing topics.
- This covers topics that only have subscriptions or delivery rows, which have no `hub_topics` row.
- The global no-op updates on `hub_sequence` and `hub_subscription_sequence` go.
- Lock order stays the 2a rule: the chain row first, then topic rows in sorted order, then the sequence counters. An unbound writer never takes a chain lock after its topic lock. Member publish takes the chain `FOR SHARE` before its topic row, so it cannot deadlock with a bind holding the chain `FOR UPDATE`.
- The race tests keep their expectation: a writer committed during a bind is never missed. The bind fails with `40001` or `TopicInUseError`, never succeeds.

### 6. Benchmark

A repo-local benchmark, not part of the unit gate, measures on SQLite and Postgres:

- a member publish on a chain with 1000 nodes (rows read and latency),
- concurrent member publishes on one group and across many groups (throughput),
- a receive pump run and a scoped fetch on the same chain.

A gated test asserts the bounded-rows property: it counts chain-authority rows returned (not queries) for a member publish at several chain lengths, and the count must not grow. The benchmark states its workload and whether caches are warm. CPU work in the path rules (`readScope`, classification) still grows with path length and is out of scope.

### 7. Tests that must hold

- The Postgres race tests keep their assertions. Their barriers move where they waited on the full-view query or expected `FOR UPDATE` on member publishes.
- A new barrier test pauses a publish after sequence allocation and shows another publisher cannot expose a higher sequence while the first is uncommitted.
- The 2b pagination and snapshot race tests stay green.

## Left to the builder

- The exact version column name.
- How the bounded-rows test counts queries (for example a Kysely query hook or a delegating store wrapper).
- Whether rotation can also avoid the full view. It runs once per epoch, so it is acceptable either way.
- Benchmark tooling (`vitest bench` or a plain script), as long as it is repeatable and documented.
