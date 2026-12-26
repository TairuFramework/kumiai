---
'@kumiai/hub-chain': minor
'@kumiai/rpc': minor
'@kumiai/rpc-conformance': minor
---

A host can refuse a recovery candidate for good. `PendingRecovery.onAccepted` rejects with the new reason `RECOVERY_CANDIDATE_REFUSED` from `HubChainErrors`, and `isRecoveryCandidateRefused` in `@kumiai/rpc` recognises it. The error is local and is never sent.

After a final refusal the peer never calls `onAccepted` of that candidate again. It keeps all entries and earlier recovery needs, abandons the publication and starts a new attempt after the normal retry delay. The cleanup continues after a failed write and after a restart. Once the publication is marked as abandoned, a restarted peer starts a new attempt only when the group needs one. A peer with a hub anchor that finds an unfinished cleanup at its start marks the publication and starts a new attempt.

Two changes also apply to hosts that never refuse for good. After a restart, the pending anchor of a recovery that was not installed is released when the group is still at the same epoch. Before, the peer asked for an anchor recovery. An anchor recovery that was needed before an attempt is no longer overwritten by that attempt, so it stays needed after a restart.

The `GroupMLS` suite has a new optional harness member, `createRefusedRecovery()`, for implementations that can refuse a candidate.
