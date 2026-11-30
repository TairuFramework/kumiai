---
'@kumiai/hub-client': patch
---

Add bounded HTTP response decoding that rejects excessive bytes, collections and nesting before JSON parsing. Provide an HTTP construction option and a fetch adapter for custom clients, and reject topic pages exceeding 500 messages.
