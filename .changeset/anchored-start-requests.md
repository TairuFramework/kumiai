---
"@kumiai/rpc": patch
---

Send fewer hub requests when an anchored group starts, and none for the topic binding when sending on a topic that is already confirmed. A binding the hub loses while connected is now noticed at the next refused read or send, or at the next reconnect, and still before every saved message is delivered or completed. A send that meets a background adoption check waits for it, and a commit no longer rebuilds the peer a second time, which could end a request early.
