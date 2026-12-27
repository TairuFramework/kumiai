---
'@kumiai/mls': minor
'@kumiai/device': minor
---

Allow currently recorded management devices to move unanchored controller groups between hubs. Refuse moves that remove their signer in the same commit, and retain later removal history. A lost move is never sent again on the new hub. Switching a controller group from the local log to a hub now requires a management device. A lone device without management rights could previously make this move; it now gets `HUB_CHANGE_DENIED`.

Add immutable, member-visible creation JSON through `anchorApp` and synchronous per-group protocol, tunnel and presence selection through `servicesFor`.

All members of a controller group must upgrade together before a hub entry is used.
