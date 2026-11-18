---
"@kumiai/mls": minor
"@kumiai/broadcast": minor
"@kumiai/hub-protocol": minor
"@kumiai/hub-client": minor
"@kumiai/hub-server": minor
"@kumiai/hub-store": minor
"@kumiai/hub-http": minor
"@kumiai/hub-tunnel": minor
"@kumiai/hub-wake": minor
"@kumiai/rpc": minor
"@kumiai/mls-rpc": minor
"@kumiai/mls-hub": minor
"@kumiai/rpc-conformance": minor
"@kumiai/hub-conformance": minor
---

`@kumiai/mls-rpc/testing` now exports `sealRecord`, `recordAAD`, `physicalRecordKey`, `encodeStoredValue`, `decodeStoredValue`, `recoveryTrustFor`, `entryCapability`, `currentCheckpointFact` and `prepareCheckpointInstallationFromTrust` for persistence fixtures.

Add transactional memory persistence, ClientState codec v2 and captured recovery candidate codec v3. Refuse ambiguous ClientState v1 snapshots.

Run memory group and device persistence through the D8 FIFO ownership queues and phase-bound capabilities. Remove the public GroupMutationGate and MemoryDatabase.mutationGate APIs.

Capture host effects before finalise to preserve getter errors and avoid unhandled fail-stop rejections. Keep non-mutating store refusals separate from fatal seal and required-open failures. Ownership is runtime-neutral with an optional ownershipContext port.
Ignore revoked attempts' late failures, reject roots invoked by argument getters, roll back admitted required-read failures, and promptly reject failed Reads.

MLS, broadcast and rpc runtime code no longer needs structuredClone, String.isWellFormed or AbortSignal.throwIfAborted; Hermes hosts need Web Crypto and TextEncoder polyfills.

Persist one private control build per source epoch. Validate checkpoint-bound first-valid acceptance before adoption or Welcome delivery. Retain source slots across deadlines and outcome acknowledgement.

Add an @kumiai/rpc/testing entry point for deterministic control-step tests.

Add registry core with validated ownership on the shared database binding, retire hooks, committed runtime snapshots and accepted-journal candidate binding. Seed uses its normative signature and retained-entry proof; superseded marker resolution may be uncertain. Switch replay uses retained adopted rejoin evidence.

After drainage, fail every uncertified old entry with incarnation-abandoned events and preserve certified settlement. Retain adopted bootstrap/reenact continuation in source storage across destination advancement and reconstruction. Require explicit simple-access keys and normative spent-first Welcome judgment.

Captured recovery maps AdoptionWrite into restricted RegistrySwitchWrite and drains source peers before switching. Provider work remains outstanding. `@kumiai/mls` exports its lapse/membership rule as a pure helper.

Add `GroupSafety` and immutable incarnation-scoped `forkHalt`/`recoveryUnavailable` fields with atomic durable safety events.
Retain old-incarnation evidence through retirement and deletion. Event acknowledgement never clears safety fields or recreates acknowledged events on identical reapplication.
`GroupSafety.events` includes host/registry evidence. Peer `onSafetyEvent` reports only its matching proven commit, at most once without replay.

Treat hub delivery faults as non-delivery. Past-epoch divergence, signed CAS losers, own-copy contradictions and unknown versions diagnose and skip without new durable halts.
Recognise re-encoded no-entry commits and receiver-valid named-entry copies without changing saved digests. Blob-negative verdicts remain advisory through replay and caches.
Only refusal of an authenticated commit authorises negative verdicts. Host reports and genuine local storage invariants retain halt authority.
Safety sinks synchronously hold live consumers. Preserve stored outcomes, owed Welcomes, history and immutable historical safety.

Authenticate captureHead and the committed epoch authenticator in GroupInfo reply v2, with recovery/v2 and recovery-aad/v2 HPKE domains.
Persist candidate v3 with its authenticated reply and immutable source, target and search origin before publication.
Retry identical saved bytes at authenticated recaptured heads, including lower heads. Persist a monotone recovery epoch floor through settlement and restart.
Later exact fresh-leaf presence proves acceptance. Without bound confirmation, retain compact accepted-unadoptable facts and cumulative ledger obligations before replacing that leaf.
Unconfirmed later leaf absence records not-accepted provenance and carries obligations into the next attempt. Confirmed accepted facts survive later removal.

