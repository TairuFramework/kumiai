---
"@kumiai/device": minor
---

End a hub request that gets no answer after `requestTimeoutMs`, 120 seconds by default, so that a silent hub cannot block the commits of a group for ever. The option exists on `createDevice` and `createHubRegistry`. The channel that receives messages is not affected.
