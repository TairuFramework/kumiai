# Plan 2.4 carry-forward (decisions, rulings, deferred minors, obligations)

Plan 2.4 implements phase-2 integration on `feat/spec-p-phase-2`, through `16a28dc0`. Task 19 documents the result.
Execution began at `96eb7eea`, after 2.3e. Tasks 1-18 and controller-added 4b-4e, 14b, 17b, 18b and D1-fix are reviewed.
Task 16 includes r1/r2. The phase-end controller gate is green at `60eccccd` (see Gates).
Ephemeral: delete with the other phase-2 plans.

## Obligations for later sub-plans

1. Merge to main needs the user's approval. The merge message must identify `8bdfb683..10ad333e` as red intermediate commits.
2. Phase 3 owns real persistence providers and provider faults. Phase 4 owns package invalidation/rotation and restored-group resynchronisation.
   Phase 6 owns child-process SIGKILL evidence. Memory reconstruction, HTTP smoke and hub SQL tests do not close those gates.
3. Q1=A remains binding: retain `RestoreWork.stage='invalidate'` and its full group list, refusing startup after declared restore.
   Acknowledgement and reconstruction do not release quarantine. Hosts declare backup restoration before device use and retry failed declarations.
4. Preserve exact incarnation/generation binding, device-before-group ownership and group ownership across private awaits.
   Callbacks cannot depend on root stores, network work, handlers or phase advancement.
   Close source/wire admission before transaction submission. Unknown outcomes retain owners and closure. Proven rollback requires fresh authority.
   Terminal completion stays source-free, using saved plaintext and canonical exact-key completion.
5. Keep host migrations from 2.3e and earlier: matched device/package participants, kinded `packageUse`, atomic burn/install and cleanup debt.
   Retained handlers require pending storage and `completion`; `recoveryCompletion` remains separate. Custom completion without coverage keeps cursors volatile.
   Cleanup starts after startup/proven installation, releases ownership for adapters, survives retirement and drains started calls during disposal.
6. Construction stays trust-only, with zero-restorer witnesses. New source paths protect before work and recheck after their last await.
   Keep conformance helpers total, including the inherited 121 + 6 alias registry. Port changes run both contract families and affected doubles.
7. Kubun adoption of the lifted hub-client API remains outside 2.4.
   The ledger records buffered-view fixes ported to kubun PR #188, reviewed but not merged by this work.
   That port does not establish adoption of the published lift and `createBufferedEpochInspection` adapter.
8. Carry the earlier obligations in the 2.3e carry-forward, including its inherited 2.3d/2.3c obligations.
   The phase assignments above supersede older references placing provider faults or SIGKILL in 2.4.

### User decisions resolved by 2.4b

- **U3:** the user selected a yielding walk for past-retention catch-up, with durable plaintext staging and pending-app-drain status.
  Persistent failure holds owed work and retries with backoff. Only explicit host action permits giving up backlog.
  The [U3 plan](2026-11-13-spec-p-u3-retention-drain.md) is READY, currently uncommitted, and lands next on this branch before merge.
  Its fence validates coverage at the commit write. Quiesce supports liveness, rather than supplying safety.
- **Decision 4 / D-1 resolved:** renewals carry their request and binding together, validated before installation and submission.
  Stale-generation retries use per-load branding and one bounded retry budget (`6a26fe3d`, `5937fda8`).
- **Decision 5 / D-2 resolved:** `GroupPeer.mailbox` exposes a fixed-identity mailbox over the peer's existing mux lane.
  `22eb68d0` through `9f5c3289` implement the wrapper and review fixes. `f09be88b` exposes the accessor.
  HTTP smoke now covers a shared-DID tunnel through sequential rotation and reconstruction after peer replacement.
- **Decision 6 / D-3 resolved:** RegistryPeer forwards `onReceiveEnded` for every build and exposes terminal `receive-ended` status (`2bd972b8`).
  Build tokens reject stale notices. A newly installed build clears the notice. `2e9249de` preserves coordinator failures through terminal status.
  `12bb9daf` excludes revocation echoes from coordinator failures.
  HTTP eviction coverage asserts the real status transition and exactly one host notice.
