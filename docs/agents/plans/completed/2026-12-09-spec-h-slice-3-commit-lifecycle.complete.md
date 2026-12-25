# Spec H slice 3 PR 1: commit lifecycle gaps (complete)

PR 1 of Spec H slice 3 closes the commit lifecycle gaps that the later peer integration PRs build on. The slice 3 design, its decisions and the remaining four PRs are in `docs/agents/plans/completed/2026-12-09-spec-h-slice-3-peer-integration.complete.md`.

## What was built

- `@kumiai/rpc`: required `PendingCommit.onDiscarded`, called once on every exit where the in-memory pending commit will never see `onAccepted`, including dispose. Required `PendingCommit.hubWitness`. `GroupMLS.hubController()` and an optional `CommitTransition` param on `processCommit`. `RecoveryRefusalReason` gains `'transition'`.
- `@kumiai/mls`: `readHubControllerHistory`. Member removal, lapse removal and proof revocation accept an optional `hubHandover`.
- `@kumiai/mls-rpc`: `hubController()` on both GroupMLS paths. `hubWitness` computed in `withRotationSigner` by DID set. `SignedRotation.handover` carries the appended handover statement. `verifyCommitTransition` runs inside the `applyCommit` persist wrapper.
- `@kumiai/rpc-conformance`: controller history, 64-handover refusal, recovery across a handover, and transition mismatch cases.

## Design decisions

- `onDiscarded` is not a hub refusal. A hub-accepted commit can still be discarded and later adopted through journal replay, so durable cleanup never hangs on it. A throwing host callback cannot interrupt peer teardown.
- `hubController()` returns `{ key, index, history }`, where `index` is the handover count and 0 means the initial controller. It is null only when the group has neither a controller anchor nor a controller extension. A controller extension without an anchor throws.
- Removals that carry a handover pass `requireAdmin: true` explicitly, because `commitWithEntries` relaxes the admin default when a handover is present.
- Lapse removal refuses with a retryable head mismatch if its two builds remove different sets.
- Transition verification checks the rotation signature (under the parent epoch key or a delegation verified under it), chain ID, parent node, epoch, child key and handover digest. It runs before the host persists, so a refusal reuses the full mls rollback. It reads only public parent material and never clones the parent handle.
- A member removed by the commit skips only the child key comparison, which it cannot compute. All other checks still apply to it.
- A supplied transition on a group without a hub anchor is refused. An absent transition keeps the earlier behaviour.
- `CommitTransition` stays optional until PR 5 makes it mandatory for anchored groups.

## Follow-on work

- PR 2 binds the rotation's committer to the MLS committer and the frame's sender, and checks `commitTopic` against the arrival topic. Both are recorded in the slice 3 design.
- No conformance case covers `hubWitness` returning false. The cases exist as mls-rpc implementation tests, because stricter doubles may always return true.

## Status

Complete. PRs 2 to 5 of slice 3 remain.
