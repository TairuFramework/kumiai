---
'@kumiai/rpc': patch
---

Keep frames that land while the epoch runtime rebuilds on an unchanged topic.
The inbound paths are reused across the rebuild, and frames opened during it are held and delivered to the rebuilt listeners.
Before this, such a frame was acked and dropped, so a broadcast event sent right after a commit could be lost.
