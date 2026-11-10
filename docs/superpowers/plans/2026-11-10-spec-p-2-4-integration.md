# Spec P 2.4: phase-2 integration (flakes, buffered hub lift, contract sweep, HTTP smoke) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Close phase 2. This plan:
- removes the load-timing flakes;
- lifts the buffered peer hub view into `@kumiai/hub-client`;
- runs both contract families on real MLS, every double and every real hub backend;
- proves the assembled stack end to end over a real HTTP hub with an injected server DID.

**Architecture:** No new protocol behaviour. The buffered view moves from kubun into hub-client with injected epoch inspection, and mls-rpc supplies the registry adapter. Contract gaps close by adding consumers, fixture modes and plumbing, never by relaxing runners. The smoke assembles real registry members from public package entry points over `@kumiai/hub-http`, reached through `@enkaku/http-fetch` with an injected `serverID`.

**Tech Stack:** TypeScript, pnpm, Vitest, ts-mls through `@kumiai/mls`, sealed memory persistence (`@kumiai/mls-rpc/testing`), `@kumiai/hub-http` on node-sqlite, `@enkaku/http-fetch`.

**Spec:** [Spec P](../specs/2026-10-08-spec-p-transactional-persistence.md), binding r29. Rows used:
- D6 settlement (spec:864-889) and D7 (spec:940-948).
- Factories and lifted ports (spec:2655-2681, 2753-2764).
- Conformance intro (spec:2833-2847).
- Conformance rows `lifted runtimes / 2` (spec:2936), `hub-conformance / 2,3` (spec:2937) and `integration / 2 then 3` (spec:2938).
- Phase split row 2 (spec:2946).

**Stage:** planning
**Mode:** tasks

## Preconditions (re-verify before Task 1)

- 2.3e is complete: Tasks 15/15a are committed, its final review is fixed, and its carry-forward (`docs/superpowers/plans/2026-11-??-spec-p-2-3e-carry-forward.md`) exists. Execution waits for this.
- This plan was drafted at `f2eee18c` (2.3e T15 fix r1).
- **Every task from Task 5 on is _2.3e-dependent_.** Before dispatching one, re-verify its anchors, fixture signatures and named symbols against the 2.3e carry-forward and HEAD. The 2.3e flake ledger extends Tasks 1-4.
  The strongest dependencies:
  - Task 6: registry `sourceWire`.
  - Tasks 8-11: registry fixtures.
  - Tasks 13-17: kinded `openWelcome`, the cleanup lifecycle and the READMEs from 2.3e T15a.
- Record the execution baseline commit here. The file:line anchors below were read at `f2eee18c`. If code has moved, find them by symbol or test name.

## Global Constraints

- Every hub fault means non-delivery. Hub claims never grant durable halt or hold, discard, rebuild, stranding or deletion of owed work.
- Decisions follow authenticated applied state, never hub-delivered bytes. The buffered view is an unauthenticated prefilter only (spec:946).
- A test double may be stricter than its port, never more permissive.
  - A double that fails a runner is fixed in the double.
  - A row may stay real-only only through a classification row. That row cites the spec clause, names the real-MLS artifact the double cannot produce, and needs the task reviewer's ruling.
- Changing a port runs **both** contract families against real implementations and every affected double (AGENTS.md, spec:2835).
- Each changed runner runs in real-MLS and double modes. Where it reaches owner-queue entries, it also runs in both ownership-context modes (spec:2836).
- Flake fixes:
  - Await event-signalled milestones, or poll the complete post-state: every fact the test later asserts, including the last field to settle.
  - Control injected clocks where they exist.
  - A larger fixed budget on an unchanged predicate is never the fix. A poll over the complete post-state may use the file's test timeout as its liveness ceiling.
  - No assertion is removed or loosened. Negative (no-event) checks keep a bounded wait after a polled precondition.
- Every guard or flake fix needs a behavioural mutation RED, then a restored GREEN. Import errors and timeouts are not RED evidence.
- Outbox semantics (spec:864-889):
  - A same-process retry reuses the prepared bytes and publishID.
  - A restart reseals unproven active-incarnation entries with a fresh publishID.
  - Certification deletes the entry and its obligation together.
  - Outbox events are `accepted`, `published` and `failed`. `pending` is host status, not an event.
  - Hosts deduplicate by semantic identity.
- No compatibility with legacy persisted data. Pre-1.0 API changes go in place and are recorded in `.changeset/spec-p-storage-foundation.md`. Versions and release files stay unchanged.
- pnpm only. Never edit generated `lib/`. Cross-repo deps use `catalog:`, internal `@kumiai/*` deps use `workspace:^`.
- Out of scope: phase 3 providers and provider faults, phase 4 package stages, phase 6 SIGKILL, kubun adoption of the lift, releases, merge and push.
  The 2.3c/2.3d carry-forwards list "provider faults, SIGKILL" under 2.4, but the spec assigns them to phases 3 and 6 (spec:2801, 2906, 2940). They stay there.
- Heavy runs follow the machine-wide protocol. A file subset never replaces a full gate.
- Merge stays held. The eventual merge message must say that `8bdfb683..10ad333e` are red intermediate commits (2.3d carry-forward obligation 1).

## Review Focus

1. **Injected server DID mismatch.** A client built with the wrong `serverID` must fail publish, subscribe, fetch and receive, and change nothing on the server. Task 12 `wrong injected server DID fails closed`.
2. **HTTP rate limiting during peer pulls.** A 429 must degrade to non-delivery: no hold, halt, strand or `failed` outbox event. Delivery resumes after the window. Task 14 `rate-limited pulls degrade to non-delivery`.
3. **Hub server down during a durable send.** The entry gets no `failed` event and later publishes once. A same-process retry reuses the publishID. A reconstructed sender reseals, and the receiver keeps one semantic message. Task 17.
4. **Uncertain or reordered subscribe on an armed topic.** The view must never cache a retention it cannot prove, so a lost response or a reconnect cannot suppress a later subscribe (spec:2763). Task 5 retention rows.
5. **Future-epoch frame whose commit never arrives.** It must expire, be logged and acknowledged, and never reach decrypt. A real MLS future frame wakes on the epoch change and opens once. Tasks 5 and 6.

---

## Scope reconciliation

| Item | Source | Disposition |
| --- | --- | --- |
| MLSEncryptor lift | spec:943, :2668-2681, r26 | **Already done.** 2.3b lifted it (`packages/mls-rpc/src/mls-encryptor.ts`, exported at `src/index.ts:115`), and 2.3e T5/T9 migrated it to `sourceWire`. Real and double witnesses: `packages/mls-rpc/test/mls-encryptor.test.ts:281,309,465,500,543`. No lift task. Task 6 adds the missing assembled tunnel witness. The spec interface has drifted: decision U1. |
| `createBufferedPeerHubView` lift | spec:946-947, :2655-2667, :2936 | Tasks 5-6 |
| Both suites on real MLS and every double | spec:2835-2840, :2946 | Tasks 7-11 close the gaps in `.superpowers/sdd/plan-2-4-draft/notes.md` (as corrected by rulings-r1 B7). Task 12 adds HTTP. Task 19 runs the sweep. |
| hub-conformance dedup on memory and SQL | spec:2937 | Already executed: `testHubStoreConformance` runs `testHubPublishIDConformance` on memory and SQL (`hub-conformance/src/index.ts:233-238`). Task 19 records it. |
| I3 re-witness with real MLS app encryption | cf-2e obligation 9 | Task 11. The live real-MLS variant exists at `hub-migration.test.ts:101`. The restart-mid-move and real-hub variants are missing. |
| Real HTTP smoke with injected DID | spec:948, :2938 | Tasks 12-18 |
| Assembled publish, certify and finalise on a registry peer | cf-2c recommendation | Task 13 |
| hub-conformance rerun at phase end | cf-2b obligation 9 | Task 19 |
| Load-timing flakes | user scope; cf-2d obligation 7; 2.3e ledger | Tasks 1-4 |
| Integration Docker teardown 404 exit | cf-2c gates | Task 4b |
| N2 `cursor.clear` incarnation scope | cf-2e minor 3 | Closed: `rpc-conformance/src/group-storage.ts:1843-1847` |
| Past-retention catch-up loss, uncancellable HTTP fetches, response decode bound | cf-2a obligations 3-5 | Not in 2.4: U3 is still open, the fetch fix belongs upstream in enkaku, and the owner is unchanged. The smoke never withholds fetches. |

