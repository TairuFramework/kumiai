# Spec P U3: Retention-Aware App Drain — Design (rev 11, pivot)

Status: rev 11, for Codex design review round 11. §22 closes the round-9 findings (K1–K7) and overrides §21; §23 closes the round-10 findings (`u3-design-review-r10.md`, L1–L3) and overrides §22. **User-approved pivot (2026-11-13):** closing happens after the fence, so a refusal is a plain abort. §21 is authoritative. It withdraws the rebuild, rebind and converted-submission machinery of §17.1, §17.2, §18.1–§18.4, §19.1, §19.3–§19.5, §20.1–§20.5. Items §21 keeps from those sections are listed there. Rev 4 closed the round-3 findings (§16, tagged [T1]–[T8]). Rev 5 closes the round-4 findings (`u3-design-review-r4.md`; §17, tagged [C1], [C2], [I1]–[I4], [M1], [M2]). Precedence: §17 overrides §16, and §16 overrides the earlier sections. It amends spec P r30 as **r31**. It lands on `feat/spec-p-phase-2` before the phase 2 merge.

Inputs (all in `.superpowers/sdd/2026-11-13-spec-p-pre-merge/`):
- the probe, `u3-design-probe.md`;
- the round-1 review, `u3-design-review.md` (findings R1–R13);
- the round-2 review, `u3-design-review-r2.md` (findings S1–S11).

Each closure is tagged here.

User rulings, in `.superpowers/sdd/2026-11-10-spec-p-2-4-integration/decisions-for-review.md` (2026-11-13):
- a yielding walk that never drops;
- an automatic confirmed switch drains the source first;
- durable staging;
- only explicit host actions give up a backlog;
- **a full fence** (rejected: an admission cutoff).

Author calls are marked **(call)**.

## Intent

A peer catching up past its key retention must not lose app frames the hub still holds. Today `advanceHandle` (`rpc/src/peer.ts:2164`) and the post-walk kick (`:2910`) ratchet without waiting. Frames from evicted epochs are then refused `past-epoch` (`mls-rpc/src/registry/app-open.ts:167`) and marked done (`rpc/src/app-lane.ts:1447`) with no notice.

## Guarantee [R2, S2]

**Guarantee:** a transition that makes a source epoch unreadable is written only when every **relevant** retained-log app frame of that epoch is settled. That covers frames:
- fetched from the hub for this drain;
- held locally (hot buffer, ingress staging);
- pushed to the peer up to the moment the transition's commit write is issued.

A frame counts as **settled** when one of these holds:
- it is staged as durable plaintext;
- it is completed, a duplicate, or a saved pending or poison record;
- its invalid-frame processing has finished;
- its bytes are missing inside a hub-reported pruned gap.

A gap never settles ciphertext the peer still holds [S5].

**Fence (full, by ruling):**
- Ingress observes relevant frames synchronously (§4).
- Adoption carries a coverage token. The token is validated **synchronously in the same tick as issuing the commit write** (§5). Any relevant observation after the token was taken invalidates it, and adoption rolls back and yields again.

**The only remaining exposure** is a relevant frame pushed while an already-issued commit write is in flight. Causally it is concurrent with eviction: the same class as a frame first published after eviction. The wire has no "epoch closed" fence, so no design can close this exposure. It is stated, not hidden.

**Not covered:**
- frames the hub pruned (hub-retention loss, already reported);
- frames on the first fetch made without a cursor, whose earlier removals the hub can't report. The drain detail shows `prefix-unknown`.

**`past-epoch` keeps its low-level meaning** (the required epoch is absent). U3 stops the peer from causing it during catch-up.

**Relevance (call):** a topic is obligated only for protocols with at least one registered retained-log **handler**. Without one, rpc never delivers that protocol's retained-log frames (the adapters are built from `input.handlers`: `peer.ts:684`, `handlers.ts:183`), so there is nothing to lose.

"Commits inside retention never wait" applies to ordinary, non-destructive transitions only.

## 1. Durable staging is already mandatory where it matters [R7, S3]

Retained-log handlers already require `GroupCrypto.pending` at construction (`peer.ts:384-394`). Combined with the relevance rule, every obligated peer already has atomic durable pending storage:
- managed peers through `access.pending` (`registry-crypto.ts:112`, with the atomic open at `app-open.ts:279`);
- standalone peers through the standalone pending store (`mls-rpc/src/crypto.ts:153`, `:204`).

**The rev 2 in-memory listener staging is withdrawn.** It rested on a listener surface that doesn't exist. No configuration needs migrating. Ephemeral RPC, streams and signals never stage (r30 D3:570).

## 2. Admission on every adoption path [R1, R4, S1, S4]

There is one contract, the **admission context**, passed to every operation that can make epochs unreadable:

```ts
type EvictionReport = {
  key: GroupKey; lifecycleGeneration: number
  transition: string            // digest of the prospective commit or replacement
  path: 'received' | 'own' | 'replacement'
  fromEpoch: number; toEpoch: number
  removal: boolean
  evicted: Array<number>        // readable(before) \ readable(candidate); all readable on removal or replacement
}
type CoverageToken = { transition: string; key: GroupKey; lifecycleGeneration: number; version: number; observationHealth: number }
type AdmissionContext = {
  admit(report: EvictionReport): CoverageToken | null   // synchronous; null means refused
  validate(token: CoverageToken): boolean                // synchronous; same tick as issuing the commit write
}
```

"Readable" means the current epoch plus every key in `historicalReceiverData`, captured **before** processing.

