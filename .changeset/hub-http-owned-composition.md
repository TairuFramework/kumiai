---
"@kumiai/hub-http": patch
---

Return `{ server, hub }` from `createHubServer` without modifying the HTTP server. Use `server` for listening, requests and disposal, and `hub` for registry and access handles. Accept explicit server and hub factories for composition.