- **Task 16 / D-4 resolved:** unexpected recovery responder failures use `getReporter`, with error-level reporting and console fallback (`434829c5`).
  Deduplication uses error class and message, capped at 64 reports per peer. Safety refusals, disposal and group unavailability stay quiet.

## Rulings worth re-checking

- U1 is approved and documented as spec r30: `MLSEncryptorParams` includes `sourceWire` and access `key`, with safe retention-cache rules.
  U2 is done: mls-rpc exports `createBufferedEpochInspection`; its README documents construction, imports and disposal.
- Worker gates remain package-scoped; the controller owns complete heavy gates. Early Tasks 1/2/5 shared b1 after disjoint work overlapped.
  Task 9b's temporary package failures belonged to in-progress Task 8 work. Later complete gates supersede those partial results.
- Task 4b accepts only Docker's exact already-removed-container 404 during integration teardown. Other errors still fail.
  Task 4d repairs directed-lane reconnect, known-behind hub migration, requester-20/responder-12 conditions, terminal-drain cancellation and uncertain auto-rotation rows.
  Task 4e repairs the 500-generation accepted-entry rotation row and ordinary gap recovery after evidence expiry.
- Task 4c closes the 2.3e `NoCompletion`/`Noop` obligation using per-invocation sentinel identity, extending the repair across 18 sites.
  `RetirementWorkChangedError`, `RecoveryBindingRenewal` and `AcceptedRecoveryOriginMovedError` remain class-recognised.
  D-1 adds request-bound renewal validation and branded, bounded stale-generation retries, resolving the earlier risks.
  Mutation witnesses cover success-sensitive sites. Some false-failure/bounded-retry sites were waived and could regress without a dedicated mutation witness.
- R3/R4 exercise mls-rpc's own `createGroupMLS` over `MemoryControlHandle`, rather than rerunning rpc's shared port double.
  Only recovery dry-run external refusals and pending exporter agreement use approved native-artifact fixtures, separately in direct and transactional runners.
  Eleven other initially proposed real-only classifications were rejected and now run on the double.
  Double capability and extension validation covers Add, UpdatePath and external leaves. Native helpers supply authenticated inputs, not receiver post-state.
  The extra receive-time KeyPackage-expiry restriction was removed to preserve the port's validation contract.
- Hub-client owns the buffered view. Review fixes preserve handoff wakeups, suppress acknowledged replay and bind reader release to ownership tokens.
  Retention successes are cached only after proven subscribe completion. Failures/reconnects/ended drains invalidate them, including late results.
- Task 7 repaired SQLite purge snapshot conflicts: retry at most three times and recompute retention on each attempt.
  The same purge-race contract runs against node-sqlite and Postgres, without a backend skip.
- Decisions 1-2 (enkaku stale pooled sockets) are **resolved**, superseding the Task 12 containment/park ruling.
  Upstream `@enkaku/http-fetch` 0.23.2 retries a failed POST once. `5b2bce46` updates the catalog and removes `Connection: close`.
  The hub-http restart test is restored. The upstream fix does not establish the separate uncancellable-fetch or response-decoding-bound obligations.
- Decision 3 / D1 is fixed by `834d263a`: default crypto-provider construction no longer captures an operation-scoped guarded crypto proxy.
  The HTTP member fixture no longer supplies an explicit provider. The storage-foundation changeset now covers the fix.
- HttpMember derives `forkHalted` from fork halt alone. Its ACK timing remains compatible host policy, rather than a README requirement.
  Readiness, concurrent startup, coordinator-selected wiring and failed-drain cleanup have public-surface witnesses.
- Task 14 accepts explicit `retryAppDelivery()` after a 429. Push reconnection belongs to the host.
  **HttpMember automatic push-lane recovery remains untested.** 2.4b restores the combined tunnel/peer row through `GroupPeer.mailbox`.
- Task 14b repaired rpc startup reconciliation and `retryAppDelivery()` under control-fetch backoff.
  Startup remains retryable after reconcile failure. Explicit app retry cancels the armed control timer and attempts control/app fetches.
  Safety-refusal handling remains guarded. `.changeset/crash-safe-control-rpc.md` covers both changes.
  Its rate-limit smoke timeout is 180 seconds, above the named certification, rate-window and delivery waits.
