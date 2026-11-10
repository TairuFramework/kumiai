# Plan 2.3e carry-forward (decisions, rulings, deferred minors, obligations)

Plan 2.3e (Welcome delivery, backup restore/quarantine, source authority for restored and terminal groups) is complete on `feat/spec-p-phase-2`. Range `14ab1ae4..d2a1bd30`, not pushed. Tasks 1-15a reviewed. Main merged at the Task 10/11 boundary (`49ccac7d`, merge fixes through `3508c88f`, merge review approved).

Final review: Opus C0 I0 M4 plus a blind Codex review (I3 M1). Re-graded to seven fixes F1-F7, all fixed in one pass `565970ff`. The scoped re-review verified all seven and asked only for a changeset note, added in `d2a1bd30`. Ephemeral: delete with the other phase-2 plans.

## Obligations for later sub-plans

1. Merge held until phase 2 is complete. The merge message must note the red intermediate commits `8bdfb683..10ad333e`.
2. Next: plan 2.4 (`2026-11-10-spec-p-2-4-integration.md`). Tasks 5+ re-check their anchors against this range before starting.
3. **Before phase-end gates, in 2.4:** apply the per-invocation sentinel identity pattern (Task 10 r5) to the class-wide rollback sentinels `NoCompletion` (`handler-completion.ts`) and `Noop` (`safety.ts`). Use the two Task 10 r5 reproductions as tests: `transact` resolves with A pending, and `reportFork` resolves without `forkHalt`, both when a host retains and later rethrows the sentinel. This was scheduled for the 2.3e final fix pass but was left out of it.
4. Breaking for hosts (in the changeset):
   - Declare backup restoration with `declareRestoredFromBackup()` before device use.
   - A failed declaration rejects with `BackupRestoreDeclarationError`. Startup then refuses until the host declares again, including after a restart.
   - Phase 2 keeps `RestoreWork.stage='invalidate'` and refuses startup after restore until the later package and resync stages exist.
5. Device cleanup runs inside the registry lifecycle. It starts after normal startup or after a proven install, never during RestoreWork. Disposal awaits adapter calls already started. Consuming a package writes cleanup debt for every source that advertises it.
6. Source authority:
   - Every crypto, private-state or network step on a candidate is protected before it starts (F1).
   - Every hub subscribe rechecks current authority, and fail-stop revokes peer source cells synchronously (F2).
   - New code paths must follow the same rule: protect first, then recheck after the last await.
7. Conformance helpers are total. Every positive control asserts its real outcome; an alias with no expectation fails by name. Keep the 121 + 6 alias registry total when adding commands.
8. Carried from 2.3d: obligations 3-8 still stand. Obligation 4's recheck mechanism is superseded by r29.

## Rulings worth re-checking

- N1-N4 (Task 15) are accepted seam gaps, because the plan forbids new provider/host APIs and direct admission-helper calls:
  - N1: a precreated warm command on a pristine coordinator is unreachable.
  - N2: seed has no AbortSignal, so a drain witness stands in.
  - N3: `committedSender` was removed by T8.
  - N4: the private accounting helpers are covered only transitively.
- Production repairs inside test tasks:
  - `recovery.ts` `inspectRecoveryCapture` passed empty `ledgerEntries` to standard groups.
  - `safety.ts` S44: closed manual recovery re-resolved the host target; fixed with a `registry.start()` guard.
- F5 now refuses startup when a declaration exists but no durable restore work does. Re-check this if later restore stages change when the restore marker is persisted.
- Task 10: terminal outcome is a finaliser result, not a classified exception; public `remove()` converts it at the boundary.
- Accepted residual: a custom adapter that wraps a transient failure in `GroupRestoreError` still rejects.

## Final review minors (deferred)

- Opus M3 / N5: the registered `recovery.validateCandidate` command is dead in production. Only tests dispatch it; production calls `validateRecoveryCandidateInScope` from `switch.ts` and `branch-history.ts`. Delete it in a cleanup.

## Known load flakes (2.4 Tasks 1-4b fix these)

- rpc: app-lane-hub-faults future-frame buffer; peer-app-retention; peer-app-single-open.
- mls-rpc:
  - 30 s real-MLS ports-conformance timeouts.
  - group-batch-integration: host wrapping, oversized completion prefixes, queued transactional A/B, withheld topic fetch.
  - manual-recovery-conformance rejoin/heal rows.
  - registry-opened-lifecycle terminal drain.
  - opened-delivery "failed old anchor".
- integration: branch-abandoned "real peer heals advanced branch".

## Gates

Solo run at `d2a1bd30`, all exit 0:

| Gate | Result |
|---|---|
| build | ok |
| `turbo run test:types --force` | 30/30, 0 cached |
| mls-rpc | 10086 (2 skipped) |
| rpc | 2933 |
| integration | 515 |
| mls | 1835 |
| hub-server | 284 |
| hub-store | 194 |
| mls-hub | 193 |
| hub-tunnel | 109 |
| broadcast | 94 |
| hub-wake | 45 |
| hub-client | 22 |

Lint is clean except the pre-existing warning at `fork-halt.test.ts:82`. No SQL/Docker, provider-fault or SIGKILL suite ran; those belong to 2.4.
