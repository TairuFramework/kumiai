---
"@kumiai/hub-http": patch
---

Add `composeHubServer`, which returns `{ server, hub }` without modifying the HTTP server. Use `server` for listening, requests and disposal, and `hub` for registry and access handles. `createHubServer` keeps its signature and return type and is deprecated in favour of `composeHubServer`. Both accept explicit server and hub factories for composition.
