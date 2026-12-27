---
'@kumiai/broadcast': minor
'@kumiai/device': minor
'@kumiai/device-conformance': minor
'@kumiai/hub-chain': minor
'@kumiai/hub-client': minor
'@kumiai/hub-conformance': minor
'@kumiai/hub-http': minor
'@kumiai/hub-protocol': minor
'@kumiai/hub-server': minor
'@kumiai/hub-store': minor
'@kumiai/hub-tunnel': minor
'@kumiai/hub-wake': minor
'@kumiai/mls': minor
'@kumiai/mls-hub': minor
'@kumiai/mls-rpc': minor
'@kumiai/mls-rpc-testing': minor
'@kumiai/rpc': minor
'@kumiai/rpc-conformance': minor
---

Controller groups retain recorded management removals until a distinct effective, untombstoned membership add is recorded. Apply the rule to every credential form, cascade, restoration and recovery boundary. Controller grants and resets do not override it; all controller-group members must upgrade together. Controllerless groups retain their existing behaviour.

Export `isRemovedManager` and historical `managerEntries`, and filter lapse removal by optional DIDs while keeping the caller. Coordinate the shared minor version band across the published packages.

A stored group that still holds the leaf of a removed management device cannot be opened by this version.

Route newly seen removals through `revokeWithProof`, including unseen adds, already denied managers and intermediate settlements. Unnamed proof effects are supported; device revocation requires consent for every effect, with or without a leaf. Previously accepted effect-bearing `log` entries are dropped on ledger replay. Already recorded removals permit later logs. Retained `removalEvidence` proves removals omitted by settlement; seeds still learn no removal from settlement tombstones alone.
