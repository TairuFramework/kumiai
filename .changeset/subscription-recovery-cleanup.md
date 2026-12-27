---
'@kumiai/device': patch
'@kumiai/rpc': patch
---

Retry temporary device subscriptions with capped, jittered pauses and report repeated failures as a `hub` block in `health()`. Hub retries, network changes and new connections reset the pauses. Refuse invites of listed members with `MEMBER_ALREADY_PRESENT`.

Bound RPC subscription waits and prevent a released proof upgrade from replacing a reopened topic. Releasing a topic cancels its pending subscription, so a hub client no longer repairs failed peer subscriptions on its own: the peer retries, reports the failure and asks again when rearmed.
