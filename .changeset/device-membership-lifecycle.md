---
'@kumiai/device': minor
---

Support rejoining through a newer invite while retaining group and protocol objects. Drain the old peer before installing a new membership.

List removed groups with their status. Add transactional forgetting, including failed groups, with a forgotten hook and retained anchor tombstones.

Bound commit settlement waits to 30 seconds, retain controller chains when reissuing ledger receipts, and preserve commit errors when cleanup fails.
