---
'@kumiai/mls': patch
---

Make `GroupHandle.clone` cheap for groups with a long history: clones share frozen ledger entries, records and controller events, and keep their own maps. Ledger entries, the anchor and registry records read from a handle are now frozen, and so are results of `verifyLedgerEntry`, `applyLedgerEntries` and `onLedgerEntries`.
