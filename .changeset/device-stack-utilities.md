---
"@kumiai/device": patch
"@kumiai/mls-rpc": patch
"@kumiai/rpc": patch
"@kumiai/rpc-conformance": patch
---

Use `@sozai/*` packages for timeouts, queues, retry delays, address parsing and byte comparison. The controller signer suite now refuses a key that is only the start of the expected one.
