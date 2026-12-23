---
'@kumiai/mls-rpc': minor
---

In a group managed by its creator, `applyRecovery` joins with the ledger from the recovery reply. The recovered handle has its full ledger at once, and the joining checks run before the commit is built. If the ledger shows that this device was removed, `applyRecovery` throws `RemovedMemberError` instead of returning `null`.

This needs the `@kumiai/mls` release that adds `RemovedMemberError`.
