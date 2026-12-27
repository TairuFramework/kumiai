---
"@kumiai/hub-client": patch
---

A request that reaches `requestTimeoutMs` no longer counts as an answer from the hub, and `isHubReply` returns `false` for it. An opening in which no subscribe was answered now fails and reconnects with backoff instead of reporting `connected`. A subscribe without an `ownerSignal` that times out on an open connection is sent again on that connection, with backoff and by `retryNow()`.