## File Structure

| Unit | Files | Task |
| --- | --- | --- |
| rpc load flakes | `packages/rpc/test/{peer-app-single-open,peer-app-retention,app-lane-hub-faults,peer-log-delivery}.test.ts` | 1 |
| mls-rpc delivery and batching flakes | `packages/mls-rpc/test/{group-batch-integration,opened-delivery,registry-opened-lifecycle}.test.ts` | 2 |
| mls-rpc recovery flakes | `packages/mls-rpc/test/{manual-recovery-conformance,ports-conformance-transactional,auto-rotation,hub-migration}.test.ts` | 3 |
| integration flakes | `tests/integration/test/{branch-abandoned,recovery-confirmation,recovery-capture-head,hub-migration}.test.ts` | 4 |
| Docker teardown | `tests/integration/test/global-setup.ts` | 4b |
| Buffered view | Create `packages/hub-client/src/{peer-scoped-hub-view,buffered-peer-hub-view}.ts` and `packages/hub-client/test/buffered-peer-hub-view.test.ts`. Modify `src/index.ts`, `package.json`, `README.md`. | 5 |
| Registry epoch adapter and assembled tunnel | Create `packages/mls-rpc/src/buffered-epochs.ts` and `tests/integration/test/encrypted-tunnel.test.ts`. Modify `packages/mls-rpc/src/index.ts`, `README.md`. | 6 |
| Real hub runners | `packages/hub-store/test/purge-race-conformance.test.ts`, `tests/integration/test/hub-log-conformance.test.ts` | 7 |
| mls-rpc double modes | `packages/mls-rpc/test/{ports-conformance,ports-conformance-transactional,control-safety-conformance,recovery-absence-conformance}.test.ts`, `test/fixtures/captured-recovery.ts`, the control-safety seed fixture | 8 |
| Ownership consumer loops | `packages/mls-rpc/test/{registry-conformance,control-safety-inputs,control-crash,registry-crypto-conformance}.test.ts`, `test/fixtures/{registry-crypto,storage-persistence}.ts` | 9a, 9b |
| Ownership inside shared runners | `packages/rpc-conformance/src/{device-storage,handler-completion,handler-batching}.ts`, `packages/mls-rpc/test/handler-batching-conformance.test.ts` | 10 |
| I3 re-witness | `packages/mls-rpc/test/hub-migration.test.ts`. Create `tests/integration/test/current-move-app-frames.test.ts`. | 11 |
| HTTP hub adapter | Modify `tests/integration/test/log-hub-over-wire.ts` and `tests/integration/test/hub-log-conformance.test.ts`. Create `tests/integration/test/fixtures/http-hub.ts` and `tests/integration/test/http-hub.test.ts`. | 12 |
| HTTP member and smoke | Create `tests/integration/test/fixtures/http-member.ts` and `tests/integration/test/http-smoke.test.ts`. | 13-18 |
| Phase-end gate and docs | `docs/agents/architecture.md`, READMEs, `.changeset/spec-p-storage-foundation.md`, carry-forward | 19 |

## Verification protocol

Drafting ran no suites. During implementation, obtain the heavy-run slot before every heavy gate. Each brief includes the definitions of the helpers it uses:

```bash
kfocus() { local p="$1"; shift; rtk proxy pnpm --filter "$p" exec vitest run --maxWorkers=2 "$@"; }
kunit() { rtk proxy pnpm --filter "$1" run test:unit; }
kpackageTypes() { rtk proxy pnpm --filter "$1" run test:types; }
ktypes() { rtk proxy pnpm exec turbo run test:types --force; }
kbuild() { rtk proxy pnpm exec turbo run build:js build:types --env-mode=loose; }
kintegration() { (cd tests/integration && rtk proxy pnpm exec vitest run); }
kcontracts() {
  local r=0 p
  for p in @kumiai/mls-rpc @kumiai/rpc @kumiai/hub-server @kumiai/hub-tunnel @kumiai/integration-tests @kumiai/hub-store @kumiai/hub-wake @kumiai/hub-client; do
    kfocus "$p" || r=1
  done
  return "$r"
}
# Flake evidence: N full-file runs while a second package suite supplies load. Non-zero if any run fails.
kloop() { local p="$1" f="$2" n="${3:-10}" i fails=0; for i in $(seq 1 "$n"); do kfocus "$p" "$f" || { echo "RUN $i FAILED"; fails=$((fails+1)); }; done; echo "kloop failures: $fails/$n"; [ "$fails" -eq 0 ]; }
```

- The baseline is the 2.3e manifest: 46 wrappers plus `source-authority-conformance` and `welcome-restore-conformance`. Task 19 records every consumer this plan adds.
- `tests/integration/test/hub-log-conformance.test.ts:17` imports `hub-conformance/lib`, so run `kbuild` before integration gates.
- Every task runs the affected packages' `kunit` and `kpackageTypes`.
- A task touching delivery, persistence, public types or integration fixtures also runs the full `kintegration`.
- A public type change also runs `ktypes` and must show **Cached: 0**.
- SQL gates count only when PostgreSQL actually ran (`CI=true`). No new skips anywhere.

## Tasks

### Task 1: Remove rpc load-timing flakes

**Files:** Modify:
- `packages/rpc/test/peer-app-single-open.test.ts:23`
- `packages/rpc/test/peer-app-retention.test.ts:60`
- `packages/rpc/test/app-lane-hub-faults.test.ts:611`

Re-run `packages/rpc/test/peer-log-delivery.test.ts` "retries a failed put without another lane trigger" (fixed in `cf0b520a`) in the loop only.

**Interfaces:** Consumes existing fixtures (`DurableFakeHub`, `FakeHub`, `makeMLSPeer`). Produces nothing new.

| Test | Timing dependence | Completion predicate (replaces it) | Mutation (must turn RED) |
| --- | --- | --- | --- |
| `one published frame costs the receiver exactly one unwrap` | 50 ms `flush()` at `:45` and `:48` | Before dispatch, the hub subscription for bob's topic exists. After dispatch, poll until `seen` equals `[{text:'once'}]`, then a bounded `flush()`, then `opens` has length 1. | In the rpc app lane under test, call the peer crypto's `unwrap` a second time for the same frame, going through `counting.unwrap` so `opens` reaches 2. RED on `opens` length. |
| `a logged event is delivered live and is pull-drainable; ...` | 30 ms flush at `:70` and `:76` | Subscriptions exist before dispatch. Poll `postedSeen` and `typingSeen` together, then run the unchanged retained-fetch assertions. | The fixture publishes the logged event without `retain`: RED at `drained.messages` length 1. |
| `a full future-frame buffer stops pulling` | 2000 ms waits at `:621-625` | Poll one conjunction under the file test timeout: `observed.arrays.some(length === 1_000)`, `f.drains.pending === 0`, and 10 `fetch` calls. Keep `observed.check()`. | Raise the buffer cap check in the lane fixture to 1,100: RED on the call count. |

- [ ] **Step 1: Reproduce.** Run `kloop @kumiai/rpc <file> 10` for each file while `kunit @kumiai/mls-rpc` runs, and record failures. If no run fails, add a temporary 200 ms delay to the handler or fetch mock to show the original test fails, then remove the delay.
- [ ] **Step 2: Apply the predicates in the table.**
- [ ] **Step 3: Mutation RED for each row,** then restore and confirm GREEN.
- [ ] **Step 4: Verify.** `kloop` 10/10 per file under load, including `peer-log-delivery`; `kunit @kumiai/rpc`; `kpackageTypes @kumiai/rpc`.
- [ ] **Step 5: Commit** `test(rpc): poll post-state in app-lane load-timing tests`.

### Task 2: Remove mls-rpc batching and opened-delivery flakes

