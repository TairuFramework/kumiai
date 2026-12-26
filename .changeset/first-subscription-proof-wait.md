---
'@kumiai/rpc': patch
---

A peer with a hub anchor becomes active again when its hub connection drops right after activation. Before, a topic subscribed for the first time during the interruption held up the check that activates the peer. The subscription then failed for good after about 12 seconds.
