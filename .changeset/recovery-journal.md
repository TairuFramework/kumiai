---
'@kumiai/rpc': patch
'@kumiai/rpc-conformance': patch
---

Require a per-group `RecoveryJournal` peer port. A recovery commit is recorded before it is published. Its confirmation is retried instead of publishing another. A restart abandons or finishes its own recovery commit. An unconfirmed publication is replaced after its request key expires. Owed re-enact entries survive restarts. Add the `RecoveryJournal` contract suite and a lineage check to the `GroupMLS` suite. The journal keeps the identities of abandoned recovery commits until the durable commit cursor passes them, so a cleared or replaced record never makes the commit walk report them as unmerged own work.
