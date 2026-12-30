---
'@kumiai/rpc': patch
---

End a subscription that waits for a proof when its peer closes. Before, the closing peer could cause an unhandled promise rejection.
