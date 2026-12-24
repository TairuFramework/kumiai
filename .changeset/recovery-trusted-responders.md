---
'@kumiai/rpc': patch
---

Recovery no longer brings back a removed device in groups managed by their creator. `GroupMLS` has a new optional method, `trustedResponders()`. When it returns a list, a peer keeps waiting after a refused recovery reply, and it answers or confirms a recovery only when it has applied the whole commit log.
Ports without the method behave as before. A host that wraps the port of `@kumiai/mls-rpc` must pass the method through.
