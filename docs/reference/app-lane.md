# The app lane: anchor, segments, drain, cursor

The app lane is the one lane whose topic rotates. Everything here follows from that.

## The anchor

The app topic is derived from an **anchor**: a `{secret, epoch}` pair, where `secret` is
`exportSecret()` at `epoch` — the **per-epoch** secret, never the recovery secret.

**Load-bearing:** a removed member keeps the recovery secret for life, and every topic ID it ever
derived. Epoch numbers are counters it can enumerate. So a topic derived from anything it keeps
cuts nobody off; only the per-epoch secret does. This is the whole of the removal boundary.

**The anchor sits at the last roster change** — an Add _or_ a Remove — and nowhere else. Two
constraints meet only there:
- A **Remove** must move it: the evicted member holds every topic ID it ever derived, so the group
  must leave them.
- An **Add** must move it too: MLS ratchets forward, so a member added at epoch E can never export
  an earlier epoch's secret. An anchor left behind is one the newest member cannot derive.

`max(last add, last remove)` is the only epoch that is both after every removal and held by every
current member. Members **agree natively**: each reaches it by applying the same commit, the joiner
seeding at its own add epoch included. Nothing is exchanged.

A **rejoin** (external commit) moves it for the Add reason, from a member the roster diff cannot
see: the rejoiner keeps its DID _and_ its leaf index (ts-mls's resync blanks the leaf and the new
one takes the leftmost blank — the one it just blanked). No diff over any state reads true, so the
commit says so itself: the header carries `external`.

A **stale-leaf replacement** (a Remove and an Add of the same DID in one commit) moves it for the
Add reason too, and the DID diff cannot see it either: the re-added member joins by Welcome at the
post-commit epoch. Only an Add puts a KeyPackage leaf node into the tree, and a leaf keeps it until
its own path or Update replaces it, so the roster reports it as `RosterEntry.admission`. The rotation
record holds the admissions from before the advance; one that appears is an Add. An ordinary path
commit only drops admissions. The lane rotates on `rosterChanged || admitted || external`.

**The anchor is persisted, not derived.** A rebooted handle has ratcheted past the anchor epoch and
can never re-export its secret. A peer that re-seeded from its live handle would be right at genesis
and wrong ever after — deriving its own topics, invisible to everyone who stayed up, silently.

A **segment** is the run of epochs between two roster changes: one stable topic.

## The returning-member drain

Retained-log handlers require atomic durable pending storage. Before a transition evicts readable
epochs, the commit walk yields until the peer settles their retained app frames.
Ordinary transitions within key retention continue without waiting for handlers.
Removal and replacement drain every readable source epoch, including the current epoch.

Settlement means durable plaintext staging, completed or saved work, finished invalid-frame
processing, or missing bytes within a hub-reported pruned gap. A gap never settles locally held ciphertext.
The drain includes hot buffers, retained ingress, pushes and fetch responses.
A first fetch without a cursor reports `prefix-unknown`; it cannot prove the unavailable prefix.

A synchronous ingress observer invalidates coverage when relevant frames arrive after admission.
The persistence fence validates coverage, observation health and durable versions immediately before submission.
A refusal rolls back adoption and retries the drain. The source remains usable until submission passes the fence.
Quiesce helps progress; the durable-version fence supplies safety.
A relevant arrival after the write is issued remains concurrent with eviction, an explicit wire limitation.

The traversal uses its own frontier and never advances delivery or completion cursors.
Staged plaintext waits for the delivery walk to reach its position, with older segments preceding newer ones.
Expired segments with staged records keep their traversal across restart.
Committed removal or retirement hands staged plaintext to the ordered plaintext-only dispatcher.
Own frames are authenticated and settled without echoing them to their sender.

`keyRetention` comes from the MLS configuration, defaults to 4 and must be at most 32.
Replacement cannot change retention. Catch-up can span more commits than that window because it stages before eviction.
Past-epoch refusal still means the required key is absent; it is no longer accepted catch-up behaviour.
Skipped-generation limits and hub pruning remain independent limits on readability.

