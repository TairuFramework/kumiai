---
'@kumiai/device': minor
'@kumiai/rpc': patch
---

Recover groups automatically after lost decrypt state and expose recovery and activation health.
Peers report an accepted hub proof through the new optional `onActivated({ epoch })` callback, and `peer.isActivated()` tells whether they may publish now.
Typed `GroupPeer` doubles must add `isActivated()`.
Keep owed ledger entries and unsent messages across recovery, and cancel recovery when the group stops.
