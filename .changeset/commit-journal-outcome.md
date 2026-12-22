---
"@kumiai/rpc": minor
"@kumiai/rpc-conformance": minor
---

`CommitJournal.clear` takes `{ publishID, outcome }` instead of a publish ID. `outcome` is `installed`, `rebuilding`, `lost` or `recovered`, so a journal can tell a lost commit from one that is being rebuilt. Every journal implementation must accept the new parameter.
