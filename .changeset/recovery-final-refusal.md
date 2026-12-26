---
'@kumiai/hub-chain': minor
'@kumiai/rpc': minor
'@kumiai/rpc-conformance': minor
---

A host can refuse a recovery candidate for good. `PendingRecovery.onAccepted` rejects with the new reason `RECOVERY_CANDIDATE_REFUSED` from `HubChainErrors`, and `isRecoveryCandidateRefused` in `@kumiai/rpc` recognises it. The error is local and is never sent.

After a final refusal the peer never calls `onAccepted` of that candidate again. It keeps all entries and earlier recovery needs, abandons the publication and starts a new attempt after the normal retry delay. The cleanup continues after a failed write and after a restart. An anchor recovery that was needed before the attempt now stays needed after a restart.

The `GroupMLS` suite has a new optional harness member, `createRefusedRecovery()`, for implementations that can refuse a candidate.
