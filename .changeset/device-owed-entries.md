---
'@kumiai/device': patch
---

Report an owed ledger entry as lost at most once. An entry reported by `commitLost` is not reported or committed again after a restart, also when a storage write fails in between.

`retryHubs()` now runs once more when it is called during another retry and a group failed that this retry has not tried. Other calls join the running retry, and two retries never overlap. One retry tries each group at most once, and it waits up to 5 seconds for the restarted groups to start or fail again. A `groupFailed` listener can therefore always call it, and every call ends.

If a group cannot restart after a rejoin, it is now listed in `failedGroups()`, and `retryHubs()` starts it and sends its `hubChanged`. `join` resolves when the rejoin itself worked.

If a group cannot restart after a failed `forget`, it is also listed in `failedGroups()`, and `retryHubs()` starts it.
