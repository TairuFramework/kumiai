---
"@kumiai/broadcast": patch
"@kumiai/rpc": patch
---

A send that is refused or fails still rejects at once, but later events, requests, gathers and replies of the same protocol are sent again. Before, one refusal, for example during a background adoption check, blocked them until the group was rebuilt.

A final reply to a direct request that is refused while it is prepared is lost and that request times out, but the session stays open and later requests of the same client are answered. A reply that the hub refuses still ends the session: its open requests fail with `CONNECTION_LOST` and the next `to()` returns a new client.
