---
"@kumiai/hub-client": patch
"@kumiai/hub-tunnel": patch
"@kumiai/rpc": patch
---

Report failures that were silent before, and release what they leave behind.

A hub tunnel now fails with the hub's error when the hub permanently refuses its receive topic, on the first subscription, or after a reconnect when `reconnectTimeoutMs` is set. Before, reads kept waiting. Writes fail too once the topic is refused. The other side of the tunnel sees the session end, as it does when a tunnel closes for any other reason. Failures that the hub client retries do not end the tunnel.

Disposing a refused tunnel ends its wait for another attempt to send the session end.

A peer-scoped hub view subscribes again after the hub has given a topic up, so a new tunnel can receive on it. Views and tunnels close a hub subscription once, with the subscription's own `return()` when it has one, and handle a close that fails.

An `onEvent` or `onSessionEnd` callback that throws no longer stops a hub tunnel. The error goes to the logger, or to the console if logging is not set up.

When the group lane rejects or throws before an adoption notice is delivered, the peer now passes that error to `onError`, and the original error is kept.
