---
'@kumiai/hub-protocol': minor
'@kumiai/hub-store': minor
'@kumiai/hub-server': minor
'@kumiai/hub-conformance': minor
---

Bound chain-authority reads on member publishes and cache chain views in the server.

Add `ChainRecord.version` and `getChainVersion`. Require `FetchTopicParams` expectations
for scoped and live-head reads, including the chain version and exact reader proof tuple.
Add optional `FetchTopicParams.expectedBinding`, including explicit null for unbound reads, validated inside the read snapshot.
Reject stale expectations with `StaleViewError` and retry authorisation once in the server.
Return `StoredMessage.binding` from fetch and pending reads in the same snapshot.

Apply migration `5-hub-hot-path` for chain versions and persistent per-topic fences.
Member publishes use shared chain locks. Registration and binding fence only their topics.
The global publish sequence remains the hub-wide throughput ceiling.
