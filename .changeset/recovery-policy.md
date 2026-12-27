---
'@kumiai/mls': minor
'@kumiai/mls-rpc': minor
'@kumiai/rpc': minor
'@kumiai/rpc-conformance': minor
'@kumiai/device': minor
---

Add recovery requester and candidate policies, transactional signer checks and committed install outcome resolution. Device access settles its adoption transaction before resolving.

Keep the newest 16 recovery install receipts with client state. Add the required `GroupMLS.recoveryInstallState` method, including the app secret captured with a current judgement. Hosts with their own MLS port must implement it, and anchor stores must preserve `pending.recovery`.

After an unusable reply, signed `asksEveryone` requests let every helper answer. Accesses state their committed replacement floor when they refuse lower epochs; simple access retains lower-epoch recovery. Extend conformance with confirmed policy acceptance.