- Task 16 repaired scoped recovery key-retention normalisation (`a95d8627`, `8cd41ee8`), including omitted/partial options and roster sealing.
  The storage-foundation changeset covers this repair. Lazy roster normalisation is not publicly reachable on the already-normalised owned path.
- Task 17 uses injected fetch faults and SSE reconnection, public Welcome admission and a recovery-only peer binding.
  The outage row gates the first sealed publish, stops the hub and releases it, so the real fetch fails with `ECONNREFUSED`.
  Response loss is confined to the reseal row.
  Task 17's unrelated loaded integration failures were assigned to 17b, rather than accepted as proof of a green full gate.
- Task 17b classifies cross-sender ordering as independent outboxes, duplicate pre-completion delivery as at-least-once, and halt resumption as asynchronous.
  Tests now await sender settlement and durable completion. Completed messages retain their once-only assertion.
  Named waits and processCommit failure propagation were added in r1. The controller reviewed that timeout/bounding diff without another review round.
- Task 18b classifies 128/130 pending rows as an incomplete default one-second wait, not lost entries.
  Recovery rows await target-behind events and manual completion. App-topic rows await subscription, anchor, pending completion and sender settlement.
  The rpc `peer-app-topic.test.ts:130` row (`kloop @kumiai/rpc test/peer-app-topic.test.ts 10`) was a 50 ms flush plus a settlement race.
  These classifications do not classify the additional load rows listed below.
- 2.4b Task 3 accepts T-3: public sink overflow on a peer topic abandons the shared claim, causing duplicate redelivery to the peer.
  Commit-lane deduplication absorbs it. This is a documented exception to public/internal subscription isolation.
- 2.4b Task 3 parks T-1: successful public upgrades can cause a later internal retain to raise the retention window again.
  T-2 also remains parked: deferred state surviving peer release under a public hold can send one extra requested subscribe.
- Accepted 2.3e seam rulings remain: no pristine precreated warm command, seed uses a drain witness without AbortSignal,
  `committedSender` is removed, and private accounting helpers have transitive coverage. A custom adapter wrapping transient failure in `GroupRestoreError` still rejects.

## Final review minors (deferred)

There is no new whole-branch review in Task 19. These are parked findings from the ledger and inherited carry-forward.

- Inherited: dead `recovery.validateCandidate` remains registered. Production uses `validateRecoveryCandidateInScope`; remove the command in cleanup.
- Task 4e: frozen-clock fork-halt timeout/deadline parameters are inert. Real-clock re-arm coverage exists separately.
  A 60-second ceiling plus setup can reach the unnamed 90-second timeout. Admission/frame clauses lack mutation witnesses. One epoch assertion is duplicated.
- Task 4c: the control-build witness depends on skip-5 pre-read counting. Additional pre-reads could silently stop it exercising the intended site.
- Task 15: the initial empty joiner assertion is near-vacuous. Final absence of another epoch change uses one read.
- Task 16: the HTTP spy silently skips non-JSON bodies. Lazy roster-sealer normalisation has no public witness.
  The hub-A negative check counts successful publications on selected topics, rather than all attempted network work.
- Task 17: the HTTP fixture retains transports until disconnect. The trust-mutation resync poll can return early, but the next assertion fails.
- Task 18b: `behind.promise` awaits can exceed the 90-second test timeout. Seven 10-second app-topic waits can exceed its 30-second timeout.
  The final 50 ms negative flush remains. Unmodified load rows remain unclassified.

## Known load flakes

Tasks 1-4e, 14b, 17b and 18b repaired reproduced rows with milestone/post-state witnesses and mutations.
The latest rows below were observed under overlapping load, but were not independently reproduced and classified.
A focused pass does not erase a load failure. Task 19 ran no loops.

Source the plan helpers before these commands:

```sh
source .superpowers/sdd/2026-11-10-spec-p-2-4-integration/task-8-helpers.sh
```

