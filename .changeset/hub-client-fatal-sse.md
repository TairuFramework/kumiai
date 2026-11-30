---
'@kumiai/hub-client': patch
---

Reject malformed UTF-8 in SSE responses before forwarding data to Enkaku, preserving event byte and collection limits across chunk boundaries. Clarify that callers injecting clients must bound encoded responses before decoding.
