---
"@kumiai/hub-client": patch
"@kumiai/hub-server": patch
---

The device hub of `createHubLike` and its topic subscriptions check results and received messages against `hubProtocol`, and reject with `HubProtocolError` like `HubClient`. `checkHubCall` and `checkHubReceive` are exported for code that calls a hub through a plain Enkaku client.

The hub ends a `hub/v1/receive` channel with the empty object that `hubProtocol` declares.

`HubProtocolError` has the reason `HUB_REPLY_INVALID` with category `outcomeUnknown`: the hub may have carried out the call. A `subscribe` whose reply is wrong is tried again with backoff on the open connection, like one that timed out.