Export portable source/proof types, concrete registry source/write types, captured constructors, continuation and existing refusal errors.
Recover missing private state using retained trust. Complete source accepted operations idempotently after destination bootstrap.
Unadopted legacy records stop unchanged; successor retirement is their explicit exit. Custom recovery secrets require equivalent retained-trust derivation at construction.
Origin-authorised removed signers retain attestation authority. Busy responders can cause accepted-unadoptable churn.
Opened-record drain is supplied by phase 2.3c below.
Real-MLS memory reconstruction and sensitivity witnesses provide phase-2 evidence. Phase-6 child-process SIGKILL evidence remains outstanding.
Phase 2.3c supplies restart finalisation of certified publication under safety. A crash before durable writing can still lose volatile host evidence.

Hosts derive Welcome admission's `held.forkHalted` from `forkHalt` alone.
A recovery-unavailable field permits otherwise admissible readmission with valid retained trust. Missing, unreadable or empty-spent trust refuses seed without reconstruction.
After lost spent trust, successor retirement (new groupID) is the exit; total key and database loss takes a fresh invite into the same group.

Detect forks with member-signed checkpoints on a recovery-secret topic; the hub `authorize` hook must gate it like the commit topic.
Frames carry key hashes, not DIDs. Conflicts open durable fork notices with at-risk own messages and coverage; notices never halt, switch or rank branches.
Notices coalesce to one update per 30 s and close after 24 h of single-branch quiet, on local clocks. Evidence keeps the 256-installation / seven-day bounds.
Export, import and standalone verification keep checkpoints portable.
Report `branch-abandoned` with own message IDs, others' counts, membership delta and coverage; the app resends its own messages.
With fork evidence and a transcript-checked lineage, one recovery attempt may adopt the hub's branch below the epoch floor; the ordinary floor never changes.
Expired evidence stays target-behind until manual resync. Coherent fake GroupInfo plus checkpoint chains remain an accepted insider residual.
Surface non-terminal `not-member` (distinct responder DIDs and count, optional pendingReason) and `spent-set-corrupt` conditions through status and events; `SpentSetCorruptError` is one class, re-exported by mls-rpc.
Add manual recovery: resync to a registered or call-time target (current move or rejoin) and successor retirement with an app-clearable tombstone.
A current move resets app-topic cursors with its other hub positions. `clearHold` lifts only app-reported halts.
Phase-3 providers and child-process SIGKILL evidence remain excluded.

Phase 2.3a adds exact CAS for every MLS state write, with pending, poison and app-cursor metadata off the version clock. App-cursor writes no longer notify registry listeners. Own-commit adoption and build retry use journal compatibility over referenced proposals, allowing retained-history eviction. Skipped-key and retained-tuple guards enforce configurable epoch retention (default 4, range 1–32), including past-epoch opens. Registry `openBatch`/`pending` and `createGroupCrypto` atomically persist durable opens, refuse occurrences at or before the durable cursor and reject `frame.id !== frameID(topicID, ciphertext)`. Opened results carry `handleEpoch`, and `GroupUnwrapResult.epoch` reports that locked epoch while pending records keep the seal epoch. App work leaves the commit queue, with notices and delivery starts sharing one self-draining FIFO independent of `runSerial`, bounded pulls, durable departing topics, one code-unit position comparator and `idle`/`drained` completion ordering. Departing-topic expiry settles stalls through optional `AppDeliveryResumed.settlement: 'expired'`. Cleanups release a proven ambiguous clear-hold latch, keep unresolved switch proof visibly pending without a bound, and diagnose spent-set corruption before moving current.

