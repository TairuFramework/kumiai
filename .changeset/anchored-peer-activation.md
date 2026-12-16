---
'@kumiai/hub-client': minor
'@kumiai/hub-conformance': minor
'@kumiai/hub-protocol': minor
'@kumiai/hub-server': minor
'@kumiai/hub-store': minor
'@kumiai/hub-tunnel': minor
'@kumiai/mls': minor
'@kumiai/mls-rpc': minor
'@kumiai/rpc': minor
'@kumiai/rpc-conformance': minor
---

Activate hub-anchored groups through ordinary `createGroupPeer`. `createHubAnchoredGroup` (mls-rpc) creates and durably registers a controlled hub chain through a host `RegistrationStore`. Anchored peers seal with bound node identity, read only proved epochs, retain controller adoption duties across crashes and recover through delegated commits. `GroupPeer` gains `reconcileAdoptions()`. Groups without a hub anchor keep their behaviour, apart from source-qualified cursors.

This change joins the coordinated 0.14 release and breaks hosts. Every peer requires a `logSource`: a stable, host-owned log identity of at most 128 printable ASCII characters. Use `hub:<storeID>` for a hub log and `loopback:<id>` for a loopback log. App and commit cursors are keyed by source, and anchored cursors also carry node authority. A cursor from another source or authority is never reused. Every newly saved `AnchorSlot` records its proved position.

Hub stores must implement `storeID()`, and an authenticated `hub/v1/info` returns it. Restart the hub when its backing database is replaced. Hub-client gains `info()` and gates connections on the expected store identity. Subscriptions accept an optional `ownerSignal`, which scopes a retain to its owner and releases it on abort without a wire unsubscribe. Update custom stores, hubs and doubles against the revised hub and RPC conformance suites.
