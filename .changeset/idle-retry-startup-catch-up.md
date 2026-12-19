---
'@kumiai/rpc': patch
---

Retry a commit that failed to apply in a group without a hub anchor and without `GroupCrypto.pending`. Before, nothing retried until the next commit or host call. An anchored peer without `GroupCrypto.pending` now also reads retained app events at startup and after a recovery rebuilds its runtime, so it receives events published while it was closed. A host without an `appCursorStore` reads the whole retained window on each start, as it already did for groups without an anchor.
