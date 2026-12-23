---
'@kumiai/mls': minor
'@kumiai/mls-rpc': minor
'@kumiai/device': patch
---

Groups without a controller can record which hub they use in a `kumiai.hub` ledger entry, signed by an admin. `GroupHandle.hub` returns the last valid one. New exports: `HUB_ENTRY_TYPE`, `HubValue`, `isHubValue` and `FoldControlResult`.

Members on a release without this type refuse a commit that contains it, so update every member of a group before recording its hub.

`foldEnvelope` now requires `baseHub` and returns `hub`, and `foldControl` returns `hub` next to the roster and registry. `ControlSnapshot` in `@kumiai/mls-rpc`, and `GroupSnapshot` in `@kumiai/device` with it, gain `hub`: code that builds one must supply it, `null` when there is none.
