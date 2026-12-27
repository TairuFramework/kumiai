---
'@kumiai/mls-rpc': minor
---

In a group managed by its creator, `applyRecovery` joins with the ledger from the recovery reply. The recovered handle has its full ledger at once, and the joining checks run before the commit is built. If the ledger shows that this device was removed, `applyRecovery` throws `RemovedMemberError` instead of returning `null`.

`applyRecovery` returns `null` for a reply that is not from an admin in the requester's own roster, and for a reply that lacks a removal note the requester already holds. A `confirmed` verdict from anyone else is `advisory`. While the roster has no admin besides the creator, every current member counts. The port has the new method `trustedResponders()`.

This needs the `@kumiai/mls` release that adds `RemovedMemberError`.