**Files:** Modify `packages/mls-rpc/test/group-batch-integration.test.ts` and `opened-delivery.test.ts`. Modify `registry-opened-lifecycle.test.ts` only if Step 1 reproduces a failure there.

**Interfaces:** Consumes the existing batch scheduler (`packages/mls-rpc/src/group-batch.ts:62`, `options` and `now`) and the fixture deferreds already in these tests (`bFetchEntered`, `networkEntered`, `held`, `fetchRelease`). Produces nothing new.

| Test (anchor) | Completion predicate | Release and mutation |
| --- | --- | --- |
| `withheld topic fetch cannot block already-ready peer sources (damaged=%s)` (`:251`, waits at `:310-316`) | One poll: `withheld`, `epoch() === before + 1`, a pending row for topic `b`, and `controlHold === null`. | Mutation: the withheld fetch also blocks topic `b`'s source. RED. |
| `control prerequisites never hold a selected turn across network work` (`:325`, `:396`, `:403-406`) | Replace the 80-microtask loop (`:396`) with an await on the retry's fetch-entered deferred. Then poll `bProven`, `networkStarted`, the unchanged control row and a single `controlReady` call together. | Release `bFetchReleased` right after `bFetchEntered`, with no `setTimeout`. Mutation: hold the selected turn across `networkEntered`. RED. |
| `queued transactional A failures cannot roll back transactional B` (`:1353`) | Poll host-side `B === [7]`, one `B` callback, and at least three `A` callbacks together. Then run the unchanged absence, once and protocol-set assertions. | Mutation: run B inside A's rollback scope. RED. |
| `assembled host preserves oversized completion prefixes and atomic refusal (%s)` (`:1420`) | Poll pending length 130. After completion, poll `sizes` equal to the cap sequence and pending `[]` together. | Mutation: drop the atomic refusal in the host wrapper. RED. |
| `real peer keeps registry batching and completion through host wrapping` (`:1505`) | Poll pending length 130 and `open.mock.results` length 3 together. Later poll pending 0, `handler` 130, `completed` 130 and cursor `'0130'` together. | Mutation: complete without recording the cursor. RED. |
| `failed old anchor blocks newer work in the same protocol only` (`opened-delivery.test.ts:306`) | Poll `seen` deep-equal to `['A4Z','B']`, not just containing `'B'`. | Mutation: the failed A4 anchor unblocks A5. RED. |
| `... only after live handoff` (`:1390`, 500 ms) | Poll `seen` deep-equal to `['A4','B']` and pending equal to `records.slice(0,2)` together. | Same mutation. |

- [ ] **Step 1: Reproduce.** Run `kloop @kumiai/mls-rpc <file> 10` under concurrent `kunit @kumiai/rpc`.
  - For `registry-opened-lifecycle`, take the test name from the 2.3e carry-forward. If it names none, run the whole file 10 times under load.
  - A row with no failure in 10 runs is recorded as not reproduced and left unchanged.
- [ ] **Step 2: Root-cause each reproduced row** (superpowers:systematic-debugging). If the cause is a production defect, report the interleaving and fix it here with its own RED test.
- [ ] **Step 3: Apply the predicates and releases in the table.**
- [ ] **Step 4: Mutation RED for each row,** then restore and confirm GREEN.
- [ ] **Step 5: Verify.** `kloop` 10/10 per file under load; `kunit @kumiai/mls-rpc`; `kpackageTypes @kumiai/mls-rpc`.
- [ ] **Step 6: Commit** `test(mls-rpc): remove load-timing dependence from batching and opened delivery`.

### Task 3: Remove mls-rpc recovery flakes

**Files:** Modify `packages/mls-rpc/test/manual-recovery-conformance.test.ts` and `ports-conformance-transactional.test.ts`. Modify `auto-rotation.test.ts` and `hub-migration.test.ts` only if Step 1 reproduces a failure there.

**Interfaces:** Consumes the controlled recovery clock and the fixture maintenance gate that `cf0b520a` used (`.superpowers/sdd/flake-fixes/report.md`).

| Test (anchor) | Completion predicate | Clock and mutation |
| --- | --- | --- |
| `successful rejoin leaves source holds in history / ${producer}` (`:839`; wall-clock recovery at `:867`; 30 s poll at `:900-922`) | One poll over `installedKey().incarnation === 2` and the assertions at `:922-927`: the forkHalt, rejoin and settledRejoins snapshot is unchanged, the incarnation-2 hold is `null`, and manual recovery is `completed`. | Use the controlled recovery clock, as the `age` fix does. Mutation: skip moving the source hold into history. RED. |
| `heal after evidence expiry stays target-behind; manual resync exits / restart` (`:1118`) | `cf0b520a` already made it poll the complete state. Recheck it under the 2.3e load. | If it fails, record the failing field and add it to the conjunction. |
| `every saved X stage settles superseded branch before fresh Y: <stage>` (transactional) | The maintenance gate covers every ownership variant and every stage, `published` included. | Mutation: release the gate before adoption. Expect `RegistrySourceMovedError`, which proves the gate matters. |
| auto-rotation `uncertain` and `uncertain-restart` rows (`auto-rotation.test.ts:310-331`) | Reproduce first. If reproduced, poll the outcome row together with the scheduler state the test asserts. | Fake timers (`vi.useFakeTimers`) only around the scheduler's deadline wait. |
| hub-migration rows close to the 60 s test timeout | Reproduce first. If reproduced, profile the setup cost. The fix may only remove redundant setup work. | No timeout change. |

- [ ] **Step 1: Reproduce** each row with `kloop` under load.
- [ ] **Step 2: Apply the table** to the reproduced rows only.
- [ ] **Step 3: Mutation RED for each changed row,** then restore and confirm GREEN.
- [ ] **Step 4: Verify.** `kloop` 10/10 per changed file; `kunit @kumiai/mls-rpc`.
- [ ] **Step 5: Commit** `test(mls-rpc): drive recovery timing rows with controlled clocks`.

### Task 4: Remove integration recovery flakes

**Files:** Modify `tests/integration/test/branch-abandoned.test.ts:143,287-332`. Modify `recovery-confirmation.test.ts`, `recovery-capture-head.test.ts` and `hub-migration.test.ts` only if Step 1 reproduces a failure there.

**Interfaces:** Consumes `createForkRecoveryRealFixture` (`packages/mls-rpc/test/fixtures/captured-recovery.ts`), `startPeerOwner` (`branch-abandoned.test.ts:143`) and the recovery clock pattern from Task 3.

| Test | Completion predicate | Clock and mutation |
| --- | --- | --- |
| `real peer heals advanced branch ... saved X $saved / F=$offeredEpoch` | Replace the 20 s incarnation-only poll (`:309`) with one poll over: incarnation 2, installed `{epoch: F+1, terminal: false}`, anchor epoch F+1, the floor unchanged, and `forkRecoveryAttempt === null`. | `startPeerOwner` gains a `recovery` clock parameter. Mutation: write Y's exception into the ordinary floor. RED. |
| recovery-confirmation 60 ms rows (`:313`, `:412`, `:450`; `:366` and `:629` already use fake timers) | Reproduce first. If reproduced, move the row onto fake timers as `:542` does. | No timeout change. |
| recovery-capture-head attempt count (`:21`) | Reproduce first. If reproduced, the predicate is the attempt-count assertion together with the completed retry state. | None beyond the predicate. |
| integration hub-migration 60 s rows (`:528`, `:714`, `:850`, `:917`) | Reproduce first. Same rule as Task 3. | No timeout change. |

- [ ] **Step 1: Reproduce.** Run the full `kintegration` concurrently with `kunit @kumiai/mls-rpc`, then `kloop` for each named file.
- [ ] **Step 2: Apply the table** to the reproduced rows.
- [ ] **Step 3: Mutation RED,** then restore and confirm GREEN.
- [ ] **Step 4: Verify.** `kloop @kumiai/integration-tests test/branch-abandoned.test.ts 10`, then the full `kintegration` twice.
- [ ] **Step 5: Commit** `test(integration): poll complete heal state in recovery rows`.

### Task 4b: Tolerate removed Docker containers at integration teardown

