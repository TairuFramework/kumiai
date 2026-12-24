---
"@kumiai/rpc": patch
---

Send fewer hub requests when an anchored group starts and when it sends on a confirmed topic; a binding the hub loses while connected is now noticed at the next refused read or send, or at the next reconnect. A send waits for a background adoption check instead of failing, and a commit no longer rebuilds the peer twice, which could end a request early.
