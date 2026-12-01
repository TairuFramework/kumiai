---
'@kumiai/mls': patch
---

Add the persisted group-state codec, ported from Kubun: `serializeGroupState`, `deserializeGroupState`, `mergeReceiveState` and `restoreGroupState`, with the `SerializedGroupState`, `DeserializedGroupState`, `RestoreGroupStateParams`, `LedgerEntryResolver` and `LedgerEntrySink` types. All additions; existing exports are unchanged.
