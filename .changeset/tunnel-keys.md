---
'@kumiai/mls': minor
---

Add keys for private connections between two members of a group. `openTunnel`, `readTunnelOpen` and `readTunnelEpoch` run a signed handshake with a one-time X-Wing key and give both members a session that seals and opens numbered frames. `checkTunnelPeer` tells whether the peer is still a current member. Sending the messages, timers and limits are left to the caller.

Add `GroupHandle.lastTransition`: the leaves that the last commit removed, added, let rejoin or gave a new signature key.
