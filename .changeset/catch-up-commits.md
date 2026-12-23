---
'@kumiai/rpc': patch
---

Add `peer.catchUpCommits()`, which reads the commit log to its head and says whether every commit the hub held is applied: `current`, `stranded` or `closed`.
The commit cursor has a new optional `unproven` field. App outbox stores must keep it.
Typed `GroupPeer` doubles must add `catchUpCommits()`.
