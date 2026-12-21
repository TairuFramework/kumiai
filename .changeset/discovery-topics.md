---
"@kumiai/hub-protocol": minor
"@kumiai/hub-store": minor
"@kumiai/hub-server": minor
"@kumiai/hub-conformance": minor
"@kumiai/rpc": minor
---

Add the `discovery` option to `createHub` and `createHandlers`. When it is set, only a DID may read its own discovery topic, and others may publish to it only while it is subscribed, within quotas and an optional `allowSender` hook. `HubStore.getDiscoveryOwner` is required and `subscribe` accepts `discovery`: custom stores, and wrappers that list store methods, must add both. `discoveryTopic` moves from `@kumiai/rpc` to `@kumiai/hub-protocol`: import it from there.
