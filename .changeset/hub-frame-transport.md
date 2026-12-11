---
"@kumiai/hub-protocol": patch
"@kumiai/hub-http": patch
"@kumiai/hub-client": patch
"@kumiai/hub-server": patch
"@kumiai/rpc": patch
"@kumiai/hub-conformance": patch
---

Export shared payload and KeyPackage upload caps. Derive HTTP request and session defaults from those caps, signed token expansion and a five-frame burst allowance. Bound topic-fetch responses with batched store reads and preserve authorisation across changing views. Continue RPC commit and app catch-up through byte-shortened pages without certifying coverage early. Extend store and log-hub paging conformance and signed HTTP boundary regressions. Require @sozai/codec 0.5.1, which decodes long base64 input without exhausting the stack.