**Files:** Modify `tests/integration/test/global-setup.ts`.

- [ ] **Step 1:** In teardown, treat a Docker HTTP 404 for the already-removed PostgreSQL container as success. Any other error still throws.
- [ ] **Step 2: Verify.** Run `kintegration` with `CI=true` twice; both runs exit 0. Removing the container by hand before teardown must also exit 0.
- [ ] **Step 3: Commit** `test(integration): tolerate an already removed postgres container`.

### Task 5: Lift the buffered peer hub view into hub-client _(2.3e-dependent)_

**Files:**
- Create `packages/hub-client/src/peer-scoped-hub-view.ts`, `packages/hub-client/src/buffered-peer-hub-view.ts` and `packages/hub-client/test/buffered-peer-hub-view.test.ts`.
- Modify `packages/hub-client/src/index.ts` and `packages/hub-client/README.md`.
- Modify `packages/hub-client/package.json`:
  - Add `@kumiai/hub-tunnel: workspace:^` to `dependencies`. Hub-tunnel has no dependency on hub-client (`packages/hub-tunnel/package.json:38`), so there is no cycle.
  - Move `@kokuin/token` to `dependencies` as `catalog:`.
- Source, read-only:
  - `/Users/paul/dev/yulsi/kubun/packages/plugin-p2p/src/hub/{buffered-peer-hub-view,peer-scoped-hub-view}.ts`
  - `/Users/paul/dev/yulsi/kubun/packages/plugin-p2p/test/buffered-peer-hub-view.test.ts`

**Interfaces:**
- Produces, exported from `@kumiai/hub-client`:

```ts
export type BufferedEpochInspection = {
  inspectEpoch(ciphertext: Uint8Array): bigint | undefined
  currentEpoch(): number | null
  onEpochChanged(listener: () => void): () => void
}
export class BufferedPeerHubViewError extends Error {}
export type BufferedPeerHubView = MailboxHub & { dispose(): void }
export function createBufferedPeerHubView(params: {
  hub: MailboxHub
  peerDID: string
  groupID: string
  epochs: BufferedEpochInspection
  reconnectTimeoutMs?: number // default 30_000
  logger?: { warn(message: string, context?: Record<string, unknown>): void }
}): BufferedPeerHubView
```

- `createPeerScopedHubView({hub, peerDID})` stays private to its module.
- Kubun's behaviour is kept: held cap 16, handoff cap 256, acknowledged memory 4096, unsubscribe suppressed. The changes:
  - **Epoch source:**
    - `ready` uses `epochs.currentEpoch()` and `epochs.inspectEpoch(fromB64(decodeEnvelope(payload).ciphertext))`. If `inspectEpoch` throws, the result counts as `undefined`.
    - `epochs.onEpochChanged` replaces the registry listener.
  - **Retention cache:**
    - Subscribe calls for one topic run one at a time, in call order: the next inner call starts only after the previous one settles.
    - The cache maps a topicID to the retention of the last subscribe that *succeeded*.
    - An identical retention for a cached topic is a no-op. Anything else is forwarded.
    - A cache generation counter fences results. A subscribe that throws deletes that topic's entry and bumps the generation, because the hub state is now unknown. When `hub.events` emits a `status` of `reconnecting` or `connected`, or a drain's inner receive stream ends or throws, the whole cache clears and the generation bumps.
    - A success is recorded only if the generation at its start is still current.
    - `dispose()` removes both the `hub.events` listener and the epoch listener.

- [ ] **Step 1: Write the failing tests.** Port kubun's eight tests with injected `epochs`: a counter for `currentEpoch`, and a per-frame bigint map for `inspectEpoch`. Add:

| Test | Assertions |
| --- | --- |
| `epoch change wakes a held reader` | The held frame is not yielded. After `currentEpoch` advances and the listener fires, `next()` yields it with no new hub input. |
| `dispose unsubscribes epoch inspection and hub events` | After `dispose()` the epoch and `hub.events` listener counts are 0. Later notifications start no timer and touch no cache. |
| `subscribe forwards retention and a failed subscribe retries it` | The inner `subscribe` receives `{retention: 604800}`. After a first call that throws, the retry forwards the same retention. |
| `changed retention on an armed topic is forwarded` | `retention: 1209600` reaches the inner hub once. An identical third call does not. |
| `a failed changed subscribe never caches the old retention` | 604800 succeeds, then 1209600 throws (response lost). A new 604800 reaches the inner hub. |
| `concurrent subscribes are serialised in call order` | Inner `subscribe` is controlled by deferreds. With two calls (604800, then 1209600), the second inner call has not started while the first is pending. After both settle the recorded retention is 1209600, and an identical call is a no-op. |
| `a hub reconnect event clears retention memory` | After `events` emits `connected`, an identical subscribe reaches the inner hub. |
| `a reconnect during an in-flight subscribe leaves nothing cached` | Start a subscribe (deferred), emit `connected`, then resolve it. An identical subscribe still reaches the inner hub. |
| `an ended drain clears retention memory` | After the inner receive stream ends, an identical subscribe reaches the inner hub. |
| `uninspectable and malformed frames pass through` | When `inspectEpoch` returns `undefined` or throws, the frame is yielded in order. |
| `a replayed acknowledged sequence never reaches the reader` | After `ack('s1')`, a redelivered `s1` is acked again and skipped. |

- [ ] **Step 2: Run** `kfocus @kumiai/hub-client test/buffered-peer-hub-view.test.ts`. Expected: FAIL, module missing.
- [ ] **Step 3: Implement** both modules and their exports.
- [ ] **Step 4: Run** the test file. Expected: PASS.
- [ ] **Step 5: Mutation check.** Keeping the cache entry on failure must turn the failed-changed row RED. Dropping the serialisation must turn the concurrent row RED. Dropping the generation fence must turn the in-flight reconnect row RED. Restore and confirm GREEN.
- [ ] **Step 6: Docs.**
  - README section covering:
    - the view is a prefilter only, and MLS still authorises;
    - it sits before decryption;
    - the retention rules;
    - disposal.
  - Changeset paragraph covering the new exports and the dependency on hub-tunnel.
- [ ] **Step 7: Verify.** `kunit @kumiai/hub-client`, `kpackageTypes @kumiai/hub-client`, `kbuild`, then `ktypes` (Cached: 0).
- [ ] **Step 8: Commit** `feat(hub-client): lift buffered peer hub view with injected epoch inspection`.

### Task 6: Registry epoch inspection and assembled encrypted tunnel _(2.3e-dependent)_

**Files:** Create `packages/mls-rpc/src/buffered-epochs.ts` and `tests/integration/test/encrypted-tunnel.test.ts`. Modify `packages/mls-rpc/src/index.ts` and `packages/mls-rpc/README.md`.

**Interfaces:**
- Consumes:
  - Task 5's `createBufferedPeerHubView`.
  - `GroupEpochRuntime` (`packages/mls-rpc/src/registry/types.ts:44-47`).
  - `readMessageEpoch` (`@kumiai/mls`).
  - `MLSEncryptor` (`packages/mls-rpc/src/mls-encryptor.ts:16-21`, params `{access, sourceWire, peerDID, role}`) and `registry.sourceWire(key)`.
  - `createEncryptedHubTunnelTransport` (`@kumiai/hub-tunnel`).
  - `createRegistryLeaseFixture(mode, 'welcome')` with `peerAccess`/`peerSourceWire`, as used at `packages/mls-rpc/test/mls-encryptor.test.ts:30-51`.
  - `createWireHub` (`tests/integration/test/log-hub-over-wire.ts:102`).
- Produces:

```ts
export function createBufferedEpochInspection(runtime: GroupEpochRuntime): {
  inspectEpoch(ciphertext: Uint8Array): bigint | undefined
  currentEpoch(): number | null
  onEpochChanged(listener: () => void): () => void
}
```

  - The return type is structural, so mls-rpc gains no hub-client dependency.
  - `currentEpoch` returns `runtime.snapshot()?.epoch ?? null`.
  - `onEpochChanged` adapts `runtime.onEpochChanged`.
  - `inspectEpoch` returns `readMessageEpoch(bytes)`, or `undefined` if that throws.
