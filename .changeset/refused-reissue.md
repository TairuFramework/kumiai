---
"@kumiai/device": patch
---

When `admitCommit` refuses lost ledger entries that the device commits again, the device settles their receipt and reports them with `commitLost`.
