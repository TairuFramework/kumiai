---
"@kumiai/broadcast": patch
"@kumiai/rpc": patch
---

A `request` or `gather` that ends by abort, timeout or dispose before its message is encrypted is no longer sent. The same holds for a direct request, stream or channel opened through `to()`.

A request may take the ID of an earlier request that has ended. An app that chooses its own IDs must not use one for two open calls, or again directly after it aborted a stream or channel: their messages carry only the ID and cannot be told apart.