- Wiring order on each side. The tests assert it and the README documents it:
  1. `view = createBufferedPeerHubView({hub, peerDID, groupID, epochs: createBufferedEpochInspection(access.runtime)})`
  2. `encryptor = new MLSEncryptor({access, sourceWire, peerDID, role})`
  3. `transport = createEncryptedHubTunnelTransport({hub: encryptor.trackPublish(view), encryptor, groupID, ...})`
  4. `unwatch = encryptor.watchPeerRemoval(() => transport.dispose())`
  5. Disposal runs `unwatch()`, `await transport.dispose()`, `view.dispose()`, `encryptor.clear()`.

- [ ] **Step 1: Write the failing tests** in `encrypted-tunnel.test.ts`.
  - Loop over `for (const mode of ['real-mls', 'double'])`.
  - Members come from `createRegistryLeaseFixture(mode, 'welcome')`, with background maintenance gated where the fixture supports it.
  - Connect them over `createWireHub()`, with an Enkaku client and server across the tunnel.

| Test | Assertions |
| --- | --- |
| `request and reply cross the encrypted tunnel / ${mode}` | The reply matches. The `access.receive` input lengths sum to the number of delivered frames. |
| `sequential rotation keeps the tunnel / ${mode}` | Rotate mid-session. A second request on the same session succeeds, and the close callback never runs. |
| `peer removal closes the tunnel once / ${mode}` | After the dialer's committed removal, the close callback runs exactly once and an outstanding request rejects. |
| `incarnation switch closes the tunnel once / ${mode}` | Uses the switch helper from `mls-encryptor.test.ts:543`. The close callback runs once and the next request rejects. |
| `real MLS future frame wakes on commit and opens once` (real-mls only) | A frame sealed at E+1 before the receiver installs E+1 is not passed to `receive`. After install it is delivered once, with one `receive`. |
| `ephemeral tunnel traffic opens no provider transaction / ${mode}` | Drain lease maintenance and take the counter baseline as `mls-encryptor.test.ts:281-290` does. The session opens 0 transactions. |

- [ ] **Step 2: Run** `kfocus @kumiai/integration-tests test/encrypted-tunnel.test.ts`. Expected: FAIL, `createBufferedEpochInspection` missing.
- [ ] **Step 3: Implement** `buffered-epochs.ts` and its export. Add the README wiring paragraph under "Application leases and ephemeral crypto".
- [ ] **Step 4: Run.** Expected: PASS in both modes. In double mode `inspectEpoch` returns `undefined`, so the view passes frames straight through.
- [ ] **Step 5: Mutation check.** A `currentEpoch` that always returns `null` must turn the future-frame row RED. Omitting `watchPeerRemoval` must turn the removal row RED. Restore and confirm GREEN.
- [ ] **Step 6: Verify.** `kunit @kumiai/mls-rpc`, `kpackageTypes @kumiai/mls-rpc`, `kbuild`, the full `kintegration`, then `ktypes` (Cached: 0).
- [ ] **Step 7: Commit** `feat(mls-rpc): registry epoch inspection for the buffered hub view`.

### Task 7: Run remaining hub runners on real backends _(2.3e-dependent)_

**Files:** Modify `packages/hub-store/test/purge-race-conformance.test.ts` and `tests/integration/test/hub-log-conformance.test.ts`.

**Interfaces:**
- Consumes:
  - `testHubStorePurgeRaceConformance` (`hub-conformance/src/purge-race.ts:21`).
  - `testAckConformance` (`log-hub.ts:791`). Its params require `redeliver` (`log-hub.ts:659-666`).
  - `createWireLogHub` and its `reconnect(did)` (`hub-log-conformance.test.ts:29-31`, `:168`).
- Already executed, recorded with no new route:
  - `testHubPublishIDConformance`, through `testHubStoreConformance`, on memory and SQL.
  - `testMailboxHubConformance`, through `testLogHubConformance`, over the HubClient wire (`hub-log-conformance.test.ts:163`).

| Route | Runner | New real target |
| --- | --- | --- |
| R1 | testHubStorePurgeRaceConformance | hub-store node-sqlite (today Postgres only, `:14`) |
| R2 | testAckConformance (adds the mailbox-ack witness; log ack already runs at `hub-log-conformance.test.ts:171`) | `createWireLogHub`, with `redeliver: ({hub, subscriberDID}) => hub.reconnect(subscriberDID)` (`log-hub.ts:653-666`) |

- [ ] **Step 1: Add both consumers.**
- [ ] **Step 2: Run.** A failure means a real hub does not conform. Fix hub-server or hub-store with the row as RED, never the runner.
  If R1's precondition cannot hold on node-sqlite (one writer connection), stop and report it with the runner line. That is a user decision; never add a skip.
- [ ] **Step 3: Verify.** `kunit @kumiai/hub-store` with `CI=true` (Postgres must run), `kbuild`, then `kfocus @kumiai/integration-tests test/hub-log-conformance.test.ts`.
- [ ] **Step 4: Commit** `test(hub): run purge-race on sqlite and ack contracts over the hub wire`.

### Task 8: Add mls-rpc double modes to real-only runners _(2.3e-dependent)_

**Files:**
- Modify `packages/mls-rpc/test/ports-conformance.test.ts:242`, `ports-conformance-transactional.test.ts:202`, `control-safety-conformance.test.ts:40,292-297` and `recovery-absence-conformance.test.ts:39-41`.
- Modify `packages/mls-rpc/test/fixtures/captured-recovery.ts:356` (`createRosterAbsenceRealFixture`).
- Add the double seeds those consumers need.

**Interfaces:**
- Consumes the existing registry seeds for `mode: 'real-mls' | 'double'` (`makeStorageSeed`, `restoreMemoryControlHandle`).
- Produces `createRosterAbsenceFixture(mode: 'real-mls' | 'double', scenario, transactional, ownership)` in `captured-recovery.ts`. `createRosterAbsenceRealFixture(...)` stays, as `createRosterAbsenceFixture('real-mls', ...)`.

| Route | Runner | Add |
| --- | --- | --- |
| R3 | testGroupMLSConformance (direct) | mls-rpc `double` mode beside real |
| R4 | testGroupMLSConformance (transactional) | mls-rpc `double` mode beside real |
| R5 | runControlSafetyContract | a `double` seed for the `real` and `transactional` loops (`:40` hardcodes `mode:'real-mls'`) |
| R6 | testRosterAbsenceConformance | `double` × ordinary/transactional × ownership supplied/absent, through the new fixture |

- [ ] **Step 1: Add the fixture mode and the loops.**
- [ ] **Step 2: Run.** Every failure means the double is more permissive than real MLS. Fix the double with the row as RED, and run `kunit @kumiai/rpc` too because the doubles are shared.
  A row stays real-only only through a classification row: test name, spec clause, the real-MLS artifact the double cannot produce, and the reviewer's ruling. With no classification row, no row is real-only.
- [ ] **Step 3: Verify.** `kunit @kumiai/mls-rpc` and `kunit @kumiai/rpc`, then `kpackageTypes` for both.
- [ ] **Step 4: Commit** `test(mls-rpc): run GroupMLS, control-safety and absence contracts on the double`.

### Task 9a: Ownership-context modes for registry and control-input runners _(2.3e-dependent)_

**Files:** Modify `packages/mls-rpc/test/registry-conformance.test.ts:12-13` and `control-safety-inputs.test.ts:8-9`.

**Interfaces:** Consumes the loop pattern of `registry-crash.test.ts:7-8`. Produces no new API.

| Route | Runner | Combinations |
| --- | --- | --- |
| R7 | testRegistryConformance | real/double × ownership supplied/absent (4) |
| R8 | testControlSafetyInputConformance | real/double × its two boundaries × ownership supplied/absent (8) |

- [ ] **Step 1: Add the ownership loops** and pass the context into each fixture.
- [ ] **Step 2: Run.** A failure in only one mode is a real defect: fix it with a RED test first.
  Without an ownership context, reentrancy after an await is undetectable (D8). That row asserts the documented limit, as `ownership-phases.ts` does.
