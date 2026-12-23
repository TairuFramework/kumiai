---
'@kumiai/rpc': minor
---

Let a host close the log of a peer at one commit with the new optional `isLogClosed()`.
A closed peer applies no later commit, starts no recovery and keeps logged messages in the outbox. `commit()` and `recover()` reject with `LogClosedError`.
`peer.leaveLog({ read })` settles the journals locally and returns lost commits and owed entries.
Recovery failures can have the new reason `log-closed`.
Typed `GroupPeer` doubles must add `leaveLog()`.
