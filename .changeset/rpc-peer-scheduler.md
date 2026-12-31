---
"@kumiai/rpc": patch
"@kumiai/rpc-conformance": patch
---

A group peer now keeps its background retries in the scheduler of the `runtime` that it is given, in a scope named `group-peer`. This covers the retry of a failed start, of an anchored activation, of a recovery, of reading the outbox and of reading pending frames, and the regular check of the installed node. Delays and limits stay the same. `dispose()` of the peer also disposes the scope, and disposing the scheduler of the application stops these retries.