- [ ] **Step 3: Verify.** `kunit @kumiai/mls-rpc`, then `kpackageTypes @kumiai/mls-rpc`.
- [ ] **Step 4: Commit** `test(mls-rpc): run registry and control-input contracts in both ownership modes`.

### Task 9b: Ownership-context modes for commit-once and registry crypto runners _(2.3e-dependent)_

**Files:**
- Modify `packages/mls-rpc/test/control-crash.test.ts:22-24` and `registry-crypto-conformance.test.ts:19,101,106,122`.
- Modify `packages/mls-rpc/test/fixtures/registry-crypto.ts:169,205` and `packages/mls-rpc/test/fixtures/storage-persistence.ts:1682,1789`.

**Interfaces:**
- Consumes `createRegistryCryptoGroup(..., {ownershipContext})` (`registry-crypto.ts:29-38`, which already accepts it).
- Produces these fixture signatures. Callers that pass `'gated'` positionally migrate in this task.
  - `createRegistryCryptoFixture(mode, id, options?: {backgroundMaintenance?: 'gated'; ownershipContext?: OwnershipContextPort})`
  - `createRegistryPendingCryptoFixture(mode, id, options?: same)`
  - `runControlSlotGuards(mode, ownership?: 'supplied' | 'absent')`
  - `runControlProofConflict(mode, stage, ownership?: 'supplied' | 'absent')`

| Route | Runner | Combinations |
| --- | --- | --- |
| R9 | testCommitOnceConformance (`control-crash`) | real/double × ownership supplied/absent through the two helpers (4) |
| R10 | testRegistryCryptoConformance (`:101`) | real/double × supplied/absent (4) |
| R11 | testGroupCryptoConformance (registry, `:106`) | real/double × supplied/absent (4) |
| R12 | testPendingGroupCryptoConformance (registry, `:122`) | real/double × supplied/absent (4) |

- [ ] **Step 1: Thread the parameters** through the fixtures and helpers, and add the loops.
- [ ] **Step 2: Run.** Apply the same rule as Task 9a Step 2.
- [ ] **Step 3: Verify.** `kunit @kumiai/mls-rpc`, then `kpackageTypes @kumiai/mls-rpc`.
- [ ] **Step 4: Commit** `test(mls-rpc): run commit-once and registry crypto contracts in both ownership modes`.

### Task 10: Ownership-context modes inside shared runners _(2.3e-dependent)_

**Files:** Modify `packages/rpc-conformance/src/device-storage.ts:805`, `handler-completion.ts:80`, `handler-batching.ts:14` and `packages/mls-rpc/test/handler-batching-conformance.test.ts:17,32-33`.

**Interfaces:** Runner params stay the same. Each runner loops over both modes internally, as `ownership-phases.ts:1888` does. The supplied mode uses the consumer's `ownershipContext` factory; the absent mode leaves it out.

| Route | Runner | Change |
| --- | --- | --- |
| R13 | testDeviceStorageConformance | ordinary calls already run without a context; extend the supplied-only checks from `:805` to run in both modes |
| R14 | testHandlerCompletionConformance | loop supplied/absent |
| R15 | testHandlerBatchingConformance | loop supplied/absent |

- [ ] **Step 1: Add the internal loops.**
- [ ] **Step 2: Run** `kfocus @kumiai/mls-rpc test/storage-conformance.test.ts test/handler-batching-conformance.test.ts`. Fix any failure that appears in only one mode, RED first.
- [ ] **Step 3: Verify.** `kbuild`, `kunit @kumiai/mls-rpc`, `kunit @kumiai/rpc`, then `ktypes` (Cached: 0).
- [ ] **Step 4: Commit** `test(rpc-conformance): loop ownership modes in device storage and handler runners`.

### Task 11: Re-witness current-move app delivery with real MLS frames (I3) _(2.3e-dependent)_

**Files:** Modify `packages/mls-rpc/test/hub-migration.test.ts` (the family at `:100-225`). Create `tests/integration/test/current-move-app-frames.test.ts`.

**Interfaces:** Consumes the same calls as `hub-migration.test.ts:101`: `createRegistryCryptoGroup(mode, ...)`, registry `createGroupCrypto`, `createGroupPeer` with `ports(key).cursor`, and `safety.recover(key, {mode:'resync', target})`. Also consumes `createWireHub`.

| Test | Assertions |
| --- | --- |
| `moved current device receives app frames from a fresh hub over registry crypto / ${mode} / restart mid move` (mls-rpc) | Reconstruct after the move is persisted and before the peer restarts. The cursor is cleared, as at `:220`. Frames from before and after the move are each delivered once, through registry crypto. The `openBatch` input count equals the delivered frames. |
| `current move over real hub-server wire delivers real MLS app frames` (integration, real-mls) | The source and destination are separate `createWireHub()` instances. The moved device reads destination frames from the oldest retained position, and no frame at a colliding position is skipped. |

- [ ] **Step 1: Write the tests and run them.** If they pass immediately, prove they are sensitive: skip `IncarnationStores.cursor.clear()` in the move transaction, expect RED, then restore.
- [ ] **Step 2: Verify.** `kunit @kumiai/mls-rpc`, then the full `kintegration`.
- [ ] **Step 3: Commit** `test: re-witness current move delivery with real MLS app frames`.

### Task 12: HTTP hub adapter with injected server DID and hub contracts over HTTP _(2.3e-dependent)_

**Files:** Modify `tests/integration/test/log-hub-over-wire.ts` and `tests/integration/test/hub-log-conformance.test.ts`. Create `tests/integration/test/fixtures/http-hub.ts` and `tests/integration/test/http-hub.test.ts`.

**Interfaces:**
- Consumes:
  - `createHubServer` (`packages/hub-http/src/server.ts:19`). `HubPluginParams` includes `store?: HubStoreOptions` and the `CreateHubParams` `authorize`.
  - `ClientTransport` (`@enkaku/http-fetch`) and `HubClient`.
- Produces:

```ts
// log-hub-over-wire.ts
export function hubOverClient(params: { client: HubClient; disconnect: () => Promise<void> }): WireConnection
// fixtures/http-hub.ts
export type HttpHub = {
  url: string
  serverDID: string
  connect(identity: OwnIdentity, options?: { serverID?: string }): WireConnection & { client: HubClient }
  stop(): Promise<void>     // server down, sqlite file and port kept
  restart(): Promise<void>  // same identity, sqlite file and port
  dispose(): Promise<void>
}
export function startHttpHub(params?: {
  rateLimit?: { windowMs: number; limit: number } | false // default false
  store?: HubStoreOptions
  authorize?: AuthorizeHook
}): Promise<HttpHub>
```

- `connect` builds `new HubClient({client: new Client({transport: new ClientTransport({url: `${url}/hub`}), identity, serverID: options?.serverID ?? serverDID})})`. The server DID is injected and never discovered (spec:948).
- The backend is node-sqlite in a fresh `mkdtemp` directory, as `hub-http.test.ts:38-51` does, with `purge: false` and `hostname: '127.0.0.1'`.
- `createWireHub` is rebuilt on `hubOverClient` and behaves as before.
- `hub-log-conformance.test.ts` gets a connection factory (`'direct' | 'http'`) for its LogHub adapter. Its `reconnect(did)` replaces that DID's connection and also serves as `redeliver: ({hub, subscriberDID}) => hub.reconnect(subscriberDID)`.

| Route | Runner over HTTP |
| --- | --- |
| R16 | testLogHubConformance (includes the mailbox clauses) |
| R17 | testAckConformance (mailbox ack and log ack) |
| R18 | testTopicAuthorizationConformance, through `startHttpHub({authorize})` |

- [ ] **Step 1: Write the failing tests** in `http-hub.test.ts`, and add R16-R18:

