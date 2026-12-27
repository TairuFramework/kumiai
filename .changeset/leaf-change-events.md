---
'@kumiai/mls-rpc': minor
---

`GroupHandleRegistry.onEpochChanged` listeners receive a fourth argument with the leaf changes of the commit, or `null` when the step is not exactly one known commit. `onHandleDisplaced` also reports a state of another branch in the same epoch.

Exporter labels that start with `kumiai/tunnel/` are now reserved: `exportSecret` refuses them, and they cannot be used as `entryLabel`.
