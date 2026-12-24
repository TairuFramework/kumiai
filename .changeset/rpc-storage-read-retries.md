---
'@kumiai/rpc': patch
---

Let a group peer recover by itself from a storage read that fails once.

A failed pass over the commit log is now tried again after a wait that doubles up to one minute, until it works or the peer is disposed. Before, a commit that arrived while a journal read failed was left until the next delivery or `replay()`. The same applies to unread messages when the app cursor store fails, and to the end of a rejoin that still waits for its ledger.
An unanchored peer whose start fails with an `unavailable` or `outcomeUnknown` error before it opens its commit log starts again after the same kind of wait. Calls made in between still reject with the error of that start.
One failed load of the anchor store no longer blocks later anchor changes of a peer that holds no saved proof.
These failures are reported through the `kumiai.rpc` logger. An anchored peer still reports its lifecycle failures through its error handler.
