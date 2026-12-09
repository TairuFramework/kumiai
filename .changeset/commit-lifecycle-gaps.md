---
'@kumiai/mls': minor
'@kumiai/mls-rpc': minor
'@kumiai/rpc': minor
'@kumiai/rpc-conformance': minor
---

Close commit lifecycle gaps for hub chain peers.

Add required `PendingCommit.onDiscarded`, called by the peer on every non-accepted exit.
Add required `PendingCommit.hubWitness`, which says whether the commit needs a controller adoption.
Add `GroupMLS.hubController()`, returning the verified controller key, index and history.
Export `readHubControllerHistory` from `@kumiai/mls`.

Member removal, lapse removal and proof revocation accept an optional `hubHandover`.
A removal that carries a handover still requires an admin committer.
`SignedRotation.handover` carries the handover statement.

`processCommit` accepts an optional `CommitTransition` with rotation, handover and delegation.
It verifies the transition before persisting the commit and refuses a mismatch with `refusal: 'transition'`.
