---
'@kumiai/device': minor
'@kumiai/device-conformance': minor
---

Let `group.setHub({ hub })` move an unanchored group with members from one hub to another. An admin commits a signed entry, and every member follows by itself.
A rejoin now takes the hub from the invite.
A device now closes its connection to a hub address when no group uses it any more.

Every member needs this release before the first move.

`setHub` rejects with `KM09 HUB_MOVE_PENDING` when a committed move is not finished, and with `KM08 HUB_MOVE_ACTIVE` when an earlier move is still under way. Both are a `HubMovePendingError`. A storage read that fails after the commit also gives `HUB_MOVE_PENDING`, never the category of the read. `hubChanged` fires once per completed switch, also when storage confirms it only later or when only `retryHubs()` starts the group again. A device that is not an admin gets `KM04 HUB_CHANGE_DENIED`. Other calls get `KM08 HUB_CHANGING` when they are refused during a move, and `KM09 HUB_CHANGE_INTERRUPTED` or `KM09 HUB_CALL_INTERRUPTED` when the move cuts them off.

Breaking for typed test doubles: `GroupHealth` has a new `move` field, and `HubChange` in the group record is now `{ hubURL, hubStoreID, serverDID, readOwed }`.