- `@kumiai/mls` behaviour change: private commit builders and `proposeSelfRemoval` permanently throw `CommitAuthoringRefusedError` on access-issued or mls-rpc-issued handles and their derivatives, including a host handle once `simpleHandleAccess` issues it. Bare handles are unchanged. New exports: `CommitAuthoringRefusedError`, `CommitReceipt`, `restrictCommitAuthoring`, `withCommitPermit`. `authorPrivateCommit` is internal and no longer exported. The permit receipt binds the commit, candidate and Welcome.
- `@kumiai/mls-rpc` breaking change: `buildRevokeProofOperation` requires the control-build callback's `group` handle. `createControlBuildPort` requires `restoreCandidate`, accepts optional `restoreSource`, and builds on a handle restored from journal `sourceState`. `prepareBuild` rejects host commit bytes differing from the permit receipt. Undecodable candidates throw exported `InvalidCandidateError`, while other host-candidate restore faults propagate. Library rotation candidate faults reject with scheduler backoff. Null-state control adoption fails with `ControlAdoptionMovedError` (registry `adopt` reports `'moved'`) instead of `GroupStateConflictError`. Registry durable unwrap maps non-safety availability failures, including `RegistryRetiringError`, to retryable `AppFrameStorageError`.
- Phase 2.3c supplies resync/retirement opened-record drain, `drainOpened` and `switch-blocked`; opened retired records remain durable until handler completion. Out-of-scope crypto obligations remain ts-mls skipped-cache chain secrets and retained spent own handshake secrets from private Commit creation. Other known residuals: hub response decoding in hub-protocol/hub-client remains unbounded by rpc, pull rate limiting remains outstanding, and `mux.retainTopic`/durable cursor rows grow per rotation. A future-epoch old-topic frame can delay a newer segment up to 32 epochs. Raw-key holders can restore unrestricted handles through journal `sourceState`/`GroupHandle.state` (trusted-code exception Q3).

Phase 2.3b adds committed application leases, byte-level registry `seal`/`receive`, automatic any-member key rotation and `MLSEncryptor` for hub tunnels. Each installation or renewal performs up to 16 discarded encryptions to reserve its range, renewing below four remaining with a 500-generation epoch ceiling. Registry ephemeral receive refuses legacy senders' generations at or above 500 per epoch. Durable opens keep their existing rules. Ephemeral crypto initiates no provider transaction. Cold ephemeral seals reject until independently committed warm-up. The first log seal waits for bounded maintenance, and one ephemeral replay after restart remains possible. An upstream ts-mls ratchet-skip export remains required to replace encrypt-and-discard advancement.

Control settlement is epoch-scoped: walker consumption closes the saved build, `acceptedAs` is acknowledgement evidence only, and deadlines report provisional unknown without freeing the slot. Final outcomes use fresh IDs. Abandonment deletes executable material and leaves a durable spent-source marker. Welcome obligations survive separately. Internal rotation outcomes stay hidden from public outcome readers and callbacks, and public reserved-prefix operation IDs throw `TypeError`. Candidate adapters must accept the library rotation envelope through `decodeAutoRotationCandidate`. Before legacy activation, importing hosts supply a transaction-bound main-journal adapter or explicit null. An omitted decision for unmarked control state throws `LegacyJournalDecisionRequiredError`. Activation migrates every incarnation before callbacks or workers. Both memory models now authenticate commits against the saved source identity.

Export candidate-free `inspectRecoveryGroupInfo`; captured recovery authenticates public advancement before preparing recovery while failed delivered copies preserve live control work and retry eligibility.
Normalise scoped registry recovery options through the registry defaults so partial or omitted key retention options permit sealed recovery replies and manual resync.
Build the default registry crypto provider from unscoped crypto so genesis and later owner entries never reuse a released operation proxy.
SQLite hub-store purge retries a snapshot conflict in a fresh topic transaction, up to three times, recomputing retention each attempt, so concurrent retained publications survive purge.
`HubClient` receive readers now see a rejected receive channel result as an error, while clean channel closure and benign disposal/abort still end the stream cleanly.

Phase 2.3c adds durable application publication and retirement drainage:

- **Breaking — rpc host ports:** durable `appOutbox` now requires `appPublication: AppPublicationPort`.
  `AppOutbox.recordSettlement`, `loadSettlement`, `events` and `ackEvent` are mandatory. Entries carry
  `status`, and `decodeAppEntry` strictly validates bounded event plaintext. Preparation atomically saves
  the attempt with consumed send state/lease; registry hosts use `createRegistryAppPublication(access)`.
- Both publication proof paths compare incarnation/epoch/authenticator, state/seal versions, attempt,
  topic and acknowledgement cutoff. Certification persists a frozen obligation before removal.
  Rollback retries retain FIFO ownership ahead of queued retirement. Frozen finalisation emits
  `published` without crypto or hub work, including per-group reconstruction under a safety hold.