| Test | Assertions |
| --- | --- |
| `publish, fetch and push delivery cross HTTP with an injected server DID` | As `wire-hub-smoke.test.ts:12-51`, but over `startHttpHub`. |
| `wrong injected server DID fails closed` | Use a client whose `serverID` is another identity's DID. `publish`, `subscribe`, `fetchTopic` and the first `receive` read all reject. A correct client then sees no messages and no subscription for that topic. |
| `publishID retry over HTTP returns the original sequenceID` | The second publish resolves to the first `sequenceID`. The result has no `deduped` key (spec:872). Fetch shows one entry. |
| `restart keeps log entries and accepts reconnecting clients` | After `restart()`, a new `connect` fetches the earlier entries. |

- [ ] **Step 2: Run.** Expected: FAIL, fixture missing.
- [ ] **Step 3: Implement** the fixture, the extraction and the factory parameter.
- [ ] **Step 4: Run** `kfocus @kumiai/integration-tests test/http-hub.test.ts test/hub-log-conformance.test.ts test/wire-hub-smoke.test.ts`. Expected: PASS.
  A contract that fails only over HTTP points to a transport defect: fix it in hub-http or hub-client with the row as RED.
- [ ] **Step 5: Verify.** `kbuild`, then the full `kintegration`.
- [ ] **Step 6: Commit** `test(integration): real HTTP hub with injected server DID and hub contracts`.

### Task 13: HTTP member fixture, invite/join and durable send with proof _(2.3e-dependent)_

**Files:** Create `tests/integration/test/fixtures/http-member.ts` and `tests/integration/test/http-smoke.test.ts`. Modify `tests/integration/package.json`: add `"@kumiai/mls-hub": "workspace:^"` to `devDependencies` (it is missing today), then run `pnpm install`.

**Interfaces:**
- Consumes Task 12's `HttpHub`.
- Production behaviour comes **only from package entry points**:
  - `@kumiai/mls-rpc`: `createGroupHandleRegistry`, `createRegistryPeer`, `createRegistryGroupMLS`, `createGroupSafety`, `createRegistryAppPublication`, `createCheckpointService`, `createHandlerCompletion`, `createGroupCrypto`, `createControlBuildPort`.
  - `@kumiai/mls-rpc/testing`: `createMemoryTransaction`, `createMemoryDevicePersistence`, `createMemoryPackageStores`.
  - `@kumiai/mls-hub`: `createKeyPackagePool`, `createLastResortProvisioner`, `openWelcome`, `judgeWelcomeAdmission`.
  - `@kumiai/mls` and `@kumiai/rpc`.
- Test-only helpers may come from `packages/*/test/fixtures`, for example `createDeterministicAtRestCodec`.
- **Nothing is imported from `packages/*/src`.** If a host step has no public export, stop with BLOCKED and name the export. Adding exports is a user decision.
- Invitation flow:
  1. The inviter calls `const {invite} = await access.createInvite({recipientDID, permission})` (`CreateInviteResult` is `{invite}`) and keeps `invite` under the operation ID.
  2. The inviter runs `peer.commit({id, kind: 'invite', revokes: false, body})`. Its `createControlBuildPort({resolveBuild})` returns `{kind: 'invite', keyPackage, invite}`, with the key package fetched through `HubClient.fetchKeyPackages` over HTTP.
  3. `deliverWelcome(obligation)` publishes `obligation.welcome` to the invitee's mailbox topic over HTTP.
  4. The spec gives the `Invite` object no wire format. It reaches the invitee in process, standing in for the app's own channel.
  5. `acceptWelcomes()` drains the mailbox, then runs `openWelcome([pool, lastResort], {identity, invite, welcome})`, `judgeWelcomeAdmission` and `registry.seed(group, {packageUse})`. This follows the mls-hub README as 2.3e T15a updates it.
- Produces:

```ts
export type HttpMember = {
  identity: OwnIdentity
  registry: GroupHandleRegistry
  safety: GroupSafety
  createGroup(groupID: string): Promise<GroupKey>
  invite(groupID: string, invitee: HttpMember): Promise<void>
  acceptWelcomes(): Promise<Array<GroupKey>>
  start(groupID: string): Promise<RegistryPeer>
  send(groupID: string, text: string, id?: string): Promise<void> // id = semantic message identity
  received(groupID: string): Array<{ id: string; text: string; epoch: number; incarnation: number; senderDID: string }>
  outboxEvents(groupID: string): Promise<Array<{ kind: 'accepted' | 'published' | 'failed'; topicID?: string }>>
  outboxEntries(groupID: string): Promise<Array<{ seq: number; status: string }>>
  rows(): MemoryStoreRows
  dispose(): Promise<void>
}
export function createHttpMember(params: {
  hub: HttpHub
  name: string
  identity?: OwnIdentity // reuse on reconstruction; default randomIdentity()
  atRest?: AtRestCodec   // reuse on reconstruction; default createDeterministicAtRestCodec()
  rows?: MemoryStoreRows // reconstruct from committed rows
}): Promise<HttpMember>
```

The `received` handler deduplicates by `id`, the host's semantic identity (spec:884).

- [ ] **Step 1: Write the failing tests:**

| Test | Assertions |
| --- | --- |
| `invite, join and durable send over HTTP` | The joiner installs incarnation 1 at the inviter's epoch E. The joiner's ordinary package has a receipt, so it is burned. The inviter sends `hello`, and the joiner's `received` is `[{text:'hello', epoch:E, incarnation:1, senderDID: inviter}]`. The outbox events are `accepted` then `published`, carrying the sealed topicID. After finalisation, the entry and its obligation are gone. Hub fetch shows one entry. |
| `certified publication is not republished after restart` | Reconstruct the inviter from `rows()`. No second hub entry appears and no outbox entry remains. |

- [ ] **Step 2: Run** `kfocus @kumiai/integration-tests test/http-smoke.test.ts`. Expected: FAIL, fixture missing.
- [ ] **Step 3: Implement the fixture,** following the README host examples that `readme-persistence.test.ts` compiles. Poll only on post-state; no fixed sleeps.
- [ ] **Step 4: Run.** Expected: PASS.
- [ ] **Step 5: Mutation check.** Seeding with `packageUse: null` must turn the receipt assertion RED. Restore and confirm GREEN.
- [ ] **Step 6: Verify.** The full `kintegration`.
- [ ] **Step 7: Commit** `test(integration): HTTP smoke invite, join and durable send`.

### Task 14: HTTP smoke under rate limiting

**Files:** Modify `tests/integration/test/http-smoke.test.ts`.

**Interfaces:** Consumes Task 12's `startHttpHub({rateLimit})` and Task 13's `HttpMember`.

- [ ] **Step 1: Write the test** `rate-limited pulls degrade to non-delivery`.
  - Set up a hub with `rateLimit: {windowMs: 2000, limit: 20}` and send a burst of 10 messages.
  - While 429s occur (observed with a fetch spy over `ClientTransport`):
    - no member has a hold or condition (`safety.status`);
    - `registryPeer.status().kind` is never `failed`;
    - no `failed` outbox event appears.
  - After the window, every message is received exactly once.
- [ ] **Step 2: Run.** If the test fails because a 429 is classed as a durable fault, the threat model is broken. Fix the classifying code with this row as RED.
- [ ] **Step 3: Verify.** The full `kintegration`.
- [ ] **Step 4: Commit** `test(integration): HTTP rate limiting degrades to non-delivery`.

### Task 15: HTTP smoke rotation and directed tunnel

**Files:** Modify `tests/integration/test/fixtures/http-member.ts` and `tests/integration/test/http-smoke.test.ts`.

**Interfaces:**
- Consumes:
  - Task 13's `HttpMember`.
  - Task 6's wiring order and `createBufferedEpochInspection`.
  - Task 5's `createBufferedPeerHubView`.
- Adds to `HttpMember`:
  - `rotate(groupID: string): Promise<void>`. It runs `peer.commit({id, kind: 'rotation', revokes: false, body: new Uint8Array()})`, with `resolveBuild` returning `{kind: 'rotation'}`.
  - `tunnel(groupID: string, peer: HttpMember): Promise<{ request(text: string): Promise<string>; close(): Promise<void> }>`. It is wired exactly as in Task 6, over the member's HTTP connection.

- [ ] **Step 1: Write the failing tests:**

