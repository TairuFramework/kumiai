---
'@kumiai/device': minor
'@kumiai/device-conformance': minor
---

Let `group.setHub({ hub })` move an unanchored group with members from one hub to another. An admin commits a signed entry, and every member follows by itself.
A rejoin now takes the hub from the invite.
A device now closes its connection to a hub address when no group uses it any more.

Every member needs this release before the first move.

Breaking for typed test doubles: `GroupHealth` has a new `move` field, and `HubChange` in the group record is now `{ hubURL, hubStoreID, serverDID, readOwed }`.
