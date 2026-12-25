---
"@kumiai/device": patch
---

Send an owed presence announcement after a short gap in the group's activation, instead of waiting for the next reconnect or membership change. A presence query that meets such a gap waits up to one second for it to end.
