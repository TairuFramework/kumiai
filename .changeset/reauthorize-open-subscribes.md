---
'@kumiai/rpc': patch
---

`peer.reauthorize()` also covers topics whose subscribe request is still open. If the hub refuses that older request afterwards, the peer asks once more. Before, such a topic stayed refused until the next reconnect or `reauthorize()`.
