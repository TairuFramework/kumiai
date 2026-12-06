---
"@kumiai/mls": patch
"@kumiai/mls-rpc": patch
---

Fold the ledger once per external join, add `sealEntriesForHandle` to seal commit companion entries against a supplied handle, and drop an unreachable catch in recovery.
