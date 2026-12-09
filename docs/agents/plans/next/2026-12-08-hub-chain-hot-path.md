# Hub chain hot-path cost

Status: implemented on the hub-chain-hot-path branch. Baseline benchmark and controller gates remain pending before Spec H slice 3.

## Problem

Bound-topic actions in the hub chain authority layer cost more than they need to.

- A member or rendezvous publish loads the whole chain view under `FOR UPDATE`. That is every node row, and a chain gains one node per epoch forever.
- Every publish of a group therefore serialises on one chain row lock, even when no adoption can happen.
- `getChain` on the SQL store runs as a locking transaction, but callers use it as a plain read.
- The server chain layer resolves the binding and loads the chain on every bound action and every bound receive frame, with no cache.
- Registration and binding fence both global sequence rows, blocking unrelated publishes and subscriptions until commit.
- Under repeatable read, those fences can abort unrelated writes with `40001`. Registration is open to any DID within its rate limit.
- Every unbound receive frame now makes a `getTopicBinding` store query before the host-hook decision cache.

Correctness is not affected. The cost grows with group traffic once slice 3 binds group topics.

## Proposed work

1. Member and rendezvous publishes read only the proof row and the one target node. Lock the chain `FOR SHARE` for them. Adoption and rotation keep `FOR UPDATE`.
2. Make `getChain` a plain read on the SQL store.
3. Cache topic bindings in the hub server process. Bindings are immutable once written, so a positive cache needs no invalidation. Cache negative results only with a short expiry, because an unbound topic can be bound later.
4. Replace the hub-wide binding snapshot fences with topic-scoped serialisation while preserving repeatable-read safety.
5. Measure before and after with a publish benchmark on a chain with many nodes.
6. Give bound topic fetches a client pacer token before slice 3. Unbound fetches retain zero-token pacing.

## Acceptance

- The chain conformance suite and the race tests still pass on memory, SQLite and Postgres.
- A member publish on a chain with 1000 nodes reads a bounded number of rows.
- Concurrent member publishes on one group no longer serialise on the chain row.