- **Breaking — durable handlers:** peers with `crypto.pending` require `openedDeliveryContext` at
  construction. Registry `deliverOpened` requires the same async delivery context. Storage dispatch
  uses an explicit callback first, otherwise an attached source peer's durable handler until detach.
  Handoff preserves exclusive admission and waits for in-flight completion.
  Custom `OpenedDeliveryBinding.attach` sources must also supply `deliver(record)`.
- `peer.drainOpened()` permanently stops new pulls/opens and drains only persisted opened plaintext.
  Registry resync, readmission, successor retirement and deletion drain opened work and certified
  publications before erasure. **Breaking — lifecycle:** the retirement timeout is removed; lifecycle
  waits until drained. `RegistryPeer.status()` adds `switch-blocked` with key, reason and pending count.
  `OpenedDeliveryReentryError` checks synchronously before waits/mutations and rejects same-group
  lifecycle self-joins, including across awaits with the shared context.
- Superseded manual resync attempts are collected against their exact source. A successor choice
  prevents resuming superseded resync work while preserving owed outcomes and Welcome obligations.
- Accepted plaintext and capture-inspection byte fields own their bytes even for Node Buffer inputs.

Default handlers, publication and external status delivery remain at least once.
HTTP smoke, real provider faults and child-process SIGKILL evidence remain outstanding.

Phase 2.3d adds handler completion and batching:

- **Breaking — rpc peers:** every peer requires `completion: HandlerCompletion<TTx>` bound to its exact
  `{ groupID, incarnation }`. The former recovery completion callback is renamed `recoveryCompletion`;
  it does not acknowledge application records. Hosts migrate by supplying both.
- **Breaking — retained handlers:** registering any retained handler, plain functions included,
  requires atomic `crypto.pending` storage; construction refuses it otherwise instead of dropping
  events. Unsupported commit and ledger-entry versions now report `unknown-version`.

Add shared handler-completion and batching conformance suites with production completion adapters in real-MLS and double fixtures.
Preserve durable cursors when independent adapters have no ordered prefix proof.
Document exact-key handler policies, authenticated metadata, transactional side effects and migration from recovery completion callbacks.
Terminal-first self-removal blocks private crypto and network continuations while saved plaintext drains through canonical completion.
Portable saved-ID assertions and memory reconstruction complement production traversal/control-route witnesses.
Provider fault, HTTP smoke and child-process SIGKILL evidence remain pending in later phases.

Phase 2.3e supplies source containment, transactional Welcome installation and declared restore quarantine:

- **Breaking -- Welcome:** `BundleSource.kind` is required. `openWelcome` returns `{joined, packageUse}` or `{refused: 'package-consumed', packageUse}`.
  Registry seeds require `packageUse`, explicitly `null` for genesis. Ordinary burn, device/ref-wide receipt, installation and cleanup debt co-commit across aliases.
  Last-resort packages remain reusable. Receipts prove consumption rather than membership. Managed hosts remove separate post-save consumption.
- **Breaking -- registry construction:** required matched package participants share the device provider, owner and database loss boundary.
  Source/store identities, kinds, uniqueness and bijection are validated before use. Package keys, group trust, receipts and restore work share that loss boundary.
- **Breaking -- managed access:** callback-based private reads, mutations, replacements and refreshes are removed.
  Public copied `GroupReadSnapshot` and `PublicControlSnapshot` replace handle/journal exposure. Named commands own builders, validation, adoption, rotation and recovery.
  Managed requests, candidates and switches use opaque references. Standalone `UnmanagedHandleAccess` retains its distinct trusted raw-handle/key boundary.
- **Breaking -- source transport:** registry gates bind exact incarnation and lifecycle generation at invocation.
  Closing admission precedes terminal/switch/readmission submission and remains closed through unknown outcomes.
  Proven rollback permits fresh authority. Old gates, facades and prepared results never revive. Hosts reconstruct every peer and adapter after displacement.
  `GroupCrypto.exportSecret` remains unchanged. Returned epoch bytes remain host-owned.
  Hub subscription retries recheck current source authority before every call. Coordinator fail-stop revokes peer source authority, so no subscription starts afterwards.
