---
'@kumiai/rpc': patch
---

Retry ahead-of-epoch inbox and ephemeral broadcast frames when the peer applies a commit.
On unchanged topics, successful retries free receive credit without a reconnect.
Frames still ahead no longer delay current traffic, and the retry limits apply only to unopened frames.
