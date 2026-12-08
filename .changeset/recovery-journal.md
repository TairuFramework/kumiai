---
'@kumiai/rpc': patch
'@kumiai/rpc-conformance': patch
---

Add an optional per-group `RecoveryJournal` peer port. A recovery commit is recorded before it is published, its confirmation is retried instead of publishing another, a restart abandons or finishes its own recovery commit with at most one fresh publication, and owed re-enact entries survive restarts. Add the `RecoveryJournal` contract suite and a lineage check to the `GroupMLS` suite. The journal keeps the identities of abandoned recovery commits until the durable commit cursor passes them, so a cleared or replaced record never makes the commit walk report them as unmerged own work.
