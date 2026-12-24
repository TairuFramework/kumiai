---
'@kumiai/rpc': patch
---

Add `peer.catchUpCommits()`, which reads the commit log to its head and says whether every commit the hub held is applied: `current`, `stranded` or `closed`.
The log counts as read to its head only when the peer has reached the highest head that the hub named during that read.
The commit cursor has a new optional `unproven` field. App outbox stores must keep it.
Typed `GroupPeer` doubles must add `catchUpCommits()`.
