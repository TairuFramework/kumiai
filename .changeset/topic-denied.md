---
"@kumiai/hub-protocol": minor
"@kumiai/hub-server": minor
"@kumiai/hub-store": minor
"@kumiai/hub-conformance": minor
"@kumiai/hub-client": minor
"@kumiai/rpc": patch
"@kumiai/mls-hub": patch
---

Add `HUB_TOPIC_DENIED` and `TopicDeniedError`. A subscribe or topic fetch on an unbound topic refused by the `authorize` hook or the discovery rule now uses it, and so does the stores' discovery refusal in `subscribe`. Other refusals keep `HUB_AUTHORIZATION_DENIED`. hub-client drops only the refused topic, without retry, and no longer ends the adapter; rpc and mls-hub treat the code as a permanent refusal. `retryNow` now also drops a topic refused with `RetentionExceededError`, as open and automatic retry already did. Unsubscribing from a topic the hub never accepted no longer contacts the hub.
