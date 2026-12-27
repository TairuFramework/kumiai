---
'@kumiai/mls': minor
---

Add GroupHandle state accessors and readGroupStateSummary for inspecting persisted group identity, epoch and tree hash.
mergeReceiveState now refuses states of another member, group, epoch or fork with GroupStateMismatchError.
It never un-consumes a handshake reservation.
