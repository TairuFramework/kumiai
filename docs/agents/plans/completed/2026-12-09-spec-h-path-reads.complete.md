# Spec H slice 2b: path-scoped reads and held frames (complete)

Slice 2b of Spec H makes reads on chain-bound topics path-scoped. A member receives only frames on its proven path of the group's chain, at or above its read floor. Frames for descendants it has not yet proven are held in the store and released when it proves. The spec and the remaining slices (3 peer binding, 4 wake and discovery) are in `docs/agents/plans/next/2026-12-08-spec-h-hub-authorization.md`.

## What was built

- `@kumiai/hub-protocol`: pure path rules (`readScope`, `classifyFrame`, `isFrameVisible`, `liveTip`) shared by both stores and the hub. `fetchTopic` gains `scope` and `liveHead`. `HubStore` gains `getChainView`, `fetchPending` and `listPendingChains`. `PublishResult` and `StoredMessage` carry `nodeID`.
- `@kumiai/hub-store`: migration `4-hub-path-reads` adds the node tag on dedup receipts, `hub_removed_frames` tombstones and `hub_topics.tombstone_floor`. Trim, depth eviction and purge record tombstones. Existing topics seed `tombstone_floor` from `removed_through`.
- `@kumiai/hub-server`: read authorisation per action, an `onProved` wake, and a per-chain receive pump with channel-wide credit.
- `@kumiai/hub-client`: `fetchTopic` accepts `liveHead: true`.
- `@kumiai/hub-conformance`: path-read, tombstone and gap cases on memory, SQLite, Postgres and ICU Postgres. SQL race tests pin snapshot reads, page boundaries and the Postgres per-chain row lock.

## Design decisions

- Classification runs just before each write, against the latest proof. Each pump run reloads the chain view, so a proof moved by another hub instance fails closed on the next run.
- Held frames are pending delivery rows in the store, never in memory. Each pump run scans from the start of the chain's pending rows in 50-row pages with a scan-local cursor.
- Order within a chain holds per scan. A held frame released by a later proof can follow later-sequence frames of that chain already written. Live client paths keep no sequence cursor, so this is tolerated.
- A transient store error in the pump ends the receive channel, so the client reconnects and unacked rows replay. An unknown node tag fails closed and reports.
- A bound frame is written at most once per channel until acknowledged, including after an ack from a stale page.
- Scoped fetch reports an exact gap from tombstones. Below the tombstone floor, or with history pruned, the gap is conservative (true). SQL scoped fetch bounds its scans by cursor and loads payloads only for returned rows. Node and path comparisons stay in JavaScript because of ICU collation.
- Held frames released by a proof on another hub instance are delivered on that instance's next pump run or on reconnect. There is no cross-instance notification.

## Follow-on work

- `docs/agents/plans/next/2026-12-09-spec-h-path-reads-follow-ups.md`: parked review findings.
- rpc `readCommitHead` adoption of `liveHead` is not in this slice.

## Status

Complete. Slices 3 and 4 remain.
