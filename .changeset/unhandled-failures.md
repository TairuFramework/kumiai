---
"@kumiai/hub-tunnel": patch
"@kumiai/rpc": patch
---

Report two failures that were silent before.

A hub tunnel with `reconnectTimeoutMs` now fails with the hub's error when the hub permanently refuses its receive topic after a reconnect. Before, reads kept waiting. Failures that the hub client retries do not end the tunnel.

When the group lane fails before an adoption notice is delivered, the peer now passes that error to `onError`.
