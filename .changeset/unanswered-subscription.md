---
"@kumiai/rpc": patch
---

Limit the wait for a topic subscription that the hub never answers. A recovery that opened the subscription completes without the answer after `recovery.deadlineMs` (30 seconds by default). A read of such a topic fails with a request timeout after the same time. The one exception is the commit log check before queued app messages are sent: it has no limit and still waits for the answer.

A read that waits for a subscription now continues when that subscription is closed, or waits for the one that replaces it.
