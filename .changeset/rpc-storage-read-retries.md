---
'@kumiai/rpc': patch
---

Let a group peer recover by itself from a storage read that fails once.

A failed pass over the commit log is now tried again after a wait that doubles up to one minute, until it works or the peer is disposed. A pass is the whole sequence from the journal replay to the delivery of app messages, and only a pass that completes all of it ends the retry. A missing ledger is asked for by the same retry. Before, a commit that arrived while a journal read failed was left until the next delivery or `replay()`. The same applies to unread messages when the app cursor store fails, and to the end of a rejoin that still waits for its ledger.
An unanchored peer whose start fails with an `unavailable` or `outcomeUnknown` error before it opens its commit log starts again after the same kind of wait. Calls made in between still reject with the error of that start.
`bootstrapped` is now sent once when the write that ends a rejoin was stored but its reply was lost. That case no longer starts a second rejoin.
A peer that does not yet listen on the topics of its installed epoch does so in the next pass.
A recovery that ends without the full ledger asks for it again by itself, also when the group is idle. A commit that arrives while a retry is due no longer causes a second ledger request.
One failed load of the anchor store no longer blocks later anchor changes of a peer that holds no saved proof.
An anchored peer whose `GroupMLS.readEpoch()` rejects with an `unavailable` or `outcomeUnknown` error during genesis verification verifies again after the usual wait of the lifecycle. The group stays blocked until then. Such a `HubActivationError` has `isTemporary` set. Every other genesis failure still stops the group.
While a rejoin only misses its ledger, a commit delivery, a refused commit, a queued app message, a dropped app frame or a repaired recovery record starts no second rejoin.
A pass no longer waits for a subscription that itself waits for the installed proof. It fails and is tried again, so the lifecycle can verify the group and install the proof.
These failures are reported through the `kumiai.rpc` logger. An anchored peer still reports its lifecycle failures through its error handler.
