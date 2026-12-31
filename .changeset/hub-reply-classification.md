---
'@kumiai/hub-client': patch
'@kumiai/rpc': patch
---

Do not treat a response that is unreadable or too large as an answer of the hub. Treat an invalid server ID as a reply that cannot be verified.
