---
'@kumiai/device': patch
---

Report an owed ledger entry as lost at most once. An entry reported by `commitLost` is not reported or committed again after a restart, also when a storage write fails in between.

`retryHubs()` now runs once more when it is called during another retry, so it also restarts a group that failed in between.

If a group cannot restart after a rejoin, it is now listed in `failedGroups()`, and `retryHubs()` starts it and sends its `hubChanged`. `join` resolves when the rejoin itself worked.

If a group cannot restart after a failed `forget`, it is also listed in `failedGroups()`, and `retryHubs()` starts it.
