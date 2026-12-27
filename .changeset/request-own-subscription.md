---
'@kumiai/broadcast': patch
'@kumiai/rpc': patch
---

Send a group `request` or `gather` only after the hub acknowledges the caller's own subscription, so replies are no longer dropped right after an epoch change. The wait counts towards the call's timeout, and a call that ends while waiting is never sent. `BroadcastClient` accepts an optional `waitForReplies` hook for this.
