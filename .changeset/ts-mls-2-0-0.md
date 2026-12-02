---
'@kumiai/broadcast': minor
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
'@kumiai/rpc': minor
'@kumiai/rpc-conformance': minor
---

Adopt ts-mls 2.0.0 and move the shared package band from 0.13 to 0.14.

Persisted state uses codec v3. A v2 row is refused. Drop affected groups and recover or rejoin them.

Standalone Add and Update proposals raise `StandaloneProposalRefusedError` with code
`STANDALONE_PROPOSAL_REFUSED` at receipt, handle construction/restore, commit creation and commit processing.
`decodeClientState` returns `undefined` for pending Add/Update proposals, treating the saved row as malformed. Drop that row.

New `DecryptSenderMismatchError` reports disagreement between the authenticated sender leaf and the decrypted message sender.
`readCommitHeader` accepts yield options.

External recovery commits rejected by full-tree header validation now fail closed without a responder verdict, ending as `unconfirmed` rather than `refused/invalid`.

`LeafBindingError` now surfaces raw where rc.13 wrapped it in a ts-mls `ValidationError`.
Key package lifetime is clamped at the Unix epoch for early clocks.
