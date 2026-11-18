---
'@kumiai/rpc-conformance': minor
---

Add `@kumiai/rpc-conformance/testing` for `versionedPeerFactory`, `versionedPeerParams`, `versionedDoublesFor` and `peerDurableWriterKeys`.

Cover crash-safe control storage, adoption writes, speculative ratchet carry, durable recovery candidate restoration and explicit recovery keys across real implementations and strict doubles.

Breaking changes from 0.10:

- Remove `testCommitJournalConformance`, `ConformanceCommitJournal` and `ConformanceJournalEntry`.
  Replace them with `testControlStoreConformance` and its transactional host/store types.
- Remove `ConformanceCommitCursor` and the commit-cursor methods from `ConformanceAppOutbox`
  and `MemoryAppOutbox`; commit cursors are tested through the control-store suite instead.
- `ConformanceGroupMLS` now returns `{request, requestKey}` from `createRecoveryRequest` and
  takes an explicit `requestKey` in `applyRecovery`, `openSealedLedger` and `openRecoveryVerdict`.
  Implement `readRecoverySource` and `restoreRecovery`; process results require `applied`, and
  `ConformanceCommitContext.adoption` must co-commit with MLS state. Pending candidates require
  `serialize()` and `onAccepted(write)` with an adoption factory.
- `ConformanceMLSGroup` fixtures must supply `buildRotation`, `confirmationTag` and `pauseNextSave`
  for speculative identity, confirmation and adoption-persistence checks.

Crypto conformance requires `keyRetention` and verifies the advertised past-epoch window across adoption.

Require durable clocks to advance on every mutating store method, captured callback and external host commit. Add `createVersionedDoubles` for strict test-only peer instrumentation. Public binding freezes instrumented owners, rejects accessors and requires an own clock brand.

Add received-admission clauses covering admission before persistence, side-effect-free refusal, restart evidence and invalid commits.
Run these clauses against standalone and registry implementations, including doubles and both ownership-context modes.

Verify ordered, once-only submission hooks, validation rollback, non-vetoing closure and starting write versions for group and device transactions.

Require two-stage own admission, exact replacement eviction reports, unchanged durable state on refusal and write-tick validation.
Exercise real MLS and strict doubles across portable and managed ownership contexts.

Require managed own-adoption callers to translate whole-attempt eviction refusal into an app-drain prerequisite.

Include pending-app-drain in the independent registry peer status contract.

Cover pending app-drain decisions, self-contained notices, acknowledgement, atomic drop rollback and restart across portable and managed stores and their doubles.

Require obligation-free drops to retain no exemption rows and replay without writes after acknowledgement across pending and registry crypto implementations.

Require durable-version fence aborts and quiesce wire authority behaviour across providers and doubles.

Require exact root write-version increments and transaction-scoped outcomes across real stores and doubles. Exercise recorded request classifications against each gate’s declared strictness.

Registry fixture `onRetirePrepared` observes switch preparation after the publication drain and before submission.

Require seed-replace and delete to co-write durable source give-up notices, preserve hook vetoes, and roll back on storage failure.

Match the public drain status to per-topic reasons, without a separate top-level reason field.
