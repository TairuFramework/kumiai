---
'@kumiai/hub-chain': patch
'@kumiai/rpc': patch
'@kumiai/rpc-conformance': patch
---

A host can refuse a recovery candidate for good. `PendingRecovery.onAccepted` rejects with the new reason `RECOVERY_CANDIDATE_REFUSED` from `HubChainErrors`, and `isRecoveryCandidateRefused` in `@kumiai/rpc` recognises it. The error is local and is never sent.

The `GroupMLS` suite has a new optional harness member, `createRefusedRecovery()`, for implementations that can refuse a candidate.
