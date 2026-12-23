---
'@kumiai/rpc': patch
---

Deliver logged events that another member sends right after a commit, before the peer that made or replayed the commit has subscribed to the new topics. The peer reads each new topic once in the background after its subscription is in place, and retries a failed read with backoff. `commit()` does not wait for this read and does not fail because of it. A read that is waiting for its subscription no longer reaches the hub after the log closes or the peer is disposed.
