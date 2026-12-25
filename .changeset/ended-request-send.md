---
"@kumiai/broadcast": patch
"@kumiai/rpc": patch
---

A `request` or `gather` that ends by abort, timeout or dispose before its message is encrypted is no longer sent, also when a new request takes the same ID. The same holds for a direct request, stream or channel opened through `to()`.
