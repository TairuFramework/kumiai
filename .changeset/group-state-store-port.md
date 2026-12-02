---
'@kumiai/mls-rpc': patch
'@kumiai/rpc-conformance': patch
---

Add the `GroupStateStore` port to `@kumiai/mls-rpc`: one device's persisted MLS group state, with compare-and-swap saves, tombstone deletes and sender-generation reservations, ported from Kubun's store. `@kumiai/rpc-conformance` adds `testGroupStateStoreConformance` and the `createMemoryGroupStateStore` double. All additions; existing exports are unchanged.