| Test | Assertions |
| --- | --- |
| `rotation advances every member and keeps durable delivery` | After `rotate`, both members are installed at E+1. A send after the rotation arrives with `epoch: E+1`. A send sealed before it arrives with `epoch: E`. |
| `directed tunnel survives sequential rotation over HTTP` | Open a tunnel and make a request, then rotate. A second request on the same tunnel succeeds, and the close callback never runs. |

- [ ] **Steps 2-4:** Run (FAIL), implement, run again (PASS).
- [ ] **Step 5: Verify.** The full `kintegration`.
- [ ] **Step 6: Commit** `test(integration): HTTP smoke rotation and directed tunnel`.

### Task 16: HTTP smoke fork halt and manual resync to a second hub

**Files:** Modify `tests/integration/test/fixtures/http-member.ts` and `tests/integration/test/http-smoke.test.ts`.

**Interfaces:** Consumes:
- `GroupSafety` (`packages/mls-rpc/src/safety.ts:72`; mls-rpc README sections "Durable group safety" and "Hub migration"):
  - `reportFork(key, evidence)`;
  - `status(key)`;
  - `epochAuthenticator(key)`;
  - `recover(key, {mode: 'resync', target: {targetID, hub, commitTopicID}})`.
- `SendNotAdmissibleError` (`@kumiai/rpc`). Peer sends refuse with `new SendNotAdmissibleError('fork-halted')` (`packages/rpc/src/app-outbox.ts:160-161`, `packages/rpc/src/peer.ts:6508-6522`, pinned by `packages/rpc/test/peer-safety-gates.test.ts:91-103`). Direct registry crypto and control operations still use `GroupSafetyHeldError`.

- [ ] **Step 1: Write the failing tests:**

| Test | Assertions |
| --- | --- |
| `host fork report halts sends over HTTP` | The joiner reports a fork with authenticator evidence. `status.hold` is the app-report halt. Durable dispatch and ephemeral sends reject with `SendNotAdmissibleError('fork-halted')`, and no outbox entry is written. Handlers that were already open still complete. The halt survives reconstruction from `rows()`. |
| `manual resync moves both members to a second HTTP hub` | The inviter, which has no hold, moves current to hub B. The halted joiner calls `recover` with the call-time target on hub B and installs incarnation 2 with no holds. The source halt and evidence remain in history. A send on hub B reaches both members. Hub A receives no destination publication. |

- [ ] **Steps 2-4:** Run (FAIL), implement, run again (PASS).
- [ ] **Step 5: Verify.** The full `kintegration`.
- [ ] **Step 6: Commit** `test(integration): HTTP smoke fork halt and manual resync`.

### Task 17: HTTP smoke stranded resync, outage and reconstruction

**Files:** Modify `tests/integration/test/fixtures/http-member.ts` and `tests/integration/test/http-smoke.test.ts`.

**Interfaces:** Consumes Task 13's `rows()` and `createHttpMember({rows})`, and Task 12's `stop()` and `restart()`. Adds `HttpMember.dropPublishResponses(): void`. From then until the member is disposed, each hub `publish` reaches the server and is stored, then the call throws as if the response was lost. In-process retries reuse the publishID, so the hub deduplicates them, and the sender never gains proof. Also adds `HttpMember.loseState(groupID: string): void`. It deletes the incarnation's sealed state row from the committed rows and keeps the recovery trust, following spec:2905: "unreadable source state with readable trust retires to a fresh incarnation".

- [ ] **Step 1: Write the failing tests:**

| Test | Assertions |
| --- | --- |
| `lost local state resyncs automatically from retained trust over HTTP` | Reconstruct the joiner after `loseState`. With no manual action, it installs incarnation n+1 with a fresh leaf at the inviter's epoch. Sends resume and arrive. The old Welcome still refuses, because the spent set is kept. |
| `hub outage retries identical bytes in process` | `stop()`, then `send`. The entry gets no `failed` event, and no hold or condition appears. Then `restart()` with the same processes. The hub stores exactly one entry, with the publishID of the first attempt, and the receiver gets it once. |
| `restart reseals an unproven send and the receiver keeps one message` | `dropPublishResponses()`, then `send('m', 'x', 'id-1')`. Poll until the hub holds one copy and the entry is still unproven, then dispose the sender and reconstruct it from `rows()` with the same `identity` and `atRest`. The entry republishes under a publishID different from the first attempt's (spec:866-867), so the hub holds two copies. The receiver's handler is called for both, and its `received` has exactly one `id-1`. Mutation: disable the fixture's id dedup, which makes the row RED. |
| `full reconstruction resumes from committed rows` | Dispose both members, restart the hub, and reconstruct both from `rows()`. Incarnation, epoch, outbox entries, cursor and `safety.status` all equal their values before the restart. The next send arrives. |

- [ ] **Steps 2-4:** Run (FAIL), implement, run again (PASS).
- [ ] **Step 5: Mutation check.** A reconstructed member that drops its recovery trust must turn the automatic-resync row RED. Restore and confirm GREEN.
- [ ] **Step 6: Verify.** The full `kintegration`, run twice.
- [ ] **Step 7: Commit** `test(integration): HTTP smoke stranded resync, outage and reconstruction`.

### Task 18: Smoke stability loop

**Files:** None unless the loop fails.

- [ ] **Step 1:** Run `kloop @kumiai/integration-tests test/http-smoke.test.ts 10` and `kloop @kumiai/integration-tests test/http-hub.test.ts 10` while `kunit @kumiai/mls-rpc` runs concurrently. Expected: 10/10. A failure goes back to the task that owns the test, under the flake rules in Global Constraints.

### Task 19: Phase-end sweep, docs and carry-forward _(2.3e-dependent)_

**Files:**
- Modify `docs/agents/architecture.md` to record that hub-client owns the buffered view.
- Modify the READMEs if not already done, and `.changeset/spec-p-storage-foundation.md`.
- Create `docs/superpowers/plans/2026-11-??-spec-p-2-4-carry-forward.md`.
- If U1 is approved: add the spec's r30 history line and update its interface block.

- [ ] **Step 1: Reconcile the manifest.**
  - Run the two `rg` commands from the 2.3e verification protocol (`2026-11-04-spec-p-2-3e-welcome-restore.md:239-241`).
  - Confirm that every route R1-R18 runs, and that the files `encrypted-tunnel`, `current-move-app-frames`, `http-hub` and `http-smoke` run.
  - In the carry-forward, record each runner × mode × ownership × backend combination, including runs inherited through nested runners.
- [ ] **Step 2: Full gate.**
  - `kbuild`, `ktypes` (Cached: 0) and `kcontracts`.
  - `kunit` for rpc, mls-rpc, mls, mls-hub, every hub-* package and broadcast.
  - `kintegration` with `CI=true`, with Postgres actually running.

  Expected: all green, no new skips.
- [ ] **Step 3:** Run `rtk proxy pnpm run lint` and inspect the diff.
- [ ] **Step 4: Write the carry-forward.** It records:
  - the gates not run here: provider faults (phase 3), SIGKILL (phase 6) and package stages (phase 4);
  - the flake rows that were not reproduced, with their commands;
  - the kubun adoption of the lift;
  - the merge-message note about `8bdfb683..10ad333e`.
- [ ] **Step 5: Commit** `docs: close phase 2 integration`.

## Decisions for the user

User decisions (2026-11-10): plan approved; U1 = amend the spec interface block with an r30 history line in Task 19; U2 = export `createBufferedEpochInspection` from `@kumiai/mls-rpc`.

- **U1 (spec drift).**
  - The spec's `MLSEncryptorParams` (spec:2668-2672) does not match the code (`mls-encryptor.ts:16-21`). It lacks the r29 `sourceWire`, and its `access` Pick lacks `key`.
  - The spec is also silent on keeping the buffered view's retention cache safe.
  - Recommendation: amend the interface block and add an r30 history line in Task 19. This is a docs-only change.
- **U2 (new export).** The spec does not name `createBufferedEpochInspection` in `@kumiai/mls-rpc`.
  - Recommendation: export it, because kubun needs exactly this adapter to adopt the lift.
- **U3 (carried).** The policy for past-retention catch-up loss (cf-2a obligation 3) is still undecided. It is not part of 2.4.