Run mls-rpc loops with concurrent `kunit @kumiai/rpc`; run rpc loops with concurrent `kunit @kumiai/mls-rpc`.
Run integration loops with concurrent `kunit @kumiai/mls-rpc`. Obtain the machine heavy slot first.

| Observed row | Reproduction command |
| --- | --- |
| mls-rpc not-member: `advancing epochs while not member keep condition rows bounded and unsealed` (real MLS, absent context) | `kloop @kumiai/mls-rpc test/not-member.test.ts 10` |
| mls-rpc fork notices: `closed evidence obeys ack and retention bounds: count` (real MLS, supplied context) | `kloop @kumiai/mls-rpc test/fork-notice-conformance.test.ts 10` |
| mls-rpc `manual recovery abandons pending fork recovery intent` (supplied/absent) | `kloop @kumiai/mls-rpc test/manual-recovery-conformance.test.ts 10` |
| rpc anchor advance: `a Remove this peer authors lands it on the anchor every applying member reaches` | `kloop @kumiai/rpc test/peer-anchor-advance.test.ts 10` |
| rpc removal: `the lifelong recovery secret does not derive the new topic, and nothing reaches her` | `kloop @kumiai/rpc test/peer-removed-blind.test.ts 10` |
| rpc AAD: `publisher intent, live and retained opens, and directed requests/replies agree` | `kloop @kumiai/rpc test/peer-app-aad.test.ts 10` |
| rpc app drain: restart/old-epoch delivery and flush rows (14b and 18b) | `kloop @kumiai/rpc test/peer-app-drain.test.ts 10` |
| rpc live cursor: `a restart does not re-deliver what the live lane already delivered` | `kloop @kumiai/rpc test/peer-app-live-cursor.test.ts 10` |
| rpc faulty app pulls: `refused-frame continuation backs off, durable=false` | `kloop @kumiai/rpc test/app-lane-hub-faults.test.ts 10` |
| rpc refused subscribe: `a transient failure is retried until it succeeds, and is not reported` | `kloop @kumiai/rpc test/hub-mux-subscribe-failure.test.ts 10` |
| rpc same-DID replacement: `the author, an applying member and the re-added member meet on one anchor` | `kloop @kumiai/rpc test/peer-anchor-advance.test.ts 10` |
| rpc anchor restart: `a peer restarted over a handle past the anchor restores it and stays on the group topic` | `kloop @kumiai/rpc test/peer-anchor-restart.test.ts 10` |
| rpc locked epoch: `the drain delivers the current frame and keeps a future one (hint 0)` | `kloop @kumiai/rpc test/peer-locked-app-epoch.test.ts 10` |
| rpc recovery ordering: `detached sender catches up before publishing across roster change false` | `kloop @kumiai/rpc test/peer-log-delivery.test.ts 10` |
| rpc cursor: `a restarted peer reads from its position, and does not re-deliver what it delivered` | `kloop @kumiai/rpc test/peer-app-cursor.test.ts 10` |

Earlier unchanged/not-reproduced rows remain candidates if they recur:

| Row / disposition | Reproduction command |
| --- | --- |
| Task 2 control prerequisites: 10/10, unchanged | `kloop @kumiai/mls-rpc test/group-batch-integration.test.ts 10` |
| Task 3 auto-rotation proposals/uncertain rows: initially 10/10; later uncertain variants repaired by 4d | `kloop @kumiai/mls-rpc test/auto-rotation.test.ts 10` |
| Task 3 mls-rpc hub-migration near-timeout rows: initially 10/10, unchanged then | `kloop @kumiai/mls-rpc test/hub-migration.test.ts 10` |
| Task 4 recovery-confirmation short windows: 10/10, unchanged | `kloop @kumiai/integration-tests test/recovery-confirmation.test.ts 10` |
| Task 4 recovery-capture-head attempt count: 10/10, unchanged | `kloop @kumiai/integration-tests test/recovery-capture-head.test.ts 10` |
| Task 4 integration hub migration: initially 10/10; later known-behind row repaired by 4d | `kloop @kumiai/integration-tests test/hub-migration.test.ts 10` |
| Directed-lane `takes over the push lane and receives what is published after it`: observed at Task 4, repaired by 4d | `kloop @kumiai/integration-tests test/directed-lane.test.ts 10` |

