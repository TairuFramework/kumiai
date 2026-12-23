---
'@kumiai/device': minor
'@kumiai/rpc': patch
---

Recover groups automatically after lost decrypt state and expose recovery and activation health.
Peers report an accepted hub proof through the new optional `onActivated({ epoch })` callback.
Keep owed ledger entries and unsent messages across recovery, and cancel recovery when the group stops.
