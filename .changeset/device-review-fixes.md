---
"@kumiai/device": patch
"@kumiai/device-conformance": patch
---

The hub registry replaces a connection that ended for good, and waits for an old connection to close before opening a new one. A hub's relay must be on its own origin. The local log's `receive` honours `topicID`. The conformance suite covers hub DID rotation, group listing, separate local logs, and expiry of used joins.
