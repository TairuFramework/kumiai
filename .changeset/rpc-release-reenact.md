---
'@kumiai/rpc': minor
---

Add `releaseReenact(tokens)` to `GroupPeer`. A host calls it once it has durably taken over entries from `reenact`. They are then not handed out again, also after a restart. Reads and writes of the stored intent now run one at a time.
