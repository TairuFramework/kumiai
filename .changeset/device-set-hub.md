---
'@kumiai/device': minor
---

Add `group.setHub({ hub })`, which moves an unanchored group from the local log to a hub, and the `hubChanged` event.
Unsent messages, owed ledger entries and messages waiting for a handler are kept.
