---
"@kumiai/hub-protocol": minor
"@kumiai/hub-server": minor
"@kumiai/hub-store": minor
"@kumiai/hub-conformance": minor
"@kumiai/hub-client": minor
"@kumiai/rpc": patch
"@kumiai/mls-hub": patch
---

Add `KM04 TOPIC_DENIED` and `TopicDeniedError`. A subscribe or topic fetch on an unbound topic refused by the `authorize` hook or the discovery rule now uses it, and so does the stores' discovery refusal in `subscribe`. Other refusals keep `KM04 AUTHORIZATION_DENIED`. hub-client drops only the refused topic, without retry, and no longer ends the adapter. rpc and mls-hub treat the reason as a permanent refusal. `retryNow` now also drops a topic refused with `KM02 RETENTION_EXCEEDED`, as open and automatic retry already did. Unsubscribing from a topic the hub never accepted no longer contacts the hub.