**Rollback contract (replaces rev 2's "side-effect-free").** `GroupHandle.processMessage` installs the candidate and its projections before persistence, and restores everything if the persist callback throws (`mls/src/group-handle.ts:2488`, `:2514`). Consumed secrets are zeroed only after a successful persist (`ts-mls secretTree.js:107`, `:208`).

The persist hook therefore:
1. computes the report;
2. calls `admit`;
3. on refusal, throws the private sentinel `EvictionRefused(report)`.

After that:
- The sentinel unwinds through processing, the mutation and the persist step. The adapters catch it **outside** their fallback-save boundary (`mls-rpc/src/access.ts:204`, `registry/access.ts:903`), so nothing is saved, and convert it to the prerequisite result `{ applied: false, advanced: false, prerequisite: { kind: 'app-drain', report } }`.
- Candidate buffers are never zeroed on refusal, because some of them alias source secrets.
- The refusal leaves the stateVersion unchanged.

| Path | Site | Admission point | On refusal |
|---|---|---|---|
| Received, portable | `GroupMLS.processCommit` (`rpc/src/crypto.ts:635`) | persist hook | result variant above |
| Received, buffered | `prepareControlOccurrence` → `prepareCommit` (`control-prepare.ts:44`, `:263`) | persist hook | `consumed:false`, `prerequisite:'app-drain'`; tentative `anchor.pending` unwound; the `!applied → skip` branch (`:205`, `:305`) is **not** taken |
| Own, portable | `adopt()` (`peer.ts:4111`) | after receive-progress reconciliation (`group-handle.ts:1457`), before the adopt persist | the own journal, `commitOnce` slot, cursor and publication evidence are kept; adoption is retried after proof |
| Own, buffered | `consumeOwnOccurrence` (`control-prepare.ts:237`) through the adoption port (`control/types.ts:105`) | the same | `consumed:false`, `prerequisite:'app-drain'` |
| Replacement, portable | `pending.onAccepted` (`peer.ts:5199`, `:5433`) | before the install persist; report `path:'replacement'`, every epoch | the recovery stays accepted and pending; install is retried after proof with the same recovery identity |
| Replacement, registry | the confirmed switch (§9) | the source-drain phase before `beginRetirement` | §9 |

Removal detection is sound for received commits: referenced proposals resolve before `removedFromGroup` is produced, even when the epoch doesn't advance (`ts-mls clientState.js:398`, `processMessages.js:162`). An external replacement of our own DID is refused by policy before processing (`apply-commit.ts:115`).

Port contract: `processCommit`, the buffered prepare and adoption ports, and the own-adopt and replacement-install ports all gain the admission context and the prerequisite variant. An absent context admits everything, so doubles that never evict keep working. Real implementations must call it. Conformance (both families, real implementations and doubles, with and without an ownership context) checks:
- `admit` is called before persist on every path;
- a refusal leaves the state, stateVersion, journal and cursor unchanged;
- removal and sparse-history reports are exact;
- invalid commits never call it;
- `validate` runs in the write tick.

## 3. Obligations and anchor preservation [R5, S5, S7]

An obligation is keyed by `(key, lifecycleGeneration, transition, protocol, segmentAnchorEpoch, topicID)` and carries `evicted`. It covers relevant protocols (see Guarantee) crossed with every segment whose interval overlaps `evicted`:
- the current segment covers `[anchorEpoch, ∞)`;
- a departing segment covers `[anchorEpoch, departedAt)`;
- in doubt, the segment is included.

**Occurrences covered** [S5]: every relevant occurrence with an evicted epoch that is:
- in the hot buffer, or
- in ingress staging, or
- observed at ingress (§4), or
- fetched by the traversal (§6),

whatever its position relative to the frontier.

**Retention bound (call)** [S7]: the rpc peer validates at construction that the authoritative key retention is `≤ RETAINED_EPOCHS_MAX` (32) for **every** configuration, portable or registry. Otherwise it throws `TypeError('Key retention exceeds the departing-topic window')`. The registry already enforces this (`registry/validation.ts:23`); standalone MLS doesn't (`mls/src/group-context.ts:167`). With that bound in place:
- a segment's 32-epoch expiry (`app-lane.ts:668`) and the anchor truncation (`peer.ts:894`, `control-prepare.ts:183`) can't drop a segment that still has readable epochs;
- while an obligation is open the walk is yielded, so no capture runs.

A portable non-registry witness test covers this.

**Restart:** obligations, coverage and tokens are never persisted. They are rebuilt by re-reaching the transition. A staged plaintext counts only after any ambiguous open is resolved through D7 proof (r30 D7:907). Durable abandonment exemptions (§8) are consulted when rebuilding.

## 4. Ingress observation [S2]

The app lane registers a **synchronous** observer on the mux's raw ingress. It runs in the drain loop next to the existing synchronous listeners (`hub-mux.ts:747`), before any asynchronous work. It sees every app-topic message, pushed and fetched, before `note` or `wakeup` (`open-once.ts:64`, `peer-epoch.ts:223`).

For a message on an obligated topic, the observer:
1. reads the frame epoch synchronously from the envelope (`readMessageEpoch`);
2. if the epoch is in an open obligation's `evicted`, adds the occurrence to that obligation and increments the obligation set's `version`.

The observer never awaits, decrypts or acks. Fetch responses pass through the same observer before they are merged.

## 5. Coverage token and the commit fence [S2]

When coverage is proven (§6), `admit(report)` returns `CoverageToken { transition, key, lifecycleGeneration, version }`, using the obligation set's **current** `version`. Otherwise it returns `null`.

The adoption carries the token down to its persistence step. There, `validate(token)` runs **synchronously, immediately before the commit write is issued, with no `await` in between**:
- **Managed:** the registry access transaction validates before its final write (`registry/access.ts:1038`, `:1071`).
- **Portable:** the adoption persist callback validates before the store write.

The check fails when the version moved, meaning a relevant frame was observed since `admit`. The adoption then throws `EvictionRefused`, rolls back (§2) and yields. The coordinator settles the new occurrence and admission retries.

JS runs one tick at a time, so no ingress callback can run between `validate` and issuing the write. The only remaining exposure is the in-flight write (see Guarantee).

## 6. Traversal and delivery eligibility [R2, R6, S6, S11]

Each obligation topic has a **drain frontier**: its own cursor, starting at the durable delivery cursor.

An **attempt**:
1. The first fetch fixes `targetHead` from the response `head`.
2. The attempt walks `(frontier, targetHead]` page by page, under budgets:
   - **an evicted epoch:** stage it (an atomic durable open). It is settled when the write commits;
   - **completed, duplicate or saved:** settled (`app-open.ts:148`);
   - **invalid:** settled, through the existing processing;
   - **future or not evicted:** skipped, not buffered.
3. Every locally held relevant occurrence (§3) is settled the same way, by staging it from its local bytes.
4. A gap settles **only** the missing positions.

**Page validation** [S11]:
- A non-empty page must move forward. An **empty terminal page is valid**.
- A response `head` larger than `targetHead` is a legitimate later append: the attempt keeps its fixed target, and §4 catches the relevant appends.
- An inconsistent page fails the attempt with `fetch-failed`. That means a `head` that goes backwards, a repeated or backwards position, or a malformed page.
- Running out of a budget, a busy slot or a full buffer is a continuation, never completion.

**Delivery isolation** [S6]:
- The traversal never changes delivery `position`, `accepted`, `fetched` or completion coverage (`app-lane.ts:779`, `:818`).
- A staged record is **ineligible** for handlers until the delivery lane reaches its position through its own walk. Today's order guard checks only earlier ciphertext in the hot buffer (`app-lane.ts:965`, `:1060`); it gains a staged-record rule: deliver a staged record only once delivery `position` has proven the prefix before it.
- Future frames that were skipped are fetched again by the delivery lane from `fetched`, unchanged.

## 7. Coordinator, startup, retries [R3, R11]

One drain coordinator per peer, outside the commit queue and control ownership. A refused occurrence moves through these steps:
1. The control attempt returns the prerequisite and releases its scheduler turn and ordinary ownership. A D7 ambiguity keeps ownership until proof, and drain waits behind it.
2. The walk records `yielded(report)`, and `commitLaneCaughtUp` stays false. A yielded walk is incomplete and certifies nothing in D6 (r30 D6:871).
3. Attempts run as in §6:
   - fetches go directly through mux app slots, not `armAppPull` (`peer.ts:989`);
   - opens and staging are bounded D3/D8 turns;
   - the coordinator yields between attempts.
4. On proof, the walk is woken and the occurrence re-selected. `admit` returns a token (§5).

**Startup:** `ready` resolves when initialisation completes. The coordinator waits for an internal `initialised` latch, never `ready` (`peer.ts:783`, `:6405`).

**Retries:**
- backoff from 100 ms doubling to 15 s, with no upper limit, coalesced (a new policy; the existing app retry is unchanged);
- `retryAppDelivery()` or a reconnect retries at once.

**Request ceiling (residual):** the coordinator never bypasses the ceiling (`hub-mux.ts:912`). It reports `fetch-capacity` until a slot settles or the host repairs the transport.

## 8. Authority matrix [R11]

Authority is checked again at every fetch, stage and admit. Late results after closure are discarded.

| State | Fetch | Stage | Obligation | Status |
|---|---|---|---|---|
| Fork or safety hold (D1:130) | no | no | suspended | the safety state; the drain detail is kept |
| Hard control hold | no | no | suspended | the hold |
| Recovery in flight | yes | yes | kept | recovery pending |
| Revoke hold, restore quarantine or unreadable source | yes | **no** (D2:496) | kept, `source-unreadable` | `pending-app-drain` |
| Retirement started | — | — | must already be proven or abandoned (§10) | switching |
| Terminal removal committed | no | no | closed; staged plaintext kept | removed |

**(call)** An unreadable or quarantined source holds until an explicit give-up (§9), or until it becomes readable again.

## 9. Explicit give-up [R9, S10]

A give-up has two separate durable parts:
- **Decision**, `AppDrainExemption { id, key, lifecycleGeneration, transition, scope, cause, at }`. Here `scope` is either `{ kind: 'topics', topics: [{ protocol, topicID, after, targetHead | null }] }` or, for `drop-frame`, `{ kind: 'occurrence', topicID, position, frameID }`, which settles **only that occurrence**. `cause` is one of `'skip' | 'abandon' | 'manual-recovery' | 'successor' | 'drop-frame'`.
- **Owed notice**, `{ exemptionID, notified: boolean }`.

`onAppDrainAbandoned(exemption)` fires after the commit. It is at-least-once, idempotent by `id`, and replayed after a restart until `ackAppDrainAbandoned(id)` clears the **notice only**. A throwing callback is caught and reported.

**Lifetime:**
- The exemption is kept until its `transition` is adopted, which makes it irrevocable. It is then removed in the adoption transaction.
- It is consulted when obligations are rebuilt after a restart.
- It survives transport clearing.
- It is deleted together with its incarnation on retirement or deletion.

**Storage (call):** the exemption and the notice live in the incarnation's **app-frame store**, beside pending, poison and cursor rows, not in the control store. That puts `drop-frame`'s done-marking and its exemption in one existing transaction (`app-lane.ts:1740`). The control snapshot rebuild doesn't touch them (`control/store.ts:593`). Store conformance covers them in both families, real implementations and doubles.

**Entry points:**
- **`skipAppDrain(params?: { topics?: Array<string> })`.** With no topics, it covers every open obligation. An unknown or stale topic throws `TypeError`. With no open obligation it does nothing. A repeat is idempotent, and a partial skip leaves the rest pending.
- **`abandon()`** records `abandon` for every open obligation first. It runs on recovery-only peers and with empty control (`peer.ts:4746`), and never awaits `ready` or the walk.
- **`runManualRecovery` and successor** record the cause, fence and cancel the coordinator and any automatic switch attempt, and await neither `ready` nor the blocked worker (`registry-peer.ts:990`, `:1018`).
- **`dropAppFrame`** writes an occurrence-scoped exemption in its existing transaction.

Exemptions settle obligations. They never invent delivery or completion, and staged plaintext is still delivered.

## 10. Confirmed switching [R8, S8, S9]

**Phases:** `source-draining`, then `switching`, then done. While source-draining, `RegistryPeer.status()` projects `pending-app-drain`. `switching` is entered only after proof or an explicit give-up [S9].

**Live:**
- Before `beginRetirement` (`registry/retirement.ts:150`), the switch coordinator asks the live source peer, through the new `GroupPeer.drainSource(report): Promise<DrainOutcome>`, to settle a destructive obligation: every readable epoch, `path:'replacement'`.
- Meanwhile the source peer suspends **control** enqueue and adoption. Fetch, staging, settlement of owed publications and the opened-record dispatcher keep running.
- After proof, the coordinator re-reads the source progress and stateVersion, then calls `beginRetirement`.
- The confirmed-recovery identity and the switch mutation are reused across retry, rollback and restart.

**Cold (call, replaces rev 2's drain-only mode)** [S8]: no new peer mode. The coordinator starts the source peer **ordinarily**, through the host's `createPeer`, with `RegistryPeerOptions.suspendControl: true`. It is then exactly the live case:
- its dispatcher, publication settlement and retirement handoff are the existing live ones (`retirement.ts:110`, `:162`);
- no helper disposal comes before retirement;
- control suspension blocks new control enqueue and adoption, and with them the post-ready control work, while owed outbox settlement continues.

An unreadable or quarantined source can't start, so it goes to `source-unreadable` and waits for an explicit give-up. It is never opened through recovery authority.

**Readiness** [S9]: `RegistryPeer.ready` resolves when initialisation completes, independent of switch completion. The cold switch and its drain run after `ready`. Manual activation fences the automatic attempt and doesn't await it.

**Scope:** handler independence covers the key-drain phase only. The existing opened-record switch block still waits for handlers (r30 D2:514, D3:566).

## 11. Status [R10, S9]

There is one precedence function, extending 2.4b Task 5:

1. `disposed`.
2. The first terminal to be set: `failed`, `source-revoked`, or `receive-ended` (scoped to its build).
3. `spent-set-corrupt`.
4. A real `switch-blocked`.
5. `switching` (only after source-drain proof).
6. `not-member`.
7. `pending` (recovery).
8. `pending-app-drain`, including a `source-draining` switch.
9. `running`.

`appDrain(): PendingAppDrain | null` is a separate accessor on `GroupPeer` and `RegistryPeer`, so stronger statuses never hide the detail. While no peer is installed, the switch coordinator owns both. `GroupPeer.status()` is new: `{ kind: 'starting' | 'running' | 'disposed' | 'removed' } | PendingAppDrain`.

```ts
type PendingAppDrain = {
  kind: 'pending-app-drain'
  key: GroupKey; transition: string; path: 'received' | 'own' | 'replacement'
  fromEpoch: number; toEpoch: number; evicted: Array<number>
  topics: Array<{
    protocol: string; topicID: string; segmentAnchorEpoch: number | null
    after: string | null; targetHead: string | null
    reason: 'fetching' | 'fetch-failed' | 'fetch-stalled' | 'fetch-capacity' | 'opening' | 'storage-failed' | 'source-unreadable' | 'held' | 'prefix-unknown' | 'fence-retry' | 'observation-lost'
  }>
  attempts: number; nextRetryAt: number | null; lastError?: unknown
}
```

`segmentAnchorEpoch: null` means the anchor is unknown for in-doubt frames.

## 12. Crash seams

Every seam recovers by rebuilding:
- a crash after a staging write;
- mid-traversal;
- after yielding;
- between `validate` and the write completing (if the write landed, the transition is adopted; if not, it is re-reached);
- after an exemption commits and before its notice (replayed);
- during the cold source peer's drain (rerun).

Cursor and completion atomicity are unchanged (r30:2822).

## 13. r31 amendment

Replace r25's "Authenticated commit progress never awaits application delivery or a handler, and app work never runs on the peer's commit queue." with:

> Ordinary commit advancement never waits for handler completion. Before writing a transition that makes source epochs unreadable — ordinary retention eviction, own or received removal, or replacement — the peer settles that transition's retained-log app obligations (staged durable plaintext, completion, invalid-frame processing, or a reported pruned gap for missing bytes only) or holds a durable explicit exemption, and validates a coverage token synchronously as the commit write is issued; a relevant frame observed after admission aborts and retries the adoption. The drain coordinator and its network waits run outside the peer commit queue and outside selected control ownership and scheduler turns; bounded opening and completion operations keep D3/D8 rules. Existing destructive-lifecycle handler drains remain required.

Further edits:
- **r25 `past-epoch`:** the low-level meaning stays; U3 stops the peer from causing it during catch-up.
- **r25 departing topics:** key retention ≤ 32 is validated for every configuration.
- **D1:130:** obligations are suspended under holds.
- **D2:459 and :496:** reports, tokens and exemptions bind the exact key and generation; recovery authority never opens the source.
- **D2:514:** a source-draining phase comes before closure.
- **D3:562 and :570:** bounded turns; staging only for retained-log traffic with handlers.
- **D6:871:** a yielded walk certifies nothing.
- **D7:907:** an ambiguity proof keeps ownership.
- **D8:967 and :979:** the synchronous admit and validate; no control turn awaits drain.
- **Interfaces:**
  - `AdmissionContext`, `EvictionReport`, `CoverageToken`;
  - the prerequisite variants on the received, own and replacement ports;
  - `GroupPeer.status()`, `appDrain()`, `skipAppDrain()`, `ackAppDrainAbandoned()`, `onAppDrainAbandoned`, `drainSource()`;
  - `RegistryPeerOptions.suspendControl`;
  - the app-frame store's exemption and notice rows;
  - the construction-time retention validation.
- **Crash seams:** §12.
- **Conformance:** §14.

Rewrite `docs/reference/app-lane.md`'s returning-member subsection (`:45`–`:59`).

## 14. Tests and conformance

Each slice brings its own witnesses. The matrix:
- **Backlog:** a backlog across R+N commits is staged on every adoption path (received, own, replacement), on both control paths, with real MLS and the doubles, with and without an ownership context, across anchor rotations.
- **Boundary:** the yield lands exactly at e+R+1, for R ∈ {1, 2, 4, 32}. R = 33 throws at construction (portable witness).
- **Removal witness:** self-removal is the first transition and the threatened frame is at the current epoch.
- **Fence:**
  - a relevant push between `admit` and `validate` aborts and retries;
  - an irrelevant push (a future epoch or an unobligated protocol) doesn't abort;
  - a push after the write is issued is recorded as the stated exposure.
- **Rollback:** a refusal leaves the state, stateVersion, journal, slot, cursor and `anchor.pending` unchanged. The buffered `!applied → skip` branch is not taken. No fallback save runs.
- **Local ciphertext:** a buffered frame pruned on the hub is still staged from local bytes.
- **Delivery:** a staged record is not handled before its prefix. More than 1000 future frames sit before the old ones. A stalled handler with more than 1000 occurrences doesn't block the barrier.
- **Retrieval:** fetch failure or stall gives `pending-app-drain`, never a drop. Serving the frames resumes the walk without a push. An empty pruned window settles the obligation. A pruned prefix still drains its suffix. A no-cursor first fetch reports `prefix-unknown`.
- **Pages:** running out of a budget, busy slots and invalid pages are not completion. A valid empty terminal page counts. A growing `head` doesn't invalidate the attempt. The ceiling reports `fetch-capacity`.
- **Startup and holds:**
  - `ready` resolves while pending;
  - a hold suspends and then resumes;
  - an unreadable source reports `source-unreadable` and never opens.
- **Give-up:**
  - each of the five causes writes an exemption and a notice;
  - replay after restart;
  - ack clears only the notice;
  - the exemption is removed on adoption;
  - `drop-frame` settles only its own occurrence;
  - an unknown topic throws `TypeError`;
  - a partial skip leaves the rest pending.
- **Switching:**
  - live and cold switches drain the source before retirement;
  - status shows `pending-app-drain` while source-draining;
  - identity is kept across retry;
  - manual activation escapes without awaiting;
  - a cold switch whose only handlers come through `createPeer` completes retirement;
  - zero new control enqueues while control is suspended.
- **Crash seams:** §12.
- **Conformance:** the admission and prerequisite clauses on every port; the exemption rows.
- **Retire** `lag beyond retention leaves frames undelivered without a stall` (`rpc/test/commit-app-decoupling.test.ts:677`) as accepted behaviour, keeping its late-injection case. Keep the crypto-level refusal tests.

## 15. Plan split (provisional, with Codex's round-2 sizes)

| # | Slice | Size | Port change |
|---|---|---|---|
| 1 | r31 spec text | M | — |
| 2 | Received admission, rollback, no-save | L | yes |
| 3 | Own adoption and portable replacement admission | L | yes |
| 4 | Retention validation, obligation enumeration and local ciphertext | L | — |
| 5 | Ingress observation, coverage token and commit fence | L | yes (validate in persistence) |
| 6 | Independent traversal, page validation and delivery eligibility | L | — |
| 7 | Coordinator, startup, retries and capacity | L | — |
| 8 | Status and `appDrain()`, integrated with 2.4b Task 5 | M–L | — |
| 9 | Exemption rows, notice replay and lifecycle | L | yes (store) |
| 10 | Skip, abandon, manual, successor and drop integrations | L | — |
| 11 | `drainSource`, `suspendControl` and the live switch phase | L | yes |
| 12 | Cold switch through an ordinary source peer, and readiness | L | — |
| 13 | Remaining crash and conformance witnesses, and docs | L | — |

## Left to the builder

- Internal data structures.
- Sharing fetches between the coordinator and the delivery lane.
- The exact field names of the drain detail.

## 16. Rev 4 changes (these override earlier sections)

### 16.1 Persistence fence boundary [T2, T3]

**Where the exposure starts.** The permitted "write in flight" exposure starts at the **synchronous call that hands the final bytes to the storage provider's atomic commit**, after all asynchronous preparation. It does not start at transaction entry or at `writeState()`. A new synchronous hook runs at that point:

- **Managed.** The `GroupPersistence` and `GroupState` atomic write operations gain `fence?: () => void`. The provider calls it after its asynchronous preparation, in the same tick as its atomic commit (memory providers: `memory-group-persistence.ts:912`, `memory-group-state.ts:651`). A throw aborts the transaction with nothing written. The registry access transaction (`registry/access.ts:1071`, `:341`) passes `() => { if (!validate(token)) throw new EvictionRefused(report) }`. Provider conformance, in both families against the real stores and the doubles, checks that:
  - the fence is called exactly once;
  - it is called after every await;
  - a throw writes nothing.
- **Portable.** The host persist callback (`mls-rpc/src/access.ts:162`) receives `fence: () => void` in its context. The host contract: call it synchronously, immediately before issuing the atomic write. A throw means nothing must be written. The conformance helper checks that it is called before the store mutation.

**Two kinds of refusal:**
- **Tentative refusal:** the sentinel is thrown at `admit`, inside the persist hook. It rolls back through `processMessage` (§2).
- **Final refusal:** the fence fails inside the write.
  - **Managed:** the whole managed batch aborts. The isolated preparation is discarded and the handle restored from the persisted bytes (`registry/cold.ts:47`, `:68`). Prepared projections and notifications are dropped. The prerequisite returns through the outer command or batch boundary, not through `processMessage`, whose consumed secrets were already zeroed.
  - **Portable:** the persist throws, and the access layer rolls back as for any write failure. The `anchor.pending` that `advanceHandle` saved earlier, and its seal barrier (`peer.ts:2192`), are cleared as known-unlanded. Storage ambiguity, as opposed to a fence refusal, keeps the existing D7 handling.

"Nothing is saved" in §2 means nothing from **this transition**. The pre-saved `anchor.pending` is the one exception, and it is cleaned up as above.

### 16.2 Observation inventory [T2]

**New plumbing (not existing behaviour):**
1. The push observer is registered in the mux receive drain (`hub-mux.ts:747`).
2. A **fetch observer** is called in the app-fetch result path (`hub-mux.ts:949`, `:995`) before the result is returned to the app lane.
3. Both read the epoch through the synchronous `GroupCrypto.frameEpoch` (`rpc/src/crypto.ts:108`), which needs no key.

When an obligation is created, the inventory is snapshotted synchronously. It covers:
- the app hot buffer;
- queued ingress in open-once (`open-once.ts:64`);
- **unmatched mux deliveries** still claimed in the mux `pending` map (`hub-mux.ts:762`);
- pushed ciphertext that durable `note()` does not keep (`app-lane.ts:1235`). Those frames are re-fetched by the traversal, because their bytes are still on the hub or the gap reports them.

Witnesses:
- an arrival during the provider's asynchronous preparation is fenced;
- a frame that was queued locally and later pruned on the hub is staged from its local bytes.

### 16.3 Registry switch full fence [T1]

Observation and staging continue **through** retirement until the switch commits:
1. **Source-drain proof.** `admit(report)` returns `token`. Then `beginRetirement` runs. It freezes new handler dispatch and control, but **not** staging of obligated occurrences. Staging gains a retirement exemption, limited to drain staging (§8 matrix updated).
2. The token travels into the switch's own persistence boundary. The switch transaction (`switch.ts:887`, `:935`) passes the §16.1 `fence` to its atomic write.
3. **Arrivals** during retirement drainage, source rereads (`switch.ts:623`) or candidate restoration raise the obligation version. The coordinator keeps staging them.
4. **On a fence failure:**
   - abort the switch transaction and confirm the rollback (nothing written, source still active);
   - **reopen the source**: a new `abortRetirement(key)` restores open admission and dispatch under a fresh runtime authority;
   - settle the new occurrences;
   - retry with the **same** confirmed-recovery identity and switch mutation.

The retirement handler drains (`retirement.ts:110`) run again on retry and stay idempotent.

### 16.4 Delivery traversal proof [T4]

Eligibility no longer uses the completion `position` (`app-cursor.ts:7`).
- Each topic gets a volatile **delivery walk**: the highest position the delivery lane has *traversed* in order from its durable cursor. A position counts as traversed when it was fetched, found already completed, fell inside a reported gap, or was matched to a staged record.
- A staged record at `p` becomes eligible once the walk reaches `p`. The first staged record is therefore eligible as soon as the delivery fetch from the cursor reaches it.
- The completion `position` still advances only through completion.
- After a restart, the walk starts again at the durable cursor. Staged records are found through the saved-record lookup as the walk passes them.

**Expiry** [T4]: topic expiry (`app-lane.ts:639`) keeps a **staged-only segment** (its topic identity, its anchor, and an empty cursor) while any staged pending record for it is incomplete. The segment is expired once those complete.

**Removal or retirement handoff** [T4]:
- When fetching stops (terminal removal, retirement), the plaintext-only dispatcher (`app-lane.ts:1064`) delivers the remaining staged records **in position order**, without a walk.
- Ciphertext ahead of them can no longer be opened, so position order among the staged records is the strongest order available. This is a stated rule.
- The dispatcher is handed to retirement as in §10.

Witnesses:
- the first staged record is delivered;
- expiry happens before delivery;
- removal happens straight after staging.

### 16.5 Exemption operations and identity [T5]

**Identity:**
- An exemption is bound to `(key, transition)`, both of which are stable. `lifecycleGeneration` is removed from the durable rows.
- Each use is revalidated under fresh runtime authority: the current source binding's key must equal the row's key.

**Atomic operations (new, a port change):**
- The portable pending store (`mls-rpc/src/crypto.ts:153`) gains `abandon(params: { exemption: AppDrainExemption; drop?: { frameID: string; topicID: string; position: string } })`. It writes, in one atomic operation:
  - the exemption;
  - the owed notice row;
  - for `drop-frame`, the frame's done marker and its cursor coverage.
- The managed registry crypto gets the same, inside its app-frame transaction.
- `dropAppFrame` calls it **before** its in-memory mutation (`app-lane.ts:1740`).
- Store conformance runs in both families.

**Clearing:**
- Transport clearing (`memory-incarnation-stores.ts:635`) explicitly **keeps** the exemption and notice tables. A conformance clause covers this.
- The exemption is removed in the adopting transaction of its `transition`.

**Notice lifetime:** notice rows live at the **group-lifetime** level, not in the incarnation, so they survive retirement and switching until `ackAppDrainAbandoned(id)`. The exemption itself is deleted together with its incarnation.

**Scope beyond the target (call):**
- A topic exemption covers `(after, targetHead]` exactly.
- `targetHead: null` is resolved when the exemption commits, to the latest head observed (or `after` if none), and that value is recorded.
- Relevant frames observed later create a **new** obligation. The host is notified again and must give it up again explicitly. A give-up never covers frames it hasn't seen.

### 16.6 Retention capability [T6]

- **Port addition (call):** `GroupCrypto.keyRetention: number`, a readonly snapshot. Both adapters fill it **at adapter construction** from the authoritative MLS client configuration, not a host-supplied duplicate:
  - managed: the registry options validated at `registry/validation.ts:23`, the same value given to `restoreGroup`;
  - portable: `createGroupCrypto` reads it from the handle's client config when it is built.
- The rpc peer validates `keyRetention ≤ RETAINED_EPOCHS_MAX` before any effect, and throws the §3 `TypeError` otherwise.
- **Across replacements:** the adapter refuses to install a replacement whose retention differs (`TypeError`, nothing installed).
- Doubles must provide the value. This makes slice 4a a port change.

**Compatibility (call):** rejecting R > 32 is acceptable. All consumers are internal and there is no legacy compatibility (kumiai policy).

### 16.7 Cold source initialisation [T7]

- `RegistryPeerOptions.coldSource?: { confirmed: CapturedRejoinRecord }`. When it is set, the factory passes `recoveryOnly: false` (overriding the derivation at `registry-peer.ts:576`) together with `suspendControl: true`.
- With `suspendControl`, rpc initialisation **skips** the saved captured-rejoin early returns (`peer.ts:6387`, `:6444`). It keeps the confirmed record untouched, restores the source anchors and pending records, runs `buildEpoch`, and builds the app subscriptions.
- **Publication allowlist while `suspendControl`:**
  - **Allowed:** checkpoint publication (`peer.ts:3429`), and settlement of owed and certified outbox publications (the storage-only path at `registry.ts:799`).
  - **Forbidden:** new control enqueue, build and adoption; Welcome delivery; recovery requests and replies; automatic rotation; new app publication.
  - Witnesses: zero-count assertions per forbidden effect.
- The current-incarnation factory is used as is (`registry-peer.ts:172`, `:547`), because the source stays active until retirement.

### 16.8 Admission callback transport [T8]

Admission and fence callbacks never enter persisted command data. They travel in the source executor's per-call **context** (`registry/source-control-commands.ts:109`), which is not copied by `copyStoredValue` (`persistence-codec.ts:72`). Commands carry only the serialisable `EvictionReport` and token.

### 16.9 Revised slices

| # | Slice | Size | Port change |
|---|---|---|---|
| 1 | r31 spec text | M | — |
| 2 | Received admission and tentative rollback | L | yes |
| 3 | Own and portable replacement admission | L | yes |
| 4a | `keyRetention` capability and construction validation | M | yes |
| 4b | Obligation enumeration and the inventory snapshot | L | — |
| 5a | Push and fetch observers | M | — |
| 5b | Persistence `fence` boundary and final refusal (managed and portable) | L | yes |
| 6a | Bounded drain traversal and page validation | L | — |
| 6b | Delivery traversal proof, staged-only segments, removal handoff | L | — |
| 7 | Coordinator, startup, retries | L | — |
| 8 | Status and `appDrain()` | M–L | — |
| 9a | Exemption rows, atomic `abandon` op, clearing, identity | L | yes |
| 9b | Skip, abandon, manual, successor and drop integrations, plus notices | L | — |
| 10a | `drainSource`, `suspendControl`, `coldSource` plumbing and allowlist | L | yes |
| 10b | Live switch phase, the fence through retirement, `abortRetirement` | L | yes |
| 11 | Cold switch | L | — |
| 12 | Leftover matrix gaps and docs | M | — |

Each slice brings its own witnesses.

## 17. Rev 5 changes (these override §16 and the earlier sections)

### 17.1 Destructive final refusal: rebuild, don't reopen [C1]

§16.3's reopening of a retired source (`abortRetirement` together with a staging exemption during retirement) is **withdrawn**. The code makes retirement and closing irreversible for the runtime:
- the app-lane handoff (`app-lane.ts:1786`);
- the teardown hooks that dispose the source peer (`retirement.ts:110`, `registry-peer.ts:534`);
- closing preparation revoking the binding (`closing-preparation.ts:287`), which latches `sourceRevocation` in the peer (`peer.ts:1346`, `:3834`).

The single rule for every **destructive** transition (received self-removal, own removal, confirmed switch):

1. **Observation survives closure.** The raw push observer runs on each iterator result **before** the mux awaits `networkAllowed()` (`hub-mux.ts:710`). The fetch observer runs on fulfilment of the underlying response, before any cancellation race (§17.6). Both read only `frameEpoch` and need no authority. They stay attached until the build's mux is disposed, which happens **after** the write's outcome is known (step 4).
2. **The fence runs at the transaction submission hook** (§17.6). It is the last point before the bytes are submitted.
3. **On a proven, known-unlanded fence refusal** (the fence threw, so nothing was submitted):
   - The registry records `destructive-refused(key, transition)`. It is volatile.
   - The old runtime stays closed, and all its permits stay revoked.
   - The registry **reopens source admission under fresh authority**: a new lifecycle generation, with source state read from the persisted bytes. This is legitimate because the persisted source is unchanged and still current.
   - The RegistryPeer then **rebuilds a fresh build** through the §16.7 cold-source path (`coldSource` together with `suspendControl`, through `createPeer`), using fresh MLS, crypto and wire capabilities from that admission.
   - The new build reaches the transition again, drains (the obligation now includes the late arrival) and retries (§17.2).
4. **Ordering after the commit.** The mux and observer are disposed only once the outcome is known: committed, refused or ambiguous. An ambiguous outcome keeps the existing D7 handling, with no rebuild until proof.
5. **Status.** A revocation caused by a refused destructive transition is classified `closing-refused`. It is **not** a terminal `source-revoked`. It is scoped to its build, just as `receive-ended` is (2.4b Task 5), so the rebuilt build's `pending-app-drain` shows. Genuine revocation (`onSourceRevoked`, an external cause) stays terminal.
6. **Teardown hooks** may already have run (switch). The rebuild doesn't depend on them: it builds a fresh peer from scratch.

Witnesses:
- final-fence refusal on received self-removal: rebuild, drain, retry, adopt;
- final-fence refusal during a live switch after teardown;
- an old permit used after the rebuild is rejected;
- status shows `pending-app-drain`, not `source-revoked`.

### 17.2 Retry identity: stable recovery identity, fresh attempt identity [C2]

- **Stable:** the confirmed-recovery identity (`authorisationID` and the request) and the transition's semantic identity (the commit digest, or the replacement target).
- **Per attempt:** the closing `mutationID` and its frozen expectations, meaning the guards and the domain and value digests (`closing-preparation.ts:218`, `:234`; switch guards `switch.ts:317`).
- After a **proven, known-unlanded fence refusal only**:
  - the old closing expectation for `(groupID, mutationID)` is discarded, which is safe because nothing was submitted;
  - the next attempt derives `mutationID = H(stableIdentity, attempt)` and refreezes every guard and digest from **fresh** reads;
  - all source and acceptance guards are revalidated;
  - the deterministic retirement inputs are recomputed.
- **Ordinary failures and ambiguous outcomes keep today's restrictions,** including `registry-switch-write.test.ts:922` (a retry after a source version change is rejected).
- Witnesses:
  - a refreeze after a fence refusal succeeds even though staging changed the source version;
  - an ordinary retry after a version change is still rejected.

### 17.3 Self-contained notices [I1]

- The group-lifetime notice row stores the **full immutable payload**: a copy of the exemption (scope, cause, key, transition, at) and its `id`.
- It is written atomically in the same `abandon` operation (§16.5).
- New group-level operations, available after switching or deletion of the incarnation:
  - `listAppDrainNotices(groupID)`;
  - `ackAppDrainNotice(groupID, id)`.
- Replay reads only the notice rows.
- Crash witness: adoption deletes the exemption, then a crash before notification or ack; the notice is still replayed with its full payload.

### 17.4 Staged-only segments keep traversal eligibility (call; no ordering relaxation) [I2]

**Policy (call):** expiry does **not** relax the order. Only terminal removal and retirement use plaintext-only ordering.

- A staged-only segment keeps a **bounded delivery traversal**. App pull enumeration is `activeAnchors() ∪ stagedOnlySegments()` (`app-lane.ts:666`, `:720`). Its traversal runs from its durable cursor, exactly as in §16.4.
- **Restart.** Staged-only segments are rebuilt from the saved pending records' `(incarnation, anchorEpoch, topicID)`, which every pending record must carry. If a field is missing today, the store is extended. They are rebuilt together with their durable cursors, independently of the truncated departing list. Records missing from fetched pages because of pruning become eligible once the walk passes their position through a reported gap.
- **Order is segment-first:** `(incarnation, anchorEpoch, position)`, as in P:527 and `app-lane.ts:956`. A later segment's staged record is eligible only once every **older** segment's walk has traversed past all its staged records.
- **Terminal handoff:** plaintext-only delivery in `(anchorEpoch, position)` order.
- The completion cursor is unchanged.
- Witnesses:
  - an expired segment's staged record waits for its walk;
  - a later segment waits for an older one;
  - restart after truncation;
  - a pruned record delivered after a gap.

### 17.5 Unknown extent needs explicit authority (call) [I3]

- `skipAppDrain(params?: { topics?: Array<string>; unknownExtent?: true })`.
- If any targeted obligation has `targetHead: null`, or the topic inventory can't be built (an unreadable cold source), the call **rejects with `AppDrainUnknownExtentError`** unless `unknownExtent: true` is passed.
- With `unknownExtent: true`, the scope recorded is:
  - `{ kind: 'unbounded', topicID, after }` per topic, or
  - `{ kind: 'source', key }` when there is no inventory.

  It authorises giving up **every frame of the evicted epochs** on that topic or source, **for this transition only**. It is reported as abandoned with unknown extent, never as delivered.
- `abandon()`, manual recovery and successor imply `unknownExtent`, because they are already whole-source give-ups by nature.
- Finite skips behave as §16.5 describes.

### 17.6 Submission hook and fetch fulfilment [M1]

- **Transactions.** `GroupTransaction` gains `onSubmit(hook: () => void)`. The backend calls every registered hook **synchronously after the transaction callback has resolved and immediately before submitting** (memory: `memory-transaction.ts:424` → `:460`).
  - A throwing hook aborts the transaction with nothing written.
  - Participating (nested) transactions register on the root.
  - The registry access path (`registry/access.ts:1071`), the switch write (`switch.ts:935`) and the closing write register the fence through `onSubmit`. They don't use `writeState`.
  - Provider conformance (both families, real implementations and doubles) injects arrivals during effects, accounting and outcome preparation, and also during sealing.
- **Portable.** The host persist callback contract gains `fence` as in §16.1.
- **Fetch.** The observer runs where the underlying app-fetch response is fulfilled (`hub-mux.ts:949`), including responses that arrive after the caller cancelled.

### 17.7 Retention snapshot on access [I4]

- `HandleAccess.keyRetention: number` (portable) and the managed access equivalent are captured **at access construction**:
  - `simpleHandleAccess` captures it from its synchronous handle source;
  - managed access captures the normalised registry configuration value used for `restoreGroup`.
- `createGroupCrypto` and the managed crypto copy it into `GroupCrypto.keyRetention` (§16.6).
- Custom access adapters and doubles must provide it. This is a port change.
- The replacement check of §16.6 still applies.

### 17.8 Callback side channel [M2]

The `BuildConfiguration` WeakMap side channel (`source-control-commands.ts:213`, `:308`; `source-executor.ts:345`) is the pattern. A new `AdmissionConfiguration` WeakMap is keyed by request object and carries `{ admit, validate, observeVersion }`. It is set on the control, buffered-prepare and recovery-switch requests. Callbacks never enter command data or frozen prepared values.

### 17.9 Slice adjustments

| Slice | Change |
|---|---|
| 4a | Retention snapshot on both access contracts, then crypto, then replacement check |
| 5a | Inventory access (open-once queue, mux pending) and the observer at fetch fulfilment |
| 5b-i | `onSubmit` transaction hook plumbing and provider conformance |
| 5b-ii | Final refusal for non-destructive paths (batch discard, portable anchor cleanup) |
| 5b-iii | Destructive final refusal: fresh admission, rebuild, `closing-refused` status (§17.1) |
| 5c | Attempt-identity refreeze (§17.2) |
| 6b-i | Ordinary traversal eligibility, segment-first |
| 6b-ii | Staged-only segments, restart rebuild, terminal handoff |
| 9a | Exemptions, self-contained group-level notices, atomic `abandon`, list and ack ops |
| 9b | Entry points, including `unknownExtent` |
| 10b | Live switch phase on top of §17.1 and §17.2 (`abortRetirement` dropped) |
| 11 | Cold switch, after 10b, with every allowlist counter |

## 18. Rev 6 changes (these override §17 and the earlier sections)

### 18.1 Observation lease: continuous, fail-closed [F1]

- **Reading is decoupled from dispatch.**
  - The mux drain reads the receive iterator **continuously** into a bounded **ingress holding queue** of 1024 messages, and observes each message as it is read.
  - Only *dispatch* out of the queue waits on `networkAllowed()` (`hub-mux.ts:700`, `:710`).
  - When the queue is full, reading pauses (backpressure). Unacked pushes stay redeliverable on the hub.
- **Fail-closed.**
  - Each admission records an **observation lease** that names the live reader.
  - `validate(token)` also fails, as `observation-blind`, if since `admit` the lease was paused by backpressure, broken by a receive-lane end, or released.
  - So any frame the peer couldn't see refuses the write.
  - Witnesses:
    - an irrelevant then a relevant arrival during closure;
    - several arrivals;
    - a full queue blinds the lease and refuses the write.
- **Lifetime.** The lease, the reader and the queue belong to the **drain owner** (§18.2), not to the peer.
  - Peer disposal and the retirement hooks (`registry-peer.ts:474`, `:534`; `peer.ts:6832`) dispose the peer's dispatch and its app lane, but never await the lease.
  - The drain owner releases the lease after the write outcome. No cycle remains.

### 18.2 Drain owner outside the build [F2]

- **Registry peers.** Each `RegistryPeer` creates one **drain owner** per source `key`. It outlives builds and holds:
  - the obligations;
  - the occurrence inventory, **including ciphertext bytes** for relevant occurrences (hot-buffer copies, the open-once queue, unmatched mux deliveries, and late fetch fulfilments, including those whose fetch was cancelled);
  - the observation lease (§18.1).
- **Builds attach to it.**
  - Disposing a build (`hub-mux.ts:1051`, `peer.ts:6763`) first **transfers** the relevant occurrence identities and bytes into the owner. Only then does it release its own inventory.
  - A fresh build's coordinator stages from the owner's bytes before relying on the hub.
- **Memory.** It is bounded by the obligation: only evicted-epoch occurrences of obligated topics are held.
  - Above 4096 occurrences or 16 MiB, reading pauses and the lease blinds (§18.1).
  - The result is refusal, never loss. The excess stays on the hub, either redeliverable or inside the log.
- **Portable peers** have no rebuild. The peer itself is the owner, because a portable final refusal never closes the runtime (§16.1).
- **Witness:** push, then refusal, then the hub prunes, then rebuild, then the frame is staged from the preserved bytes.

### 18.3 Removal retry and closing provenance [F3]

- **Removal retry.** A rebuild after a refused **removal** (received or own) is an **ordinary build**, with no `coldSource` and no `suspendControl`.
  - The commit occurrence stays unconsumed, because its cursor was never advanced.
  - An own removal keeps its own journal entry and `commitOnce` slot.
  - The new build walks, re-selects the same occurrence, re-admits, drains, and **adopts normally**.
  - `coldSource` remains only for confirmed-switch drainage.
- **Closing provenance.**
  - Before closing preparation revokes the binding (`closing-preparation.ts:287`), it registers `closingIntent{ key, transition, attempt }` with the RegistryPeer.
  - The revocation travels the existing chain (`source-executor.ts:693` → `peer.ts:1346` → `registry-peer.ts:590`) carrying `cause: { closing: attempt }`.
  - `RegistryPeer` treats a revocation that matches the intent as the **provisional** status `closing`. It is non-terminal and ranks with `switching`.
  - Classification of the outcome:
    - committed: the existing terminal or retired outcome;
    - fence-refused: rebuild (`pending-app-drain` shows);
    - ambiguous: D7 proof.
  - A revocation **without** a matching intent, or with a different cause, stays terminal `source-revoked`, even while a closing is in flight.
  - The 2.4b first-terminal rule is amended: `closing` is never terminal.

### 18.4 Durable attempt identity [F4]

- **The persisted recovery record keeps one current `switchMutationID`.** After a proven fence refusal, a **guarded durable rebind** runs.
- **Marker.** Immediately after the refusal, and **before any new staging write**, one fresh transaction writes `switchAttemptRefused{ recoveryID, mutationID }`.
  - The refusal threw before submission, so the old ID is known not to have landed.
  - This ordering keeps the source unchanged until the marker exists.
- **Rebind.** `assignSwitchMutation` (`recovery-coordinator.ts:558`) accepts a replacement only if the current ID carries a `switchAttemptRefused` marker. It then writes `switchMutationID = H(recoveryID, attempt+1)` and clears the marker atomically.
  - The write factory, the conversion and switch processing (`switch-write.ts:40`, `:68`; `switch.ts:509`, `:741`) keep their equality checks, now against the rebound ID.
  - The adopted record carries the final bound ID.
- **Restart.**
  - Crash between the refusal and the marker: the source is unchanged, because staging hadn't started. Resolving the old ID (`recovery-coordinator.ts:613`) finds it unlanded, and a retry with the old ID succeeds under the existing guards.
  - Crash after the marker: the rebind runs on resume.
- **Ordinary or ambiguous failures** write no marker, so a retry after the source moved is still rejected (`registry-switch-write.test.ts:922`).
- **Removal closings** use the same marker and rebind on the closing `mutationID` (§17.2).

### 18.5 Older-segment delivery frontier [F5]

- **Rule.** A later segment's records are dispatched only when **every older segment** has an **eligibility frontier**: a fixed head validated by a fetch, walked completely, with every sealed occurrence up to it staged or settled. Handler completion may lag.
  - This includes still-readable, unstaged ciphertext, such as `p20` in the round-5 example, which must be **staged** before a later segment dispatches.
- **Invalidation (call).** Older-segment work observed later (a push or a fetch at or below a frontier that isn't yet settled) withdraws the eligibility of later segments until it is staged or settled. Already-dispatched records aren't recalled.
- This is the segment-level twin of the §5 fence, applied to ordering instead of eviction.
- **Witness:** the delayed-`p20` example. `q5` waits until `p20` is staged.

### 18.6 Admission propagation [F6]

- **Copies.** `transferAdmission(from, to)` copies the WeakMap entry wherever a wrapper builds a new request object (`mls.ts:1246`, `registry-group-mls.ts:438`).
- **Context.** Executor dispatch passes an explicit non-serialised `execution: { admission }` argument into the control-batch and `switchOwned` entry paths (`source-executor.ts:403`, `:420`).
- **Fail-closed.** In managed real implementations, a request reaching an evicting persist **without** admission configuration throws `AdmissionMissingError`. Absent means "admit everything" only for doubles and portable configurations without obligations.
- **Witness:** a refusal callback propagates through every wrapper.

### 18.7 Coordinator-owned skip [m7]

`RegistryPeer.skipAppDrain(params)` delegates to the installed peer, or to the drain owner when no peer exists (cold, unreadable or rebuilding). It has the same semantics as §17.5.

### 18.8 Further corrections from the round-5 premise checks

- Root submission hooks run before **every** submission branch, including ambiguous outcomes (`memory-transaction.ts:424` before `:434`).
- Own admission must follow reconciliation at `access.ts:161`; today the adoption factory runs earlier, at `:148`, and that is moved.
- Exemption deletion joins the adoption transaction, portable included.
- `PendingAppFrame.frame` already carries the key, `topicID` and segment (`crypto.ts:159`, `:273`), so no store extension is needed for §17.4.

### 18.9 Slice order (rev 6)

| # | Slice | Port change |
|---|---|---|
| 1 | r31 text | — |
| 2 | Admission plumbing: WeakMap transfer, execution context, fail-closed | — |
| 3 | Received admission and tentative rollback | yes |
| 4 | Own and replacement admission (reconciliation reordered) | yes |
| 5 | Retention snapshot on access and crypto | yes |
| 6 | Drain owner, observation lease and holding queue, inventory, fetch-fulfilment routing | — |
| 7 | `onSubmit` hooks on root and participants, provider conformance | yes |
| 8 | Final refusal, non-destructive | — |
| 9 | Obligation enumeration | — |
| 10 | Bounded traversal and page validation | — |
| 11 | Delivery walk and older-segment frontier | — |
| 12 | Staged-only segments, restart, terminal handoff | — |
| 13 | Coordinator, startup, retries | — |
| 14 | Status (`closing`, `pending-app-drain`, `appDrain()`) | — |
| 15 | Exemptions, group notices, atomic `abandon`, list and ack | yes |
| 16 | Entry points, `unknownExtent`, `RegistryPeer.skipAppDrain` | — |
| 17 | `suspendControl` and `coldSource` plumbing, allowlist | yes |
| 18 | Closing provenance, destructive refusal, inventory transfer, removal rebuild | — |
| 19 | Durable attempt marker and rebind | yes |
| 20 | Live switch phase | — |
| 21 | Cold switch | — |
| 22 | Remaining matrix and docs | — |

## 19. Rev 7 changes (these override §18 and the earlier sections)

### 19.1 Owner-local decoder [G1]

- The drain owner decodes epochs with `readMessageEpoch` from `@kumiai/mls` (`group-info.ts:28`). It is synchronous, total and key-free, and is called directly. It does **not** go through `GroupCrypto.frameEpoch` and the peer host boundary (`host-boundary.ts:85`, `:241`), which closes on disposal.
- Any observation failure blinds the lease synchronously, so `validate` fails: a decoder throw, an `undefined` epoch on an obligated topic, or an exception in the observer itself.
- Witnesses:
  - a relevant arrival after source-peer disposal and before switch submission is fenced;
  - a decoder failure blinds the lease.

### 19.2 Capacity reservation, never discard [G2]

- **Retention rule.** Relevant bytes already received are **always** kept by the owner, whatever the budget. That covers observed fetch batches, the push queue and disposal transfers. Disposal and cancellation never discard them.
- **Throttling** happens before bytes arrive. While any obligation is open, **every** app fetch on the source (drain and delivery) reserves budget first: `limit = clamp(floor(remaining / MAX_FRAME_BYTES), 1, 100)` (`frame-size.ts:10`). With no budget left, the fetch doesn't start: `fetch-capacity`, and the lease blinds.
- **Bounded overshoot:** one maximum frame per in-flight request (at most the 4 mux app slots) plus the 1024-entry push queue. The 16 MiB figure is the soft budget for starting fetches, not a cap on retention.
- **Witness:** an over-budget fetch, then refusal, then the hub prunes, then rebuild; every relevant byte is still staged.

### 19.3 Retained control capsule [G3]

- When a **destructive** transition is selected, the owner keeps a **control capsule**: `{ payload, topicID, position, commitDigest, payloadDigest, coverage evidence }`.
- The rebuilt build **replays the capsule** to select that occurrence, after revalidating it under fresh authority (digests match, and it still applies at the current epoch and branch). It doesn't rely on refetching the commit log.
- The own journal and the slot are kept as in §18.3.
- **Restart (call):** the capsule is volatile.
  - After a crash, the walk refetches the commit log.
  - If the commit log was pruned past the occurrence, that is a **commit-lane retention gap**, handled by the existing D1 behind/gap and recovery rules. It is not app-frame loss.
  - This is stated as a residual of commit-log retention.
- **Witness:** removal selected, then final refusal, then the commit log is pruned, then rebuild replays the capsule and adopts.

### 19.4 Authoritative lifecycle causes [G4]

- The source executor keeps an **append-only cause list per key**, at registry level. It is not tied to the binding cell and is never cleared by `close()` (`source-executor.ts:260`, `:319`, `:636`).
- Every revocation appends `{ cause: 'closing', attempt } | { cause: 'external', reason }`, including revocations after the first, and including those that arrive after the cell's key was cleared or after build disposal.
- The drain owner subscribes to that list. It isn't the one-shot wire listener.
- **Outcome classification** reads the full list. Any `external` cause means terminal `source-revoked` and **no rebuild**, whatever the closing classification. `closing` stays provisional only while every cause is `closing` for the current attempt.
- Witnesses:
  - expected closing, then an external revocation, then fence refusal: terminal, no rebuild;
  - the same with an ambiguous outcome: terminal after D7 proof, no rebuild.

### 19.5 Self-recording refusal in the same submission [G5]

The separate marker transaction of §18.4 is **withdrawn**.

- **Converted submission.** The `onSubmit` hook (§17.6) may return `{ replace: Array<Write> }`. When the fence fails on a destructive attempt, the hook **replaces the transaction's write set** with exactly one write:
  - for a switch: `switchAttemptRefused{ recoveryID, mutationID }`;
  - for a removal: `closingAttemptRefused{ groupID, mutationID }`.

  The provider submits that write atomically instead of the original writes. The refusal is therefore durable in the **same** submission, with no fresh transaction and no ownership gap, so no queued mutation can come in between.
- **A non-destructive refusal** is still a plain abort (`replace: []`).
- **Rebind.** `assignSwitchMutation` (`recovery-coordinator.ts:558`) and the closing preparation (`closing-preparation.ts:218`) accept a new attempt ID only when the current ID has its `…AttemptRefused` row. The new ID is `H(stableID, attempt+1)`. The row is cleared atomically with the rebind. Every guard is re-frozen from fresh reads.
- **Crash before submission:** nothing is written, and resolving the attempt follows the existing rules. If guards moved because of other mutations, the ordinary rejection stays (`registry-switch-write.test.ts:922`). That is today's behaviour, not a regression U3 introduces.
- **Provider contract:** replacement is supported by every provider, including participating transactions, where the root's set is replaced. Conformance runs in both families.
- **Witnesses:**
  - refusal with an intervening control ack queued, then rebind succeeds;
  - a crash after the converted submission is followed by a rebind on resume;
  - a removal refusal writes `closingAttemptRefused`.

### 19.6 Eligibility withdrawal, including newer work [G6]

- **Any** newly observed unsettled occurrence in an older segment, **at any position**, withdraws eligibility for every undispatched record of later segments. A new validated head then renews that segment's frontier, and the new work is staged or settled before eligibility returns.
- Eligibility carries a version. **Dispatch admission rechecks it synchronously.**
- Records already dispatched aren't recalled.
- Per-protocol handler serialisation and completion ordering are unchanged (`app-lane.ts:1060`, P:527).
- **Witness:** A has been proven through `p20`, then `p30` is observed, so B/`q5` waits for `p30` to be staged.

### 19.7 Own adoption in two stages [G7]

- **Stage 1**, unchanged: the adoption factory produces `write.expected.journal` (`access.ts:148`), and reconciliation runs (`:157`, `:161`).
- **Stage 2**, new: a separate admission step runs **after** reconciliation, on the reconciled candidate, before the persist. The factory isn't moved.

### 19.8 Slice deltas

| Slice | Change |
|---|---|
| 6 | Owner decoder, capacity reservation on every app fetch, control capsule |
| 7 | `onSubmit` returns `{ replace }`; provider conformance for converted submissions |
| 18 | Cause list subscription; capsule replay |
| 19 | Converted-submission refusal rows and rebind (replaces the marker transaction) |
| 11 | Withdrawal at any position, plus the dispatch-admission version check |
| 4 | Two-stage own admission |

## 20. Rev 8 changes (these override §19 and the earlier sections)

### 20.1 Tagged submission outcome [H1]

The `onSubmit` hook contract becomes:

```ts
type SubmitDecision = { kind: 'proceed' } | { kind: 'refuse'; alternative: PreparedWrites } // a throw is a genuine abort
type SubmissionOutcome<T> =
  | { kind: 'adopted'; value: T }
  | { kind: 'refused-durable'; refusal: RefusalRecord }
  | { kind: 'aborted'; error: unknown }
```

**The alternative is prepared in advance.**
- During asynchronous preparation, before the final hook, every destructive attempt also prepares its **sealed alternative write set**: the refusal row, plus a group-owner marker update that records `{ mutationID, outcome: 'refused' }`.
- The synchronous hook only selects one of the two prepared sets. `{ replace: [] }` doesn't exist; an abort is a throw.

**Root-wide behaviour.**
- The decision applies to the **root** transaction. If any hook returns `refuse`, the whole root submits the alternative, including the writes of participating transactions.
- With several hooks, the first `refuse` wins. A later `refuse` is ignored, and a throw aborts everything.

**Hooks on `refused-durable`.**
- Original *rollback* hooks run: prepared projections and observations of the original candidate are discarded (`memory-group-persistence.ts:628`, `:753`).
- Original *commit*, observation and after-release hooks are **suppressed**. `settle(proof, 'committed')` (`live-send.ts:717`) is not called.

**Callers** receive the outcome and map `refused-durable` to the `app-drain` prerequisite (§2). They never receive the original success value.

**D7.**
- The marker update gives the owner marker the refused mutation ID with `outcome: 'refused'`. Proof (`memory-group-persistence.ts:453`) then resolves that mutation as **refused**, a new classification beside `committed` and `rolled back`.
- Settlement accepts `refused` for a converted submission.
- Ownership is held until proof, as today.
- `resolve(…, mutationID)` answers `refused` from the marker. It never answers from a negative read.

**Witnesses:**
- a normal adoption;
- a refused-durable outcome;
- committed but contradicted: refused-durable, then a later proof sees `refused`, not `rolled back`;
- a delayed-ambiguous refusal resolved by proof;
- a participating transaction's writes replaced root-wide;
- a hook throw aborts with nothing written.

Provider conformance runs in both families.

### 20.2 Classifying causes by attempt settlement [H2]

- The cause list stays append-only. Every `closing(attempt)` entry gains a settlement: `pending | adopted | refused`, set when that attempt's outcome is proven.
- **Classification:**
  - Any `external` cause recorded since the drain owner was created makes the result terminal `source-revoked`, with no rebuild. It dominates.
  - Otherwise, `closing` entries settled as `refused` are **ignored**, and the current attempt's `pending` entry is provisional `closing`.
- **Witnesses:**
  - two refusals in a row, then a successful adoption, ending in the normal terminal or retired outcome;
  - an external revocation between attempts: terminal, no further rebuild.

### 20.3 Owner-wide request and reservation accounting [H3]

- The **drain owner** keeps the ledger of outstanding app requests for the source, across every mux and build. A new build's mux takes app slots from the owner's ledger, so the global ceiling is 4 per source and a fresh mux doesn't start from zero.
- **Inherited requests.** When an obligation opens, requests already outstanding are adopted into the ledger. Each is reserved at its recorded `limit × MAX_FRAME_BYTES` (`app-lane.ts:743`, `:775`).
- **Cancelled requests** stay in the ledger until the underlying request settles and its response is observed. Only then is the reservation released. This holds through build replacement.
- **Inventory transfer** moves bytes, never ledger entries; the ledger already belongs to the owner.
- **The bound:** the soft budget, plus one reserved response per ledger entry (at most 4), plus the push queue.
  - A hub that **ignores `limit`** (`hub-mux.ts:995`) can exceed that bound. The relevant bytes are still kept, because they are never discarded. This is a stated residual of hub misbehaviour: memory grows in proportion to the oversized response.
- **Witnesses:**
  - a 100-frame fulfilment of a request started before the obligation;
  - five rebuilds in a row with cancelled requests outstanding, while the ledger stays at or below 4;
  - a hub that ignores `limit`: bytes kept.

### 20.4 Deterministic removal attempts [H4]

- A removal's closing attempt ID is **deterministic**: `mutationID(key, transition, n) = H('closing', key, transition, n)`.
- The converted refusal writes `closingAttemptRefused{ key, transition, n }`, a control-store row.
- **The current attempt** is `n = 1 + max(refused n for (key, transition))`, or 1 when there are none. This is looked up when the transition is selected again, after a rebuild or a restart. No current-attempt field is persisted.
- Own removal: for a **destructive own removal**, own consumption (`slot.ts:81`) uses the deterministic ID instead of a fresh random one. The journal and slot are kept.
- Received removal: the closing preparation uses the same ID.
- The volatile expectation map (`closing-preparation.ts:61`) is keyed by that ID.
- A refusal is bound to `(key, transition)`, so it can never authorise an unrelated closing.
- The adoption transaction deletes all refusal rows for `(key, transition)`.
- **Switch** keeps the persisted `switchMutationID` and its rebind. Both the automatic and the manual assignment paths (`recovery-coordinator.ts:558`) gain the refusal-aware branch.
- **Witnesses:** received removal and own removal, each refused, then restarted, then attempt 2 adopted. A refusal of removal X doesn't affect removal Y.

### 20.5 Decoder capability [H5]

- A **port addition**: `GroupCrypto.epochDecoder: (frame: Uint8Array) => number | null`.
- It is a synchronous, key-free function **captured once at adapter construction**. It lives as long as the owner and is never wrapped by the host boundary.
- Real MLS adapters pass `(b) => { const e = readMessageEpoch(b); return e == null ? null : Number(e) }`. Doubles supply their own (`fake-crypto.ts:274`).
- The owner captures it from the first build. Every later build must supply the same function, compared by identity per adapter instance; otherwise it fails with `TypeError`.
- A failure (a throw, or `null` on an obligated topic) blinds the lease synchronously (§19.1).
- **Witness:** decoding after build disposal, with real envelopes and synthetic envelopes.

### 20.6 Slice table (supersedes §18.9 and §19.8) [h6]

| # | Slice | Kind |
|---|---|---|
| 1 | r31 text | spec |
| 2 | Admission plumbing (WeakMap transfer, execution context, fail-closed) | internal |
| 3 | Received admission and tentative rollback | port |
| 4 | Own (two-stage) and replacement admission | port |
| 5 | `keyRetention` on access and crypto | port |
| 6 | `epochDecoder` capability | port |
| 7 | Drain owner core: lease, holding queue, inventory, transfer | internal |
| 8 | Owner-wide request ledger and reservations | internal |
| 9 | Control capsule | internal |
| 10 | Provider `onSubmit` outcome contract: prepared alternative, tagged outcome, hook suppression, `refused` proof | port (provider) |
| 11 | Non-destructive final refusal | internal |
| 12 | Refusal rows: `switchAttemptRefused`, `closingAttemptRefused`; deterministic removal IDs; switch rebind | port (store) |
| 13 | Source-executor cause list with settlement, and subscription | internal (contract) |
| 14 | Obligation enumeration | internal |
| 15 | Bounded traversal and page validation | internal |
| 16 | Delivery walk and older-segment eligibility (withdrawal, dispatch version) | internal |
| 17 | Staged-only segments, restart, terminal handoff | internal |
| 18 | Coordinator, startup, retries | internal |
| 19 | Status (`closing`, `pending-app-drain`, `appDrain()`) | API |
| 20 | Exemptions, group notices, atomic `abandon`, list and ack | port (store) |
| 21 | Entry points, `unknownExtent`, `RegistryPeer.skipAppDrain` | API |
| 22 | `suspendControl` and `coldSource` plumbing, allowlist | port |
| 23 | Destructive refusal integration: rebuild, capsule replay, removal retry (after 10, 12, 13) | internal |
| 24 | Live switch phase (after 23) | internal |
| 25 | Cold switch (after 24) | internal |
| 26 | Remaining matrix and docs | tests and docs |

## 21. Rev 9 pivot: quiesce, fence, then close (authoritative)

### 21.1 Root cause

In revs 4–8 a destructive transition revoked source authority and tore down the runtime **before** its storage transaction. The revocation came from closing preparation (`closing-preparation.ts:287` → `peer.ts:1346`) and the teardown from retirement handoff and hooks (`app-lane.ts:1786`, `retirement.ts:110`). A fence refusal therefore found a closed runtime, and recovering from that needed a rebuild, rebinding, converted submissions, refusal rows and a cause list. Each of those opened new holes.

**Pivot:** nothing irreversible happens before the fence passes.

### 21.2 Destructive sequence (removal received or own, live switch, cold switch)

1. **Select and admit** (§2). `admit(report)` returns the coverage token after the drain proof.
2. **Quiesce.** This is a reversible source state, `quiescing{ key, transition }`.
   - **Blocked:** new sends (app and ephemeral), control enqueue, build and adoption of *other* occurrences, Welcome delivery, recovery requests and replies, automatic rotation, and new handler dispatch for the switch phase.
   - **Kept running:** receive, observation (§4), drain fetch and staging (§6), owed-publication settlement, and dispatch of already-opened records (the retirement handler drain).
   - Source authority and permits stay valid.
3. **Prepare.** Closing preparation and switch retirement compute their frozen expectations and run every reversible step, including the opened-record handler drain (r30 D2:514). Preparation **no longer revokes the binding**, and retirement **no longer** hands off the app lane or runs teardown hooks at this point.
4. **Submit.** The transaction's `onSubmit` hook (§17.6, root-wide, before every submission branch) runs synchronously:
   - **`validate(token)` fails:** the hook throws. This is a **plain abort**: nothing is submitted and no proof is needed, because nothing was sent to storage. Ordinary rollback hooks run. The source stays quiesced and authorised. The coordinator settles the late arrival and the transition retries from step 1.
   - **Passes:** in the same tick, the hook **synchronously revokes the source binding**, the revocation closing preparation used to do, then the backend submits.
5. **Outcome.**
   - **Committed:** the app-lane handoff, the teardown hooks, the terminal status and the retirement completion run **after** the commit, in today's order.
   - **Rolled back or rejected by storage after submission:** today's semantics, including the binding already revoked.
   - **Ambiguous:** today's D7 proof.

   Late-arriving frames are inside the stated exposure (Guarantee).

### 21.3 Why abort is now enough

- **Removal (received or own).** The commit occurrence, own journal and slot are untouched; nothing was written.
  - The closing expectation map is volatile and keyed by mutation ID (`closing-preparation.ts:61`). The aborted attempt's entry is discarded, since it was never submitted.
  - The retry selects again. Own consumption allocates a fresh ID as today (`slot.ts:81`). Received closing preparation freezes fresh expectations.
  - No durable attempt identity is needed: nothing durable ever referenced the aborted ID.
- **Switch.** `switchMutationID` **is** persisted before the switch transaction (`recovery-coordinator.ts:558`), and its retry guards include the source state (`switch.ts:317`). Staging the late frame changes that state, so this is the one place an aborted attempt meets a durable identity. **Proposed mechanism (call; Codex to confirm or replace):**
  - Assign `switchMutationID` **after** the source-drain proof, as the last step before preparation (step 3), not earlier.
  - On a fence abort, the hook's synchronous throw is in-process proof that it was never submitted. The coordinator then runs a **guarded reassignment** in a normal transaction: replace `switchMutationID` X with a fresh Y, permitted only when the current record still names X and the D7 resolve of X does not answer `committed`. "Not answering committed" is acceptable here because X was never submitted; the process is the witness.
  - **Crash between the abort and the reassignment:** after restart, X's resolve is uncertain or rolled back, and the existing resolution path for an unsubmitted attempt runs. That path either reuses X, if the guards still match, or reassigns through the same guarded rule.
  - Ordinary storage failures or ambiguous outcomes **after submission** keep today's rejection (`registry-switch-write.test.ts:922`).
- **Cold switch.** The source peer is started ordinarily with `suspendControl` (§16.7, its allowlist folded into quiesce). It then follows the same sequence. No rebuild is needed, because the peer stays alive until after the commit.

### 21.4 What stays, what goes

| Kept | Withdrawn |
|---|---|
| §2 admission on all paths, rollback, two-stage own admission (§19.7) | §17.1 rebuild-after-refusal; `closing-refused` status; the §18.3 provenance and cause list (§19.4, §20.2) |
| §4/§16.2 observers (push in the drain loop, fetch at fulfilment §17.6), now **inside the peer**: the peer lives until after the outcome | §18.1 continuous reading with a holding queue; the observation lease (§18.1, §19.1) |
| §5 token and fence, with the submission hook root-wide and before every branch (§17.6, §18.8) | §18.2 drain owner outside the build; ciphertext transfer; the §20.3 owner-wide ledger |
| §16.4/§17.4/§18.5/§19.6 delivery walk, staged-only segments, older-segment eligibility with withdrawal | §19.3 control capsule |
| §16.5/§17.3/§17.5 exemptions, self-contained notices, `unknownExtent`; §18.7 RegistryPeer skip | §18.4/§19.5/§20.1/§20.4 refusal rows, converted submission, refused proof, deterministic attempt IDs |
| §16.6/§17.7 `keyRetention`; §17.8/§18.6 admission propagation with fail-closed | §20.5 `epochDecoder` (observers use `GroupCrypto.frameEpoch` while the peer is alive) |
| §16.7 `coldSource` and `suspendControl` | `abortRetirement` (already withdrawn) |
| §19.2 never discard received relevant bytes, and reservation before fetch, now **per peer** | |

### 21.5 New risks for review

- Quiesce must block every source effect that today relies on revocation **before** the transaction. In particular: sends sealing at the old epoch while the closing commit is in flight, control adoption racing the closing, and opened-record dispatch after the point where retirement used to hand off.
- Does moving revocation into the synchronous submission hook break any r30 invariant (D1, D2:514, D7, D8) or a test that asserts revocation before the transaction?
- Can switch retirement's handler drain run **before** submission without its handoff and teardown?

### 21.6 Slice table (supersedes §20.6)

| # | Slice | Kind |
|---|---|---|
| 1 | r31 text | spec |
| 2 | Admission propagation and fail-closed | internal |
| 3 | Received admission and rollback | port |
| 4 | Own (two-stage) and replacement admission | port |
| 5 | `keyRetention` | port |
| 6 | Push and fetch observers, inventory snapshot, reservation and never-discard | internal |
| 7 | `onSubmit` hook, root-wide, before every branch; throw means abort | port (provider) |
| 8 | Non-destructive final refusal (batch discard, portable anchor cleanup) | internal |
| 9 | Obligation enumeration | internal |
| 10 | Bounded traversal and page validation | internal |
| 11 | Delivery walk and older-segment eligibility | internal |
| 12 | Staged-only segments, restart, terminal handoff | internal |
| 13 | Coordinator, startup, retries | internal |
| 14 | Status and `appDrain()` | API |
| 15 | Exemptions, notices, atomic `abandon` | port (store) |
| 16 | Entry points, `unknownExtent`, RegistryPeer skip | API |
| 17 | Quiesce state, and moving revocation and teardown after the fence (closing and retirement) | internal (lifecycle) |
| 18 | Switch: late `switchMutationID` assignment and guarded reassignment | port (store) |
| 19 | `suspendControl` and `coldSource`; cold switch | port |
| 20 | Live switch phase | internal |
| 21 | Remaining matrix and docs | tests and docs |

## 22. Rev 10 changes (these override §21)

### 22.1 Submission in two root phases [K1]

The root `onSubmit` contract is split into two synchronous phases, run in one tick, with nothing fallible between the second phase and submission:

1. **Validate.** Every registered fence across the root and its participants runs (`validate(token)` and any other check). The first throw aborts everything: zero closure actions run and nothing is written.
2. **Close.** Closure actions run. These are the deferred revocation notification and any other irreversible step. They are **non-throwing**: their errors are caught and reported, never propagated. The backend then submits immediately.

Fallible host or provider code is not allowed in phase 2.

**Witness:** a participating root where a later fence refuses. Assert zero revocations and zero writes.

### 22.2 Reversible preparation drain and quiesce admission [K2]

**The preparation drain is new.** It runs in place of the pre-submission use of `drainOpened()`, `stopOpening()`, `joinStoredOpened()` and handoff (`peer.ts:832`, `app-lane.ts:1697`, `:1786`, `opened-delivery.ts:180`, `retirement.ts:110`, `:150`). It:
- delivers already-opened and staged records **without** setting `openedOnly` or `deliveryHandedOff`, and without caching a terminal drain promise;
- keeps the shared per-protocol claim and completion serialisation;
- repeats until no new staged records appear;
- keeps the final transactional empty-pending check (`opened-delivery.ts:116`, `retirement.ts:162`).

`stopOpening()`, handoff and `joinStoredOpened()` keep their current semantics, and are used **only after commit** (§22.5).

**Closing preparation** keeps token consumption, frozen-domain registration and write validation inside `consume()` (`closing-preparation.ts:266`, `:293`). Only its final closure-notification loop (`:299`) moves into a phase-2 closure action.

**Quiesce admission** is enforced **below** the peer API, at:
- registry access (`registry/access.ts:199`);
- live-send admission (`live-send.ts:985`);
- source-executor command admission;
- queued continuations;
- final transport invocation, including tunnels and retained clients.

The rules:
- **Allowed:** drain staging (the app-open command for obligated occurrences); preparation-drain delivery of saved records; owed and certified publication settlement; checkpoint publication, per the §16.7 allowlist, applied the same way in quiesce.
- **Refused** with `GroupQuiescedError`: ordinary sends, control, Welcome, recovery and rotation.
- **Already-started protected operations** finish under existing D8 ownership.
- **Receive admission is not gated by quiesce:** `networkAllowed()` is unchanged (`peer.ts:667`, `hub-mux.ts:700`).

### 22.3 Expected switch closure status [K3]

- **Before phase 2**, the switch coordinator marks the current build with `expectedClosure{ transition }`. The mark is build-scoped and volatile.
- **Revocation** that reaches that build's callback while the mark is set is classified as `switching`, not `source-revoked` (`registry-peer.ts:590`, `:593`).
- **Installing the destination** clears the mark and the status follows the new build.
- **An unmarked revocation** (external) stays terminal.
- **Removal:** an own or received removal's expected closure is classified as the existing removed or terminal outcome after commit. No append-only cause list is needed.
- **Witnesses:**
  - a successful switch reports `running` on the destination;
  - an external revocation during quiesce is terminal.

### 22.4 Switch keeps its ID across fence aborts [K4]

This replaces the §21.3 reassignment.
- `switchMutationID` is allocated once, at today's point, and **kept across fence aborts**. Late assignment is dropped; it isn't needed.
- On a positively identified pre-submission fence abort (phase 1 threw), the coordinator discards that ID's **volatile** closing expectations (`closing-preparation.ts:62`, `:234`) and its retirement retry inputs.
- After ownership is released, the coordinator stages the arrival and prepares again from fresh reads **under the same ID**. A proven-unsubmitted ID can be reused (`memory-group-persistence.ts:749`).
- **Storage failures after submission** keep today's rules for retaining expectations. The changed-guard rejection witness stays (`registry-switch-write.test.ts:922`).
- **After a restart**, the existing saved-ID resolution (`recovery-coordinator.ts:612`) runs before the switch is attempted. No new durable operation is involved.
- **Removal** is unchanged from §21.3: it gets a fresh ID per attempt, because nothing durable references it.

### 22.5 Settle first, clean up after release [K5]

- **Outcome settlement** stays inside ownership and is unchanged: committed, rolled back or ambiguous, with D7 proof.
- **Cleanup after commit**, as an after-release callback (`owner-queue.ts:338`), never a commit hook (`:547`): app-lane handoff, `stopOpening()`, the teardown hooks and peer stop.
  - It is idempotent and retried with backoff until it finishes.
  - Failures are reported (`getReporter`) and **never** treated as storage rollback (unlike `retirement.ts:137`).
  - The committed destination stays installed.
- **Destination startup** may proceed once the outcome is proven committed, concurrently with cleanup. The old build is fenced by revocation, so it can't act.
- **Teardown hooks no longer veto a durable switch.** This consequence of the pivot is recorded explicitly. The hook-veto tests are superseded: `registry-retirement.test.ts:255` and `registry-peer.test.ts:1278` are rewritten so that a hook failure is reported and retried while the switch stays committed. Any *pre-submission* veto must come from the reversible preparation (§22.2), never from teardown.
- **`source-closing.test.ts:69`, `:123` and `:143`** asserted revocation inside the work callback. They are updated to assert revocation in submission phase 2, while keeping the before-backend-commit and ambiguity witnesses.

### 22.6 Local reservation accounting [K6]

§19.2 is reworded:
- Reservation and request accounting are **per mux**.
- The **inherited-request** and **cancellation** rules of §20.3 apply locally:
  - outstanding requests are adopted into the reservation when an obligation opens;
  - a cancelled request stays counted until its underlying request settles and is observed (`hub-mux.ts:956`, `:973`).
- The bound **includes the initial ciphertext inventory** present when the obligation opens.
- References to the 1024-entry queue and the observation lease are removed.
- Any intentional reader pause invalidates admission (`validate` fails) until observation resumes.
- The never-discard rule and the oversized-response residual stay.

### 22.7 Consolidated ownership [K7]

`RegistryPeer.skipAppDrain()` delegates to the installed peer or, when no peer exists, to the **switch coordinator** (§11), including `unknownExtent` skips for an unreadable source.

**Authoritative lifecycle**, in one place:

> select → admit (§2) → quiesce (§22.2) → prepare and preparation drain (§22.2) → submit phase 1 validate, phase 2 close, submit (§22.1) → settle (D7) → after-release cleanup (§22.5).

On a phase-1 abort, go back to the drain and then to select, keeping the ID for a switch (§22.4) and using a fresh one for a removal. The sections withdrawn by §21.4 stay withdrawn.

### 22.8 Slice table (supersedes §21.6)

| # | Slice | Kind |
|---|---|---|
| 1 | r31 text: closure boundary, hook-veto supersession, expected-switch status, cleanup outcomes | spec |
| 2 | Admission propagation and fail-closed | internal |
| 3 | Received admission and rollback | port |
| 4 | Own (two-stage) and replacement admission | port |
| 5 | `keyRetention` on access and crypto | port |
| 6a | Push and fetch observers, inventory snapshot | internal |
| 6b | Local reservation accounting (inherited, cancelled, inventory bound), never-discard | internal |
| 7 | Root `onSubmit` in two phases (validate, then non-throwing close), participants | port (provider) |
| 8 | Final-refusal cleanup, shared by non-destructive and destructive aborts (expectation disposal) | internal |
| 9 | Obligation enumeration | internal |
| 10 | Bounded traversal and page validation | internal |
| 11 | Delivery walk and older-segment eligibility | internal |
| 12 | Staged-only segments, restart, terminal handoff | internal |
| 13 | Coordinator, startup, retries | internal |
| 14 | Status, `appDrain()`, expected-closure classification | API |
| 15 | Exemptions, notices, atomic `abandon` | port (store) |
| 16 | Entry points, `unknownExtent`, RegistryPeer and coordinator skip | API |
| 17a | Quiesce admission below the peer API | internal |
| 17b | Reversible preparation drain | internal |
| 17c | Submission-time closure (closing-preparation notification move) and source-closing test updates | internal |
| 17d | After-release cleanup and supersession of the hook-veto tests | internal |
| 18 | Switch ID retained across aborts | internal |
| 19 | Live switch phase | internal |
| 20a | `suspendControl` and `coldSource` plumbing | port |
| 20b | Cold switch | internal |
| 21 | Remaining matrix and docs | tests and docs |

## 23. Rev 11 changes (these override §22)

### 23.1 Observation-health generation [L1]

- Each peer and mux keeps a synchronous counter, `observationHealth`. A token records the value current at `admit`.
- These events increment it synchronously:
  - the receive iterator completing or rejecting (`hub-mux.ts:696`, `:781`);
  - the reader being released or disposed;
  - an intentional reader pause (backpressure);
  - an unexpected observer failure, such as a `frameEpoch` throw, or `null` on an obligated topic.
- `validate(token)` fails if the counter changed since `admit`. That aborts in submission phase 1, with zero closure actions and zero writes. The drain detail is kept with `reason: 'observation-lost'`.
- **Recovery:** observation must be running again first: a new reader, or a rebuilt mux after `receive-ended` (2.4b), whichever the host provides. Then coverage is rebuilt from scratch. Only then is a new token issued.
- A host that never restores the lane leaves the peer pending. Explicit give-up stays available.
- **Witness:** end the receive lane after admission and before submission.
  - Assert zero closure actions, zero writes, and the drain detail kept with `observation-lost`.
  - Restore the lane, rebuild coverage, and the retry succeeds.

### 23.2 Cleanup bound to its source [L2]

- **What it captures.** At phase 2, the deferred cleanup captures the **retiring key, the source build token, the source peer or its creation promise, and that build's teardown callbacks**.
- **Retirement happens once.** At capture time, the source build token is retired and the source `retirementGeneration` value is fixed.
- **Retries are isolated.** Every cleanup retry acts only on those captured resources. It never reads the mutable `current` or `creating` again (`registry-peer.ts:531`) and never advances the generation the destination uses (`:560`, `:590`, `:685`).
- Destination startup proceeds once the commit is proven, without waiting for cleanup, as in §22.5.
- **Witness:** hold source cleanup, then install the destination, then release cleanup and force a retry. Assert the destination stays installed, undisposed and `running`, and that its callbacks are still current.

### 23.3 Wording corrections [L3]

- **Preparation never calls terminal helpers.** It never calls `stopOpening()`, handoff, `joinStoredOpened()` or `drainOpened()`.
- **Phase-2 revocation keeps today's synchronous source-stop latch.** That is `stopSourceWork()`, which calls `appLane.stopOpening()` (`peer.ts:1346`, `:3834`), and it runs before backend submission. Closure is kept throughout ambiguity.
- **Full handoff, teardown hooks and peer disposal** run only after the commit is proven and ownership released (§22.5).
- **Citation:** the closure-notification loop that moves into phase 2 is at `closing-preparation.ts:293`.
- **Expected closure (§22.3):** the mark is set **only after every phase-1 validation succeeds**, immediately before the matching closure notification. A phase-1 abort leaves no mark.

### 23.4 Slice notes (applied to §22.8)

| Slice | Addition |
|---|---|
| 1 | r31 includes L1–L3 |
| 6a and 7 | Observation-health generation; the receive-end-before-submission witness |
| 14 and 17c | Mark set after validation; external revocation during quiesce stays terminal |
| 17b | The preparation dispatcher obeys the delivery walk, older-segment eligibility and the dispatch version check after any asynchronous claim wait; late older-segment witness. Plaintext-only ordering starts only with committed terminal or handoff processing |
| 17d | Source-captured cleanup; retry isolation witness |
| 18 | Both the automatic and the manual saved-ID paths; abort disposal; ordinary changed-guard rejection kept |

The task plan states dependencies explicitly. Row order is not an execution graph.

## 24. Implementation semantics (2026-11-25)

This note records the implemented delivery-owner rewrite approved on 2026-11-19.
Historical sections retain their precedence: §23 overrides §22, which overrides §21 and its retained earlier rules.
This note clarifies lifecycle ownership without broadening retention guarantees or restoring withdrawn rebuild machinery.

### 24.1 Completion, failure observations and teardown

One owner per coordinator binding, group and incarnation tracks `pending → dispatching → finishing → settled`.
Canonical root outcome publishes completion proof before fallible projections. Pending-row removal can leave explicit cursor/coverage finishing debt.
The protocol claim remains held until finishing settles or ownership transfers. Handler dispatch never repeats merely because finishing failed.
Successful inventories reconcile every owner-active record, including absent unindexed records and predecessors when a successor is selected.
Failed reads have discovery scope and cannot reconcile absence or erase record failure.
Fingerprint-based delivery-failed events retain the latest error and emit one resume at final settlement.
Unknown-protocol, ciphertext, observation, safety and fatal persistence causes remain distinct.

Health joins observe current scoped failure and can reject while the executor retries.
A fresh join re-evaluates current state. Terminal drains fence producers and register their outstanding opens before sealing the work scope.
Only successful preparation and the sealed scope are cached, never a rejected health observation.
Ownership joins wait independently of health. Portable teardown joins local protected roots and retains local delivery failure.
Registry teardown transfers durable debt through entry capability and revokes volatile captures before detaching and closing peer capabilities.
No finishing retry calls a closed peer facade. Registry health cannot reject a successfully transferred peer teardown.
Repeated teardown preserves the first peer-owned failure, including undefined or null, and closes/detaches once.
A protected root that never settles keeps teardown pending, while its health failure remains separately observable.

These boundaries close both delivery Minors rather than accepting teardown cost or premature recovery.
The first Minor is closed because removing a pending projection cannot resume unfinished cursor/coverage work.
The second is closed because fail-fast health no longer releases protected work or permits retries through a closed peer.
No persistence schema change or durable failure ledger is introduced.

### 24.2 Generation replacement and deferred finishing

`OpenedDeliveryBinding.generation` and `delivery` are required, with matching completion, delegates, key and optional failure signal.
Replacement joins protected old executor work, roots and stable claims before hydrating durable rows and debt.
Publication replaces complete bindings for every pending facade together. Old captured facades reject before invoking stale capability delegates.
Hosts reconstruct peers and adapters under the replacement authority. Aborting an owner never fabricates a resume for undelivered rows.

Finishing samples its generation-bound revision before reading proof.
A deferred result retains that revision, and wait registration rechecks it to avoid a lost wake.
Coverage changes, projection attachment and canonical cursor commits automatically wake finishing without polling.
Revoked volatile captures cannot authorise writes. Entry-capability reconstruction supplies durable finishing evidence.

### 24.3 Traversal freshness and operation ownership

In §23.1, “coverage is rebuilt from scratch” means rebuilding current completed/head proof under the new observation-health generation.
It does not discard monotonic traversed frontiers. Earlier completed obligations lose head proof when health changes during a later traversal.
The newly traversed obligation retains its fresh proof. Finite give-up retains the original frontier, including `after: '005'` in the bounded witness.
Capacity-paused intake still permits staging held bytes after storage recovers. Request debt and retained bytes remain independently accounted.

Operation handles own immutable reports, obligations, frontiers, proof generations, give-up queues, retry state and checkpoint leases.
Scheduling focus does not supersede valid operations or reset their progress.
Host detail falls back to the most recently selected unresolved or failed operation. Host skip captures the displayed operation.
Control abandonment captures control work. Source give-up captures the source-slot operation, preserving concurrent control work regardless of selection order.
Slot-specific peer paths retain captured handles. General retry kicks reset and enqueue every live waiting operation.
Early wakes rearm the remaining delay. Actual slot replacement or obsolete authority retires only the affected operation.
Give-up captures its operation at invocation and freezes all scopes/frontiers before the first decision write.
It rechecks identity across awaits and before writes.
Submitted decisions and notice debt survive replacement. Notice acknowledgement leaves exemptions intact.
Checkpoint suppression transfers acquire-before-release and yields after one protected retry, with a bounded no-caller backstop.
Fair turns serialize host I/O across operations, one bounded turn at a time. Source-held ciphertext accounting remains shared.

### 24.4 Preserved submission and cleanup boundaries

Ordinary commit progress waits for durable staging, never handler completion.
Preparation remains reversible and never calls terminal helpers (§23.3).
Phase-2 revocation keeps the synchronous source-stop latch, including `stopOpening()`, immediately before backend submission.
Full handoff, teardown hooks and peer disposal follow proven commit and ownership release.
Cleanup retains the source key, build token, source peer or creation promise and teardown callbacks captured under §23.2.
A retry never recaptures destination resources.

Switch IDs remain stable across positively identified fence aborts (§22.4). Removal uses fresh attempt IDs.
Submission validation still runs before non-throwing closure, with zero writes and closure actions on phase-1 refusal.
Ambiguous outcomes retain D7 ownership until proven. Obligated custom access without its submission fence fails closed.
Received admission settles after the full mutate outcome, including two-phase roots whose persist callback returned before submission.
Public admission data and durable schemas are unchanged. This note adds no runtime API.