Task 4d also recorded 46 failure names under heavy overlap. Its inventory includes temporary intentional RED probes and subsequently repaired rows.
The b2 gate found none persisting, so the controller declined a Task 4f. That inventory is not a list of 46 established defects.

## Gates

### 2.4b Task 6 worker evidence

- Scoped integration dependency build passes. Integration and mls-rpc package typechecks pass.
- HTTP smoke passes 23/23. Both five-run loops pass 5/5. The final loop uses continuous focused registry-peer load.
- The concurrent mls-rpc suite passes 10826 tests, with two existing skips, across 169 files.
- The continuous registry-peer load passes 17 runs of 120/120 tests.
- Raw-lane, missing-close and missing-notice mutations fail their named assertions. Each restored row passes.
- The controller still owns the complete 2.4b gates and whole-branch review. These scoped results do not replace them.

### Phase-end controller gate (GREEN at `60eccccd`, quiet machine, `CI=true`)

| Gate | Result |
| --- | --- |
| build | exit 0 |
| forced types | 30/30, **Cached: 0** |
| mls-rpc | 10787 passed, 2 existing skips (168 files) |
| rpc | 2934 (181 files) |
| mls / mls-hub / broadcast | 1835 / 193 / 94 |
| hub-server / hub-store / hub-tunnel / hub-wake | 284 / 199 / 109 / 45 |
| hub-client / hub-http / hub-protocol | 54 / 20 / 51 |
| integration (`CI=true`, Postgres container) | 599/599 (47 files), 0 skips |

Contract packages have no standalone unit files; their consumer wrappers above provide executable coverage.
`CI=true` fails setup when Postgres is unavailable, so the SQL rows ran rather than skipped.

Integration setup uses `HOZON_POSTGRES_URL` when configured, otherwise starts `postgres:18-alpine` through Testcontainers.
With `CI=true`, unavailable Postgres fails setup. Without it, Postgres rows can skip, which is incomplete evidence.
The Postgres integration row is `hub-http.test.ts` / `two servers share one Postgres database`.
At Task 19 inspection, the URL was unset and Docker answered with server version 29.9.3.
A controller run would attempt the container path. Task 19 did not start Postgres or verify a database connection.
Hub-store's SQL conformance/purge-race tests use the same URL-or-container convention in their own global setup.

### Recorded earlier results (not a final gate)

| Checkpoint | Evidence |
| --- | --- |
| b1 at `e9d3197c` | All selected gates green; forced types 30/30, Cached 0; integration 529 |
| b2 at `21a8fd89` | Build 0; forced types 30/30, Cached 0; integration 592, twice with `CI=true` |
| b2 package units | mls-rpc 10755; rpc 2933; mls 1835; mls-hub 193; broadcast 94 |
| b2 hub units | server 284; store 199; tunnel 109; wake 45; client 54; http 20; protocol 51 |
| Task 16 at `263ff0d1` | Build 0; `CI=true` integration 595/595; r2 subsequently changed normalisation arguments and tests |
| Task 17 at `5dec1106` | Build 0; `CI=true` integration 599/599, twice |
| Task 17 r1 at `f7b64812` | Integration run 1: 596/599 under load; run 2: 599/599. The three failures led to 17b |
| Task 18 at `c13cd0e4` | http-smoke 10/10 and http-hub 10/10 under load; build 0. Load-generator failures led to 18b |
| Task 18b at `fb018c63` / `16a28dc0` | mls-rpc 10787 and rpc 2934 units green; package types green; focused loops 10/10 per changed file |
| Task 19 | Manifest searches exit 0; 48 wrappers. Lint exit 0, 1105 files, existing `fork-halt.test.ts:83` warning |

Lint autoformatted `packages/mls/src/registry-codec.ts`, which 2.4 had not touched. Task 19 reverted only that formatting.
No runtime, test, configuration, version or generated-file changes are included in Task 19.

### Contract manifest

