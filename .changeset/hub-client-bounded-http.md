---
'@kumiai/hub-client': patch
---

Bound HTTP response bytes, collections and nesting before JSON parsing, and reject topic pages exceeding 500 messages.
Return a new Response with a bounded, fatal UTF-8 validated body so native JSON and text readers enforce the limits.
Provide an HTTP construction option and a fetch adapter for custom clients.
Reject malformed UTF-8 in SSE responses before forwarding data to Enkaku, preserving event limits across chunk boundaries.
Clarify that callers injecting clients must bound encoded responses before decoding.
