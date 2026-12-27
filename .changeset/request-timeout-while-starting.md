---
'@kumiai/rpc': patch
'@kumiai/broadcast': patch
---

`timeoutMs` on a protocol's `gather` and `request` now counts from the call. Before, the call first waited for the peer to be ready without a limit, so it stayed pending while the hub was unreachable. A `gather` that runs out of time then resolves with `[]`, a `request` rejects with its usual timeout error. A call that ends while it still waits, for the peer or for its own subscription, is not sent. `BroadcastClient.request` accepts a `signal`. Calls without `timeoutMs` wait for readiness as before.
