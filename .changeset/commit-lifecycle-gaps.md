---
'@kumiai/mls': minor
'@kumiai/mls-rpc': minor
'@kumiai/rpc': minor
'@kumiai/rpc-conformance': minor
---

Close commit lifecycle gaps for hub chain peers.

Add required `PendingCommit.onDiscarded`, called when this in-memory pending commit will never see `onAccepted`.
This is not a hub refusal: a hub-accepted commit may still be discarded and later adopted via journal replay.
Never attach durable cleanup to `onDiscarded`.
Add required `PendingCommit.hubWitness`, which says whether the commit needs a controller adoption.
Add `GroupMLS.hubController()`, returning the verified controller key, index and history.
Export `readHubControllerHistory` from `@kumiai/mls`.

Member removal, lapse removal and proof revocation accept an optional `hubHandover`.
A removal that carries a handover still requires an admin committer.
`SignedRotation.handover` carries the handover statement.

`processCommit` accepts an optional `CommitTransition` with rotation, handover and delegation.
It verifies the transition before persisting the commit and refuses a mismatch with `refusal: 'transition'`.
