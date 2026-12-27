---
'@kumiai/mls': minor
'@kumiai/device': minor
---

Allow currently recorded management devices to move unanchored controller groups between hubs. Refuse moves that remove their signer in the same commit, and retain later removal history. A lost move is never sent again on the new hub.

Add immutable, member-visible creation JSON through `anchorApp` and synchronous per-group protocol, tunnel and presence selection through `servicesFor`.

All members of a controller group must upgrade together before a hub entry is used.
