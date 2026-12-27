---
"@kumiai/hub-client": minor
"@kumiai/device": patch
---

`authenticatedHub` accepts `resolveHubDID(signal)`, called before each connection, for a hub whose DID is not known yet, and `crypto` for the client it builds. `getHubDID` may return `undefined`. The hub registry passes the lookup through the newest live lease.
