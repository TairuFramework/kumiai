# Hub chain hot path

Status: complete (2026-12-09). Packages: `hub-protocol`, `hub-store`, `hub-server`, `hub-conformance` (minor intent, migration `5-hub-hot-path`).

## Goal

Make bound-topic actions cost rows independent of chain length before Spec H slice 3 binds every group topic. Before this work, a member publish loaded the whole chain view under `FOR UPDATE`, every publish of a group serialised on the chain row, binding fenced hub-wide rows, and the server reloaded the chain on every bound action and receive frame.

## Key decisions

- **Global sequence counter kept.** `hub_sequence` stays the ordering authority. It is allocated last, immediately before the frame insert, and its row lock is held to commit. Per-chain commit order therefore equals sequence order, which the receive pump relies on. Replacing the counter was rejected as out of scope.
- **Chain version.** `hub_chains.version` is set to 1 at registration and bumped in every transaction that inserts a node or changes node state or controller. Proof changes do not bump it, so consumers also compare the proof tuple (first node, latest node).
- **Bounded publish.** Member and rendezvous publishes take the chain row `FOR SHARE` and read one proof row and one node row. Rotation, adoption and bind keep `FOR UPDATE` and the full view.
- **Per-topic fences.** `hub_topic_fences` rows replace the hub-wide binding fence. Every write is an insert or an actual row update (toggle `touched = 1 - touched`), never `DO NOTHING`, so repeatable-read writers on one topic conflict. Lock order: chain row, topic fences sorted, sequence counter.
- **Server cache.** `ChainCache` holds views keyed by chain version (bounded LRU, shared in-flight loads) and bindings. Only found bindings are cached; unbound results are never cached, because a topic can be bound later.
- **Store-side expectations.** Scoped fetch and live head pass a `ViewExpectation` (version plus proof tuple) and the expected binding, including "unbound". The store checks them inside the snapshot that reads frames and throws the internal `StaleViewError`. The server re-authorises once, then fails closed with `AuthorizationDeniedError`. A version match proves the server's view knows every node, so off-path or unknown-node frames are filtered, never returned.
- **Bindings from a join.** `StoredMessage.binding` comes from the fetch query. `undefined` means unknown and is resolved, never treated as unbound. The binding never reaches the wire.
- **Receive pump.** Uses the shared cache, reloads on unknown nodes, and re-reads the proof before writing and before any drop or acknowledgement, rescanning when it moved.

## What was built

Migration 5 (version column, fence table seeded from all topic sources), bounded publish paths, snapshot `getChain`, the chain cache, fetch expectations, binding join, pump proof rechecks, conformance and Postgres race tests (bounded-rows counter at 10, 100 and 1000 nodes, fence conflict, sequence visibility order), and a `vitest bench` in `hub-store` with before and after numbers in its README.

Results (single paired run): publish on a 1000-node chain reads 3 authority rows instead of 2001; SQLite 4.15 ms to 0.26 ms, Postgres 41.0 ms to 5.5 ms; warm receive pump reads 3 rows.

The branch also fixed three defects that predated it: an in-flight unbound fetch could read a topic bound mid-request without a scope; a remote proof move could make the pump acknowledge a frame the reader was entitled to; the memory store deduplicated publishes by publish ID alone, unlike SQL.

Follow-ups: `docs/agents/plans/next/2026-12-09-hub-chain-hot-path-follow-ups.md`.
