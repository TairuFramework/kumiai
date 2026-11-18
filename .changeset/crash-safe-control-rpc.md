---
'@kumiai/rpc': minor
---

Replace the single commit slot with durable FIFO operations, outcomes, Welcome obligations, commit rows, external responses and cursor. Persist rejoin records and explicit recovery keys, replay accepted work, retain fork evidence and reset old-branch control atomically on Welcome re-admission while keeping outcomes and obligations.

Recovery resumes a durable rejoin record containing the exact payload, candidate and request key.
Confirmed adoption co-commits the required `AdoptionWrite` with MLS state. Binding, lapse and floor
refusals retry renewal within the same recovery attempt and original deadline; only unavailable
usable bindings end as `renewal-required`.

Recovery failures now distinguish `invalidated` source re-checks from `unconfirmed` attempts.
Invalidations include `blockingPosition` and `anchorRecovery` so hosts can identify anchor-gated
livelock. Retry behaviour is unchanged. Document authenticated Welcome re-admission as manual repair.

A failed startup control reconcile (for example a hub 429) no longer leaves the peer permanently
unready while reporting `running`; startup arms a pull instead. `retryAppDelivery()` now fetches
control and the app topics immediately, cancelling an armed control-fetch backoff timer; a refused
fetch re-arms the doubled backoff.

Unexpected recovery responder failures are reported once per error kind.

`GroupPeer.mailbox` lets directed tunnels share the peer's receive lane.

Verify returned commit positions against the retained payload before adoption. Search absence requires
coverage through the reported head. Concurrent replay preserves adopted rejoins through durable
reenact settlement. Refresh re-emits durable outcomes once per peer instance, including after anchor
repair failures. Committed intents remain scheduled when their post-write refresh fails.

Breaking changes from 0.10:

- Replace `commit(build, {holdLogSends})` with `commit(OperationRequest)`, returning `{position}`.
  Submit durable intents with `enqueue`, read `outcomes`, and acknowledge with `ack`.
  `replay()` returns only optional `reenact`; `LaneResult` and its `lost` collection are removed.
  A non-landed outcome now rejects the commit wait with `OperationOutcomeError` carrying the
  durable outcome; restart drops the wait while preserving the operation.
- Remove `CommitJournal`, `CommitKind`, `JournalEntry`, `JournalEpochError`, `LostCommit` and
  `PendingCommit` exports. Replace peer params `journal` and `adoptJournalled` with `control`,
  `build(op)`, `adopt(journal, expected, write)` and `deliverWelcome`. Hosts must co-commit the
  supplied `AdoptionWrite` with MLS state and the matching anchor landed mark. Permanent build
  refusals throw `OperationRejectedError`; ordinary errors retain the intent for retry.
- Remove `commitDeadlineMs`; use `operationTimeoutMs`, measured from durable enqueue time.
- Remove `AppOutbox.getCommitCursor` and `putCommitCursor`. `CommitCursor` now belongs to
  `ControlStore` and uses branded log positions with optional fork evidence. `AppliedCommit`
  now requires `epoch`, `payloadDigest`, `opID` and `removed` as well as `digest` and `sequenceID`.
- `GroupMLS.createRecoveryRequest` returns `{request, requestKey}`. `applyRecovery`,
  `openSealedLedger` and `openRecoveryVerdict` require that explicit `requestKey`. Implement
  `readRecoverySource` and `restoreRecovery`; `PendingRecovery` requires `serialize()` and
  `onAccepted(write)` with an adoption factory. `processCommit` must return `applied` separately
  from `advanced` and persist `CommitContext.adoption` with the staged MLS state.

`GroupCrypto.keyRetention` is required; peers reject retention above 32 before any effect.

Require one host-owned DurableClock across obligated peers and every durable writer, including pending storage and captured callbacks.

Received commit processing can yield an `app-drain` prerequisite without consuming the occurrence.
Buffered preparation restores tentative anchor state and preserves the control cursor on refusal.

Require root submission hooks with validation before closure and a starting write version captured under the group lock. Admission validation receives that submission context.

Own adoption and recovery installation ports accept an admission context and can return an `app-drain` prerequisite.
Keep refused own occurrences and confirmed recoveries pending without consuming their cursor, slot or recovery identity.

Yield catch-up before key eviction until retained application frames have durable coverage.
Coalesce drain retries from 100 ms to 15 seconds, and retry immediately on host delivery retries.
Retain bounded ingress and unsettled request debt across peers sharing a durable clock.
The coordinator supplies admission on direct, buffered, managed and portable paths.
The buffered peer-lifetime `AdmissionMissingError` latch remains a reported, fail-closed invariant guard through the rpc reporter.

Wake retention drains immediately when observation resumes after an inherited delivery pull releases its budget reservation.
Keep authenticated recovery confirmations pending across a yielded retention drain, then answer from the applied outcome without another request.

Bound and coalesce deferred recovery confirmations without consuming confirmation admission.
Expire them at the recovery deadline, and wake them on drain closure, cancellation and authority changes.

Expose GroupPeer.status() and appDrain() with typed pending-app-drain detail and visible fence-retry backoff.

Add atomic pending app-drain exemptions and self-contained abandonment notices, with host-boundary drain accounting.

Expose explicit app-drain skips, unknown-extent errors and replayable abandonment notices. Persist give-up before drops and allow recovery-only abandonment without readiness waits.

Settle adopted drain obligations before later give-up calls. Use the resolved persistence clock, atomic whole-source skips, row-free drops and per-write notice notification.

Fence eviction admission against committed durable write versions for coverage and exemption tokens. Hold checkpoint work until settlement and classify deferred source wire requests during registry quiesce.

Bind own-write fence advancement to provider transaction outcomes and participation. Keep checkpoint holds per token, preserve exemption freshness checks and resume inbound commits after the refusing quiesce lease releases.

Prepare eligible opened records reversibly, preserving delivery-walk ordering, in-flight completion and continued opening. Bound preparation to eight passes and preserve worker failure latching and backoff retries.

Close removal sources after all submission validations, coordinate reversible opened preparation outside registry ownership, and release staged plaintext after commit or rollback proof. Preserve durable fencing for portable peers and visible preparation retries.

Release unsubmitted removal resources when adoption, replacement or revocation abandons the transition. Document that handlers must not await removal or switch of their own group.

Add `replace` and `delete` app-drain exemption causes and expose attached-source obligation enumeration.

Expose `GroupPeer.drainSource(report)` and `DrainOutcome` for reversible source drainage before switching. Keep ingress and application completion live while waiting.

Custom peer implementations register source-drain validation with `bindSourceDrainAdmission`. Standard peers register it automatically.

Expose explicit source-unreadable and fence-retry detail reasons, and wake parked source drains directly when source work stops.

Allow ordinary source peers to start with control suspended, preserving confirmed recovery records, app subscriptions and staged delivery. Refuse new control and app work while retaining the shared checkpoint and settlement wire allowlist.

Export `quiesceAllowsWire` so registry quiesce and suspended peers share the wire allowlist. Suspended peers refuse `dropAppFrame`; use durable `skipAppDrain` give-up for blocked source drainage. Frozen app pulls preserve unreadable future frames and let certified outbox work settle without new publication.

Keep drain reasons on topic details. Suspended source drains report unreadable extent for frozen future epochs and uncertified owed publications, requiring explicit unknown-extent give-up.