Static reconciliation confirms registration, not a new execution result. The controller's complete package gate executes these registrations.
Both 2.3e `rg` searches exited 0: 168 import matches, 92 invocation matches, **48 executable wrapper files**.
This is the 46-wrapper baseline plus source-authority and Welcome/restore. Fixture/type imports add no executable wrappers.
Shared runners below account for nested registrations. No filename filter may replace the complete package run.

Notation: **R/D** = real MLS and memory-handle double. **S/A** = supplied and absent ownership context.
**A** = absent context. **--** = no owner-queue fixture applies. Unless specified, mls-rpc persistence is sealed memory.
Each `R/D × S/A` cell expands to all four combinations, not paired modes.

#### Routes added or expanded by 2.4

| Route | Runner / consumer (`test/` relative) | Mode × ownership × backend |
| --- | --- | --- |
| R1 | `testHubStorePurgeRaceConformance`, hub-store `purge-race-conformance` | -- × -- × node-sqlite and Postgres, separate connections |
| R2 | `testAckConformance`, integration `hub-log-conformance` | -- × -- × direct HubClient/memory store, plus HTTP HubClient/node-sqlite; includes both ack runners |
| R3 | `testGroupMLSConformance`, mls-rpc `ports-conformance` | R/D × A × direct unmanaged access; two approved native-artifact rows use real MLS |
| R4 | `testGroupMLSConformance`, mls-rpc `ports-conformance-transactional` | R/D × A × transactional access double; same two native-artifact exceptions |
| R5 | `runControlSafetyContract`, mls-rpc `control-safety-conformance` | R/D × A × ordinary sealed-root and transactional access |
| R6 | `testRosterAbsenceConformance`, mls-rpc `recovery-absence-conformance` | R/D × S/A × ordinary and transactional recovery fixtures (8) |
| R7 | `testRegistryConformance`, mls-rpc `registry-conformance` | R/D × S/A × sealed memory (4) |
| R8 | `testControlSafetyInputConformance`, mls-rpc `control-safety-inputs` | R/D × S/A × ports and incarnation boundaries (8) |
| R9 | `testCommitOnceConformance`, mls-rpc `control-crash` | R/D × S/A × sealed memory (4), ownership-conflict and slot-guards scenarios |
| R10 | `testRegistryCryptoConformance`, mls-rpc `registry-crypto-conformance` | R/D × S/A × sealed memory (4) |
| R11 | `testGroupCryptoConformance`, same consumer | R/D × S/A × sealed memory (4) |
| R12 | `testPendingGroupCryptoConformance`, same consumer | R/D × S/A × sealed memory (4) |
| R13 | `testDeviceStorageConformance`, mls-rpc `storage-conformance` | R/D × S/A × sealed memory; ownership loops inside runner |
| R14 | `testHandlerCompletionConformance`, mls-rpc `handler-batching-conformance` | R/D × S/A × sealed memory; ownership loops inside runner |
| R15 | `testHandlerBatchingConformance`, same consumer | R/D × S/A × sealed memory; ownership loops inside runner |
| R16 | `testLogHubConformance`, integration `hub-log-conformance` | -- × -- × HTTP/node-sqlite, also direct/memory; includes mailbox runner |
| R17 | `testAckConformance`, same consumer | -- × -- × HTTP/node-sqlite, also direct/memory; includes mailbox and log ack |
| R18 | `testTopicAuthorizationConformance`, same consumer | -- × -- × HTTP/node-sqlite, also direct/memory |

#### Complete rpc-conformance consumer manifest

Stems below resolve to `<package>/test/<stem>.test.ts`. Runner names omit only the `test` prefix and `Conformance` suffix.
`ControlSafety`/`GroupSafety` denote the `run…Contract` runners. `LegacyControlMapping` and `ControlMigrationActivation` keep their exported names.

