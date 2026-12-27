---
"@kumiai/device": minor
"@kumiai/device-conformance": patch
"@kumiai/hub-client": patch
---

The hub registry accepts `authenticatedHub`, which anchored groups need. Leases on one hub must use the same form. A connection that does not close holds up the next one for at most five seconds. `fetchHubInfo` refuses an HTTPS lookup that ends on another scheme.
