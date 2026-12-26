---
'@kumiai/rpc': patch
'@kumiai/rpc-conformance': minor
---

An anchored peer that has published a recovery commit without installing it reads on past that commit while the group has not adopted it, so it can still install another member's commit of the same epoch. It starts another recovery once the group has adopted the commit.

The `GroupMLS` conformance suite checks that a member refuses its own external commit as `invalid`.