| Package / wrapper stem | Runner(s) | Mode × ownership × backend |
| --- | --- | --- |
| mls-rpc / `anchor-store-conformance` | AnchorStore | Double seed × A × raw incarnation namespace and registry anchor rows |
| mls-rpc / `app-publication-conformance` | AppPublication | R/D × S/A × sealed memory |
| mls-rpc / `checkpoint-port-conformance` | CheckpointPort, CheckpointCache, CheckpointCoverage, CheckpointComparison | R/D × S/A × sealed memory |
| mls-rpc / `checkpoint-storage-conformance` | CheckpointStorage | R/D × S/A × sealed memory |
| mls-rpc / `clear-hold-storage` | ReportedHoldStorage | R/D × S/A × sealed memory |
| mls-rpc / `control-consumption-conformance` | ControlConsumption | R/D × A × sealed root provider; real MLS × A × transactional access double (no retirement port) |
| mls-rpc / `control-crash` | CommitOnce (R9) | R/D × S/A × sealed memory |
| mls-rpc / `control-migration` | LegacyControlMapping, ControlMigrationActivation | Storage-only × S/A × sealed memory |
| mls-rpc / `control-safety-conformance` | ControlSafety (R5) | R/D × A × ordinary/transactional fixtures |
| mls-rpc / `control-safety-inputs` | ControlSafetyInput (R8) | R/D × S/A × both control boundaries |
| mls-rpc / `control-store-conformance` | ControlStore | Storage-only × A × sealed transaction rows |
| mls-rpc / `final-review` | `assertPartialLossSpentRefused` | R/D × A × sealed memory |
| mls-rpc / `fork-notice-conformance` | ForkNotice | R/D × S/A × sealed memory |
| mls-rpc / `guards` | GroupStorage, extra state-guard assertions | R/D × A for ordinary rows, S/A for internal owner rows × sealed memory |
| mls-rpc / `handler-batching-conformance` | HandlerCompletion, HandlerBatching (R14/R15) | R/D × S/A × sealed memory |
| mls-rpc / `manual-recovery-conformance` | ManualRecovery | R/D × S/A × sealed memory; additional native fork/rejoin rows use real MLS |
| mls-rpc / `ownership-phases-conformance` | OwnershipPhases | R/D × S/A × sealed memory, runner-owned loops |
| mls-rpc / `ports-conformance` | GroupCrypto, PendingGroupCrypto; GroupMLS (R3); ForkRecovery | Real MLS × A × direct access for crypto; R/D × A for MLS; real MLS × S/A for fork recovery |
| mls-rpc / `ports-conformance-transactional` | GroupCrypto, PendingGroupCrypto; GroupMLS (R4); ForkRecovery | Same modes as direct, transactional access backend |
| mls-rpc / `recovery-absence-conformance` | RosterAbsence (R6) | R/D × S/A × ordinary/transactional fixtures |
| mls-rpc / `registry-conformance` | Registry (R7) | R/D × S/A × sealed memory |
| mls-rpc / `registry-crash` | RegistryCrash | R/D × S/A × sealed memory |
| mls-rpc / `registry-crypto-conformance` | RegistryCrypto, GroupCrypto, PendingGroupCrypto (R10-R12) | R/D × S/A × sealed memory |
| mls-rpc / `registry-lease-conformance` | RegistryLease | R/D × S/A × sealed memory |
| mls-rpc / `safety-conformance` | GroupSafety | R/D × S/A × sealed memory |
| mls-rpc / `source-authority-conformance` | SourceAuthority | R/D × S/A × sealed memory, runner-owned loops |
| mls-rpc / `storage-conformance` | GroupStorage, DeviceStorage (R13) | R/D × A ordinary GroupStorage rows, S/A owner rows; R/D × S/A DeviceStorage; sealed memory |
| mls-rpc / `welcome-restore-conformance` | WelcomeRestore | R/D × A × sealed memory |
| rpc / `commit-once-conformance` | CommitOnce | Strict memory MLS port double × -- × memory peer database |
| rpc / `control-migration` | LegacyControlMapping, ControlMigrationActivation | -- × -- × independent memory control store and peer database; raw mapper also exercised |
| rpc / `control-store-conformance` | ControlStore, ControlSafety, ReportedHoldStorage | Memory MLS double where needed × -- × independent control store and host database |
| rpc / `ports-conformance` | GroupCrypto, PendingGroupCrypto, GroupMLS, AppOutbox, AnchorStore, ForkRecovery | Shared port doubles × -- × memory; AnchorStore has independent and host-database variants |
| rpc / `recovery-absence` | RosterAbsence | Memory recovery double × -- × memory |
| rpc / `recovery-binding-double` | CheckpointPort, CheckpointCache, CheckpointComparison, CheckpointCoverage | Memory recovery double × -- × memory |
| integration / `anchor-rotation-recovery` | AnchorStore | Storage-only × -- × memory anchor store; surrounding peer rows use real MLS/direct wire |
| integration / `commit-once-conformance` | CommitOnce | Real MLS × -- × memory host / direct hub-server wire |
| integration / `outbox-adoption` | AppOutbox | Storage-only × -- × independent memory outbox and atomic host database |
| integration / `proven-revoke-run` | ControlStore | Storage-only × -- × memory host database; surrounding peer rows use real MLS |

