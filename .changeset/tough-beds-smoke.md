---
"@kumiai/hub-protocol": minor
"@kumiai/hub-store": minor
"@kumiai/hub-server": minor
"@kumiai/hub-conformance": minor
"@kumiai/hub-client": minor
---

Add path-scoped reads and held delivery frames for chain-bound topics. `HubStore` requires `getChainView`, `fetchPending` and `listPendingChains`. `PublishResult.nodeID` preserves accepted tags on deduplicated receipts, and delivery reads populate `StoredMessage.nodeID`. `fetchTopic` accepts `scope` and `liveHead`, with durable path heads and exact visible removal gaps within the tombstone horizon. The `hub/v1/topic/fetch` wire request accepts `liveHead: true` for proof-authorised commit-head reads without subscription. `HubClient.fetchTopic` exposes the optional `liveHead: true` request option.

Receive uses per-chain pumps, durable held rows and channel-wide credit, with no bound-frame resend on ack timeout. Both stores accept `tombstoneRetention` in seconds, defaulting to 30 days from original frame storage. Migration `4-hub-path-reads` adds receipt node tags, `hub_removed_frames` and `hub_topics.tombstone_floor`. Extend chain conformance with pending reads, tags, path visibility, gap horizons and live heads.

`HubStoreErrorEvent` adds the `receive` member for fail-closed reporting and channel teardown on store failure. Exported `ClientEntry` requires `onProved`. Export `LiveMessage` for registry writers and client entries.