- Device cleanup now starts after normal startup or proven installation. Adapter calls release device ownership and use the shared device network policy.
  Retirement and registry replacement preserve debt. Disposal stops timers and awaits started adapter calls outside ownership.
  Unsupported targeted removal retains debt until expiry. Retired Welcome obligations keep separate host delivery authority and repeat after acceptance-before-deletion crashes.
- **Breaking -- restored databases:** declare backup restoration before device use with `declareRestoredFromBackup()`.
  A failed declaration rejects with `BackupRestoreDeclarationError`, keeping the storage error as `cause`. Startup then refuses until the host declares again, including after reopening or restarting.
  Consuming a package writes hub cleanup debt for every source that advertises it.
  Startup quarantines every listed group before publication, failing certified and unproven restored debt with stable `database-restored` events.
  Original failure payloads survive reconstruction and acknowledgement. Terminal saved plaintext completes through canonical completion without source crypto or network.
  Phase 2 retains `RestoreWork.stage='invalidate'` and the full group list, refusing startup until later package and resynchronisation work is implemented.
- Every retained handler requires pending storage and canonical exact-key `completion`. `recoveryCompletion` remains separate.
  Custom completion without ordered coverage leaves its traversal cursor volatile and cannot advance durable cursors.

Shared source-authority and Welcome/restore contracts run on real MLS and the sealed-memory double.
Memory reconstruction evidence does not close real-provider faults, HTTP/buffered transport, package stages or child-process SIGKILL gates.

`@kumiai/hub-client` now exports `createBufferedPeerHubView`, `BufferedPeerHubView`, `BufferedEpochInspection` and `BufferedPeerHubViewError`.
The view injects epoch inspection, filters peers before decryption and preserves bounded buffering and acknowledged replay suppression.
Retention-aware subscriptions run serially per topic and invalidate cached successes after failures, reconnects or ended drains.
Disposal removes epoch and hub-event listeners. Hub-client now depends on `@kumiai/hub-tunnel` and uses `@kokuin/token` as a runtime dependency.

`@kumiai/mls-rpc` recovery binding renewals apply only to the request they answered; registry load retries are branded and capped.

`RegistryPeer` reports `receive-ended` and passes `onReceiveEnded` through to the host.

`HandleAccess.keyRetention` and `UnmanagedHandleAccess.keyRetention` are required snapshots of the configured receive-key window. Crypto copies the snapshot; replacements with different retention are refused before installation. Peers reject retention above 32.

Expose groupDurableVersion and propagate the provider clock through durable adapters. Count every committed group write independently of state CAS.

Admit received epoch eviction at the MLS persist boundary. Refusal rolls back candidate state without saving or zeroing source secrets.
Managed access and portable access paired with pending storage require admission for evicting commits. Unobligated portable access remains compatible.

Run root submission in two phases after asynchronous preparation and fault selection. Forward participant hooks, report closure failures, and pass portable hosts an atomic-write fence.
Pending-backed portable hosts must call `context.fence()` synchronously after preparation and immediately before the atomic write.
Unobligated portable hosts retain two-argument persistence compatibility. Fence calls after persistence settles refuse without running hooks.

Admit own eviction after receive-progress reconciliation and before persistence. Own refusal preserves the saved journal, slot, cursor and publication evidence.
Confirmed portable recovery replacement admits every readable source epoch, validates at submission and keeps the same candidate pending on refusal.

`RegistryHandleAccess.adopt` fails closed with `AdmissionMissingError` when an evicting own adoption omits admission.

Share retained ingress across RegistryPeer instances for the same registry and source key.
Export `registryRetainedIngress(registry, key)` and pass the holder through each peer build.

Expose RegistryPeer.appDrain() independently of ranked lifecycle status. Scope expected closure and revocation to build tokens, and retain drain diagnostics after coordinator failure.

Persist app-drain exemptions, notices and drop coverage atomically. Retain group-lifetime notices after adoption and incarnation retirement, with group-level replay and acknowledgement.

Delegate RegistryPeer skips and expose group-level drain notices across source retirement. Fence automatic recovery before explicit manual recovery or successor give-up.