`testControlStoreConformance` nests `testControlConsumptionConformance` and `testControlSafetyInputConformance` in every ControlStore row above.
GroupStorage's internal ownership rows run S/A when the wrapper supplies the context factory; ordinary rows remain absent-context.
DeviceStorage, HandlerCompletion, HandlerBatching, OwnershipPhases and SourceAuthority expand their own context loops.
Absent-context diagnostics retain D8's synchronous-only limits; they do not claim ambient post-await detection.
The remaining exported storage assertions are invoked by GroupStorage; import-only fixture builders are not additional runners.

#### Complete hub-conformance consumer manifest

| Package / wrapper stem | Runner(s) | Mode × ownership × backend |
| --- | --- | --- |
| hub-server / `conformance` | HubStore → HubPublishID | -- × -- × real memory store, controlled Date |
| hub-server / `log-hub-conformance` | LogHub → MailboxHub; LogAck | -- × -- × real memory store via polling receive |
| hub-server / `purge-race-conformance` | HubStorePurgeRace | -- × -- × real memory store |
| hub-server / `checkpoint-authorization` | TopicAuthorization | -- × -- × memory hub-server handlers |
| hub-store / `conformance` | HubStore → HubPublishID; LogHub → MailboxHub; LogAck | -- × -- × node-sqlite and Postgres |
| hub-store / `purge-race-conformance` | HubStorePurgeRace (R1) | -- × -- × separate node-sqlite and Postgres connections |
| hub-tunnel / `hub-conformance` | MailboxHub | -- × -- × hub-tunnel FakeHub |
| hub-wake / `memoryRegistry` | WakeRegistry | -- × -- × memory wake registry |
| rpc / `hub-conformance` | HubPublishID; LogHub → MailboxHub; Ack → MailboxAck + LogAck; MailboxAck | -- × -- × FakeHub/DurableFakeHub for publishID/log; DurableFakeHub for Ack; hub-mux over DurableFakeHub for MailboxAck |
| integration / `hub-log-conformance` | LogHub → MailboxHub; Ack → MailboxAck + LogAck; TopicAuthorization (R2/R16-R18) | -- × -- × direct HubClient/memory hub-server and HTTP HubClient/node-sqlite |

PublishID dedup therefore runs on memory, node-sqlite and Postgres through HubStore, as well as both rpc hub doubles.
Mailbox clauses inherit every LogHub backend. Both ack families inherit every Ack backend. These nested calls are not extra wrapper files.

#### Assembled integration files

These four files sit outside the 48 contract wrappers and are included by full `kintegration` without a filename filter.

| File stem | Mode × ownership × backend |
| --- | --- |
| `encrypted-tunnel` | R/D × A × registry sealed memory, direct real hub-server wire; native future-frame wake/open row is real MLS only |
| `current-move-app-frames` | Real MLS × A × sealed memory registries, two direct real hub-server wire hubs |
| `http-hub` | Hub-only × -- × real HTTP/node-sqlite with injected server DID |
| `http-smoke` | Real MLS × A × sealed memory registry/device persistence, real HTTP/node-sqlite hubs with injected server DID |

The assembled files have earlier execution evidence in Tasks 6, 11-18, including both Task 18 stability loops.
All four ran in the phase-end `CI=true` integration gate (599/599).
