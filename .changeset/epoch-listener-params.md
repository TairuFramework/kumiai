---
'@kumiai/mls-rpc': patch
---

`GroupHandleRegistry.onEpochChanged` and `MLSEncryptorRegistry.onEpochChanged` call the listener with one object. The new `EpochChangeListenerParams` type names its fields.

- Before: `registry.onEpochChanged((groupID, epoch, members, changes) => {})`
- After: `registry.onEpochChanged(({ groupID, epoch, members, changes }) => {})`
