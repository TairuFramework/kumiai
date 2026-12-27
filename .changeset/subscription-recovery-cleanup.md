---
'@kumiai/device': patch
'@kumiai/rpc': patch
---

Retry temporary device subscriptions with capped, jittered pauses and let manual hub retries reset them. Refuse invites of listed members with `MEMBER_ALREADY_PRESENT` and reserve presence clocks when the saved announcement is missing or differs.

Bound RPC subscription waits and prevent a released proof upgrade from replacing a reopened topic.
