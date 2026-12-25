---
"@kumiai/device": minor
---

A role change of a lost commit no longer undoes a newer one for the same member. It is resent only when its `ord` is a newer hybrid logical clock stamp; the other entries of the commit are still resent. The `admitCommit` and `commitLost` notices and `CommitLostError` gain `droppedTokens`, which lists the ledger entries that did not reach the group. `commitLedger` applies the same rule when another commit overtakes it.
