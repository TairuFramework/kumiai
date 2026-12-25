---
"@kumiai/hub-client": patch
"@kumiai/hub-tunnel": patch
"@kumiai/rpc": patch
---

Report failures that were silent before, and close hub subscriptions once.

A hub tunnel with `reconnectTimeoutMs` now fails with the hub's error when the hub permanently refuses its receive topic after a reconnect. Before, reads kept waiting. Writes fail too from then on. The other side of the tunnel sees the session end, as it does when a tunnel closes for any other reason. The refused tunnel does not unsubscribe, because the hub client has already dropped the topic. Failures that the hub client retries do not end the tunnel. Disposing a refused tunnel ends its wait for another attempt to send the session end.

Hub tunnels and peer-scoped hub views close a hub subscription once, with the subscription's own `return()` when it has one, and handle a close that fails.

An `onEvent` or `onSessionEnd` callback that throws or rejects no longer stops a hub tunnel. The error goes to the logger, or to the console if logging is not set up.

When the group lane rejects or throws before an adoption notice is delivered, the peer now passes that error to `onError`, and the original error is kept.
