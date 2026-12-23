---
'@kumiai/mls': minor
'@kumiai/mls-rpc': minor
'@kumiai/device': minor
---

Add a random `salt` to the genesis anchor of groups created without hub keys, so that the group ID and creator are no longer enough to compute the recovery secret and the commit and rendezvous topics.
New groups derive different topics than a group with the same ID and creator would have before. Existing groups keep theirs.
Every member of a new group needs a release that preserves the salt when decoding the anchor.

A caller that supplies its own anchor extension without hub keys must put unpredictable bytes in it. `createGroup` does not add a salt to a supplied anchor.