Fetch failures, stalls, storage failures and exhausted capacity remain `pending-app-drain` and retry.
`appDrain()` exposes topic reasons, attempts, retry time and the last error even under a stronger lifecycle status.
`retryAppDelivery()` retries immediately. Initial readiness does not imply drain completion.
Only explicit host give-up can waive coverage. See [lanes and retention](./lanes-and-retention.md#retention-aware-catch-up).

## The cursor, and why the port has `frameEpoch`

The drain holds a **durable read position per topic** (`AppCursorStore`). Without one it re-reads a
topic from the hub's oldest retained frame on every restart — for a roster-stable group, that is its
entire history, every time — and it has no place to notice the retention floor passing it.

**The advance rule is the safety property: a cursor may only pass a frame that is DELIVERED or
DEAD.** It advances over the contiguous run of finished frames and stops dead at the first that is
not, because a position is a place in the _log_, and passing it passes everything before it. A frame
sealed _ahead_ of the walk is neither — it opens once the walk gets there — so the cursor waits
behind it. Passing it would drop it on the next restart, which is the loss the whole lane exists to
stop. A future claim stays retained even when the hub temporarily omits the commit that would
produce its epoch. A forged claim can hold the cursor until an operator calls `dropAppFrame`;
durable peers report that wait once through `onAppDeliveryStalled`.

That rule needs a distinction `unwrap` cannot make. It throws "not my epoch" and cannot say _which_:
sealed-ahead (opens later) and sealed-below (never opens again) are the same exception. So
`GroupCrypto.frameEpoch(bytes)` reads the epoch from the frame's own **cleartext**, pre-open — as
`readCommitHeader` is pre-apply. One line for a host, over `@kumiai/mls`'s `readMessageEpoch`.

**Trust boundary:** `frameEpoch` is the _publisher's_ word, carried in the clear and relayed by an
untrusted hub. It decides only what to try and what to pass — **never** what is authentic. `unwrap`
is the only authority on opening, and a frame claiming this epoch that will not open is treated as
any other frame that will not open.

## Durable log dispatch

A resolved log `dispatch` means durable acceptance into the required `AppOutbox`, not publication.
A rejected dispatch accepts nothing and publishes nothing.
`retentionOf` follows the procedure declaration. Only log events enter this queue.
The host supplies `appOutboxLimit`. Admission rejects lapsed senders with `SendNotAdmissibleError`.
Encoded plaintext above `MAX_APP_ENTRY_BYTES = 524,288` throws `AppEntryTooLargeError`.
Outstanding entries and unresolved reservations count towards the cap, which throws `AppOutboxFullError` rather than blocking.
Reservations preserve call order even when puts settle out of order.
The worker cannot pass an unresolved reservation or an earlier unresolved entry.

Log delivery is at least once across epoch changes and sender restarts, with per-sender order.
The peer retains each accepted event until it proves a publication readable by every member at that publication's epoch.
Removal, host outbox clearing or permanent disposal ends this promise without delivery, with host-visible outcomes.
Handlers must be completion-safe on retry: after partial failure, a duplicate must finish all remaining effects.
An upsert alone does not guarantee completion. No new envelope message ID suppresses duplicates.
The host's atomic `put` resolves only after durability and leaves no row on rejection.
`list` returns ascending sequence order. `remove` and `clear` are durable, and removing an unknown sequence is harmless.
Sequences identify outstanding entries and may recur after a drained queue restarts.
`lastAttempt` records preparation only, never acknowledged publication.

The outbox contains arbitrary event plaintext, potentially indefinitely during strand or lapse.
The host encrypts it at rest and clears it on group deletion or leave.
Row deletion does not establish physical erasure. The host chooses an erasure policy.

`HandleAccess.admission()` and `GroupMLS.sendAdmission()` publish one lock-free snapshot alongside `epoch()`.
They never acquire the handle lock or wait on read, mutate, replace or open.
The snapshot updates after mutate/open and after replace's adoption callback resolves.
Dispatch inside adoption reads the epoch being left and can await durable insertion without taking the lane.
The host's outbox put must not wait on that same adoption transaction.
Dispatch inside one's own renewal can still be refused by the old lapsed snapshot. The host dispatches after adoption.

The worker catches up, checks admission, seals, persists preparation, publishes, then probes the commit head.
Ciphertext epoch, admission epoch and the captured floor epoch must agree.
Only an acknowledged publication is eligible for certification.
A safe probe proves no commit head beyond its floor. A covered, complete walk begun after acknowledgement also certifies at that epoch.
A gap, strand or uncovered walk cannot certify. The worker holds and re-seals after a ratchet.
A fresh joiner with an uncovered floor rejoins only when an acknowledged entry remains at risk after a non-ratcheting walk.
Failures retain entries and retry with exponential backoff from one to sixty seconds.
A failed remove retries removal alone. Sustained commit pressure can delay delivery until a seal-to-probe interval has no intervening commit.

A commit removing the local member clears queued entries and reports `onAppOutboxCleared({ reason: 'removed', seqs })`.
A sender removed behind a retention gap cannot learn its removal or obtain GroupInfo from current members.
Its entries remain durable and unpublished, with strand and recovery-failure reports, until the host clears them or disposes the peer.
Lapse after enqueue holds entries until renewal or removal.
Every final frame passes the whole-frame guard. `FrameTooLargeError` keeps an outbox entry for host inspection, without publishing it.

## The rotation slot and recovery

`AnchorStore` holds `{ anchor, pending?: { epochBefore, epochAfter, rosterBefore, forced, advance } }` atomically.
One rotation record spans exactly one handle advance and is saved before that advance starts.
`advance` identifies its digest. A recovery records `PendingRecovery.epoch`, never its header epoch or the old handle's epoch plus one.
The next advance resolves the previous record while the target epoch's exporter secret remains available.
A landed record rotates on roster change or forced external rejoin and saves `{ anchor }`.
A known-unlanded refusal clears the record.
`MissingLedgerEntriesError` with port epoch equal to `epochBefore` also clears it, while the walk retains poison classification.
An ambiguous throw at `epochBefore` keeps the record. Only the same advance may retry it.
A throw after landing still resolves and repairs the anchor before another advance.

At startup, repair runs before replay, seed advances and delivery.
At `epochBefore`, no durable replacement landed, so startup drops the record.
At another epoch beyond the target, the secret is gone. The peer requires a confirmed forced rejoin instead of inventing a topic.
Minimal readiness installs control lanes and holds sealing, commits and walk advances until that recovery lands.
Ordinary peer-owned advances close the anchor crash gap. Hosts that advance outside the peer can still require coordinated recovery.

Recovery adopts only after a member confirms the published external commit.
The durable rejoin record in `ControlStore` retains the exact payload, candidate and request key.
Restored candidates re-check their source and confirmation; adoption co-commits the required
`AdoptionWrite` with MLS state. Binding, lapse and floor refusals invalidate the binding and retry
renewal within the same recovery attempt, under its original deadline.
A retention gap strands immediately as `retention-gap`, leaving the cursor and queued entries unchanged.
`renewal-required` and `refused` hold recovery until the host changes inputs and calls `recover()`.
A ratchet also clears renewal-required. `unconfirmed`, no-responder and deadline retry on backoff.
The [lifecycle contract](./mls-lifecycle.md#recovery-and-trust-residuals) defines bound signer gates and refused-binding handling.

## Revoke hold and peer ownership

An `OperationRequest` with `revokes: true`, submitted through `enqueue(request)` or `commit(request)`,
holds retained sends until the operation settles. `enqueue` resolves once its intent is durable;
`commit` also waits for its landed outcome in the current process.
No queued log frame is submitted during the hold, even if sealed or durably prepared earlier.
Before publishing the held operation, the peer waits for already submitted log publications to settle.
`ControlStore` retains `ControlSnapshot.operations`, including `revokes`, across restart. The peer recomputes the hold from all
unsettled operations before delivery starts; settling one revoke does not release another's hold.
Ephemeral and directed sends remain outside this hold.

One live `GroupPeer` owns the group's outbox, control store and anchor slot on one designated commit hub.
Other hubs are failover candidates. Shared stores across simultaneous peers can overwrite sequences and rotation records.
All log sends, commits, recovery and revoke runs use the owning peer.
A host switches ownership by calling `dispose()`, awaiting `drained()`, then constructing the replacement.
Calling `drained()` before disposal rejects. Disposal remains non-blocking with respect to host callbacks.

`drained()` waits for disposal teardown, protected delivery roots and already invoked host effects, including abandoned promises and returned callbacks.
New host calls after disposal reject synchronously. Parked hub receive/close work and runtime work do not hold the drain.
WARNING: never await `drained()` inside that peer's counted callback or port invocation, because it would wait on itself.

Acceptance effects must be recoverable from the current durable handle, including effects missed after a crash or rejected callback.
Operation replay alone cannot restore them once adoption settled the operation.
The host can persist a dirty mark with handle advances and reconcile effects from current state.
Transient lifecycle notices can be lost on crash or dispose, so hosts recover required state from stores at startup.
Durable app-drain abandonment notices instead replay until acknowledged.


## Durable commit cursor

`ControlStore.load()` returns `ControlSnapshot.cursor`, storing `{ position, epoch, stranded?, fork? }`.
The control store shares the host database with MLS state and the anchor slot.
`position` is null when no position is durable yet.
An adoption writes its cursor, applied row, outcomes and matching anchor landed mark through
`AdoptionWrite` in the same transaction as the new MLS state. State-free cursor changes use
atomic `ControlStore.apply(changes, mutationID)`; ambiguous writes resolve through `lastMutation()`.
Hosts must resolve ambiguous state saves before successful commit processing or adoption returns.
Clearing app outbox entries preserves the commit cursor. Group deletion requires settled control.
Startup seeds the commit walk only when the stored epoch equals `GroupMLS.readEpoch()`.
An epoch mismatch clears only the cursor and starts from the oldest retained frame: a position
paired with another MLS epoch cannot establish a covered range for the current handle.
This fallback does not reset operations, rejoin, outcomes, Welcome obligations or the anchor.
Welcome re-admission instead stops and drains the peer, then atomically installs joined state,
applies `readmissionChanges(snapshot)` and clears the anchor slot before starting a new peer.
A matching cursor lets undelivered entries resume without a recovery rejoin, costing at most one duplicate per entry.
A stranded peer keeps the durable position before the frame that stranded it and records `stranded: true`.
A restart at the same epoch then re-raises the strand and heals, including after a losing fork it had already stepped past.
Recovery request keys remain available for at least the configured recovery or ledger deadline, with a 120-second minimum.

A portable `HandlerCompletion` adapter owns idempotent durable completion and may maintain equivalent cursor proof internally.
Without registered prefix coverage, the lane advances only its volatile position after the supplied completion promise resolves.
It preserves the durable cursor, including for rowless dead frames. Restart therefore refetches that prefix and repeats refusal checks.
Canonical completion binds live ordered coverage and commits pending removal, poison pruning and eligible cursor advancement together.


## Completion proof, poison and lifecycle

`HandlerCompletion.key` binds every operation to the original group and incarnation.
Without ordered prefix proof, saved-ID removal preserves the durable cursor. This conservative policy costs refetch and refusal checks after restart.
IDs, topic positions and sparse hub pages alone cannot establish traversal coverage.
Independent adapters may use `bindAppCompletionCoverage(completion, source)` when they can supply equivalent ordered proof.
An unregistered structural adapter keeps its original identity and remains usable without that optional binding.

Canonical completion removes saved pending records and eligible poison with the cursor in one transaction.
Authenticated malformed plaintext persists poison after key consumption. Unauthenticated refusals consume no key and create no poison.
Poison remains until its occurrence is completed or an eligible proven prefix prunes it.
Completed later occurrences remain in live coverage until earlier pending or held occurrences settle.
Generation changes, moved cursors, incarnation changes, reset and unbinding invalidate captured proof before writes.
Rowless dead prefixes advance only through bound proof. Unknown-ID completion remains a no-op.

`complete(ids)` streams bounded prefixes. A failed suffix retains earlier committed progress, and retrying the original IDs is idempotent.
`transact(ids, callback)` preserves one atomic callback set or refuses it before effects when count/work bounds cannot accommodate it.
Separate callback transactions preserve protocol failure isolation.
Only log events use these durable boundaries. Ephemeral traffic and decrypt batches write no pending, cursor or outbox rows.

Self-removal commits the terminal flag and control changes before opened delivery drains.
The peer's `removalCommitted()` choke point blocks new private crypto calls, fetches and network continuations after that commitment. Private/network retry timers check the same terminal admission.
Live and restarted workers deliver already saved plaintext through both policies and await completion proof before transport clearing.
No decryption, fetch or publication is needed for this drain. Failure retains pending rows and delays clearing indefinitely.
The key-neutral registry `openedHandler({ key, completion, openedDeliveryContext })` resolver preserves exact-key delivery across groups and incarnations.
Every dispatcher path shares that delivery context. The optional ownership context separately diagnoses after-await root-store reentry.

## Delivery ownership and competing drains

Opened records follow `pending → dispatching → finishing → settled` under one generation-scoped owner shared by live and stored delivery.
Completion proof and cursor finishing are separate. A removed pending row can still owe finishing under its protocol claim.
Same-protocol successors wait until finishing settles. Other protocols remain independent.
Health joins reject current failures while background retries continue. Recovery requires a fresh join, and only final settlement resumes a failed record.
Diagnostic fingerprints deduplicate delivery-failed notices. Unknown-protocol and ciphertext causes remain distinct.

Terminal drains fence opening producers before sealing a scope that includes dormant saved rows.
Cached successful preparation does not cache a rejected health observation.
Portable teardown joins local completion roots. Registry teardown transfers durable finishing debt and revokes volatile captures before peer closure.
The first peer-owned teardown failure survives repeated calls, including undefined or null.
Registry-owned delivery health remains independently observable without rejecting a successful transfer.
No retry calls a closed peer facade. A never-settling protected root keeps teardown pending.

Bindings publish `generation`, `delivery`, matching completion, delegates and failure signal together.
Failed-generation replacement waits for old protected work and hydrates durable state before publishing fresh bindings to every pending facade.
Captured old facades refuse stale calls. Hosts reconstruct peers and adapters against fresh authority.
Deferred finishing waits on generation-bound revisions, with a registration-time recheck that prevents lost wakes.
Coverage publication and canonical cursor commits trigger automatic recovery without polling or host retry.

Drain handles own progress, retry state and checkpoint leases. Scheduling focus can move without retiring valid work.
Host detail falls back to the most recently selected unresolved or failed operation. Host skip captures that operation.
Control abandon and source give-up capture their respective candidate-slot operations.
General retry kicks reset and enqueue every live waiting operation. Early retry wakes rearm the remaining delay.
Actual replacement fences only the affected operation, preserving already submitted decisions and durable notice debt.
Give-up freezes scopes and frontiers before writing. Acknowledging a notice does not remove its exemption.
Fair scheduling still serializes host I/O across operations, one bounded turn at a time.

Observation-health changes invalidate completed/head proof, preserving monotonic traversed frontiers.
Revalidation reconstructs current heads rather than restarting traversal. Finite skips retain their original `after` frontier.
Capacity-paused intake permits staging known bytes, with separate request and retained-byte accounting shared across operations.
Ordinary commits require staging, not handler completion. Reversible preparation never calls terminal helpers.
Phase-2 source revocation synchronously latches `stopOpening()` before backend submission.
Full handoff and teardown follow proven outcome and ownership release, using captured source resources.
