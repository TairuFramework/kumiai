---
"@kumiai/broadcast": patch
"@kumiai/rpc": patch
---

A send that is refused or fails still rejects at once, but later events, requests, gathers and replies of the same protocol are sent again. Before, one refusal, for example during a background adoption check, blocked them until the group was rebuilt. A refused reply to a direct request is lost and that request times out, but later requests of the same direct client are answered.
