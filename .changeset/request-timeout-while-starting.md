---
'@kumiai/rpc': patch
---

`timeoutMs` on a protocol's `gather` and `request` now counts from the call. Before, the call first waited for the peer to be ready without a limit, so it stayed pending while the hub was unreachable. A `gather` that runs out of time then resolves with `[]`, a `request` rejects with its usual timeout error, and neither sends anything later. Calls without `timeoutMs` wait for readiness as before.
