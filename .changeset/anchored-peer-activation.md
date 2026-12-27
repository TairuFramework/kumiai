---
'@kumiai/hub-chain': minor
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

Activate hub-anchored groups through ordinary `createGroupPeer`. `createHubAnchoredGroup` (mls-rpc) creates and registers a controlled hub chain through a host `RegistrationStore`. Anchored peers seal with bound node identity, read only proved epochs, keep controller adoption duties across crashes and recover through delegated commits. `GroupPeer` gains `reconcileAdoptions()`. Unanchored groups keep their behaviour apart from source-qualified cursors.

Breaking (0.14 band):

- Every peer requires `logSource`, a stable host-owned log identity of at most 128 printable ASCII characters (`hub:<storeID>` or `loopback:<id>`). App and commit cursors are keyed by source, anchored cursors also by node authority, and a cursor from another source or authority is never reused.
- Every saved `AnchorSlot` records its proved position.
- Hub stores must implement `storeID()`, returned by authenticated `hub/v1/info`. Restart the hub when its database is replaced.
- Hub-client gains `info()` and gates connections on the expected store identity. Subscriptions accept an optional `ownerSignal` that releases a local retain on abort without a wire unsubscribe.
- Update custom stores, hubs and doubles against the revised hub and RPC conformance suites.