Release temporary successor recovery fences after failed retirement. Persist obligation-free drops as notice and coverage only, with idempotent replay after acknowledgement.

Add transition-bound registry quiesce leases with owner-excluding joins, source command admission, deferred wire checks and retryable continuations. Preserve durable admission holds through transaction settlement.

Expose reversible stored-opened preparation through attached sources, retaining the final transactional retirement check. Reject invalid preparation calls asynchronously.

Run closing-preparation source revocation in submission phase 2, after every root validation. Keep source authority and retirement retry inputs intact when work or phase-1 validation aborts.

Orchestrate registry removal through quiesce, opened preparation and fresh submission attempts. Preserve live facades on pre-submission refusal and release held plaintext after every proven closing outcome.

Retry rejected removal quiesce through a new admission and quiet preparation. Scope fence failures to each attempt, release abandoned leases, and hold staged plaintext throughout unknown storage outcomes.

Teardown hooks no longer veto a committed switch: switch preparation is reversible, and source cleanup runs after the proven commit and owner release, with failures reported and retried. Seed-replace and delete keep their terminal drain and hook veto.

Seed-replace and delete atomically record an app-drain give-up notice when the source has retained obligations or its obligations are unknown.

Keep the saved switch mutation ID across fence aborts, discarding volatile closing expectations and retirement inputs before retry.

Drain retained source applications before confirmed live switches, expose pending drainage and fence retries, and preserve the saved switch identity.

Route skips without an installed peer through the switch coordinator, requiring explicit unknown-extent authority for unreadable sources.

Resolve registry readiness while an unreadable source awaits explicit give-up. Manual recovery carries its source-scope give-up authority through held source crypto.

Add cold-source peer options that preserve confirmed recovery records and start the source with control suspended and recovery-only mode disabled. Keep automatic rotation stopped during suspended source startup.

Drain readable cold sources through factory-created suspended peers before retirement. Validate the exact stored confirmation, authenticate retained self frames from MLS sender data, and resolve readiness before switch completion. Unreadable sources retry ordinary readability checks. Restore quarantine remains an independent guard.

Classify only consumed own application generations as authenticated duplicates. Preserve staging of unconsumed own generations and pending drainage throughout cold initialisation.

Keep coordinator-owned give-up decisions available while a cold source is still initialising.

Check stored confirmation before creating MLS and use the same raw-state readability predicate for switch admission and retry polling.

When a restart resumes a confirmed switch, `RegistryPeer.ready` may resolve while `peer()` is null. Hosts migrating to 0.14 poll `status().kind === 'running'` and `peer() !== null` before using the peer. For a specific destination, also check `installedKey()` matches its key.

Unreadable sources stay `pending-app-drain` until ordinary readability returns or the host calls `skipAppDrain({ unknownExtent: true })`. Known topics report `source-unreadable`. An unreadable extent without topics, including uncertified owed rows, exposes `appDrain()?.lastError instanceof AppDrainSourceUnreadableError` (imported from `@kumiai/rpc`). Restore-quarantined sources instead fail with `GroupUnavailableError` reason `restore-pending`, including unknown-extent skip. Complete D2 resync and create a new `RegistryPeer`; the failed coordinator is terminal. Suspended sources reject `dropAppFrame` with `GroupQuiescedError`; use durable `skipAppDrain` instead.

Hosts such as Kubun that supply their own `UnmanagedHandleAccess` must migrate their pending-backed
access to the eviction submission contract before using 0.14. Compose the exported admission/fence
helpers and declare the completed methods with `bindEvictionFencing`; obligated callers now reject
undeclared implementations before persistence and track admission, hook execution and settlement.
See “A host's own `UnmanagedHandleAccess`” in the mls-rpc README for write-tick fencing, durable clocks,
rollback and settlement. Run generic GroupMLS conformance in both modes, including own and replacement fixtures.

Custom two-phase access may defer received submission until after its mutation callback resolves;
received fencing and admission settlement now wait for the full `mutate` outcome.
For `testGroupMLSConformance`, run both `obligated` modes and provide `createOwnAdmission`,
`createReplacementAdmission`, `ConformanceMLSGroup.observeSubmission` and `ConformanceAdmissionContext.settled`.
Obligated mode requires the admission fixtures; see the rpc-conformance README.
