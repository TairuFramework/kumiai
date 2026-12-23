---
"@kumiai/hub-client": minor
"@kumiai/device": patch
---

Add authenticated address candidates and coalesced connection replacement while preserving subscriptions, receive iterators and pending acknowledgements.
Forward reconnect through shared device hub leases.
For every adapter, a hanging close no longer blocks a new connection, `dispose()` waits for it at most five seconds, and `retryNow()` during the first opening keeps a connection that succeeds and skips the backoff after one that fails.
Bound discovery and host-triggered openings, cancel superseded dials, and close replaced clients without blocking recovery.
Preserve authenticated store and access failures across candidate rounds, report mixed identity failures accurately, and adapt candidate timeouts.
