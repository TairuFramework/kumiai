---
"@kumiai/hub-client": minor
"@kumiai/device": patch
---

Add authenticated address candidates and coalesced connection replacement while preserving subscriptions, receive iterators and pending acknowledgements.
Forward reconnect through shared device hub leases.
Bound discovery and host-triggered openings, cancel superseded dials, and close replaced clients without blocking recovery.
Preserve authenticated store and access failures across candidate rounds, report mixed identity failures accurately, and adapt candidate timeouts.
