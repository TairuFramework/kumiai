---
'@kumiai/hub-client': patch
---

Bound HTTP response bytes, collections and nesting before JSON parsing, and reject topic pages exceeding 500 messages.
Return a new Response with a bounded, fatal UTF-8 validated body so native JSON and text readers enforce the limits.
Provide an HTTP construction option and a fetch adapter for custom clients.
Reject malformed UTF-8 in SSE responses before forwarding data to Enkaku, preserving event limits across chunk boundaries.
Clarify that callers injecting clients must bound encoded responses before decoding.
Default hub HTTP requests to redirect refusal, preserving explicit caller redirect policies.
Reject opaque, error-type and status-zero responses with HubResponseError before wrapping the body, while preserving readable response status and headers.
