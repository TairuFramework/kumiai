---
"@kumiai/hub-client": minor
"@kumiai/device": patch
---

`onAccessDenied` receives `{ refusedDID }`, the hub DID the refused connection was made with, when the adapter uses `authenticatedHub`. The hub registry passes it on, so a lease can handle a denial of a connection that another lease opened.
