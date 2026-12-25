---
"@kumiai/rpc": patch
---

Stop waiting for a topic subscription that the hub never answers. A recovery, or any read of that topic, now waits at most `recovery.deadlineMs` (30 seconds by default) for the answer. After that a recovery that opened the subscription completes without it, and a read fails with a request timeout and is tried again.
