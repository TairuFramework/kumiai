# Engine boundary Slice 1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give `@kumiai/mls` kumiai-owned read functions for the group state Kubun and B4c read today, and make `mergeReceiveState` safe: same-member preconditions and a monotonic handshake-reservation merge.

**Architecture:** New code that reads ts-mls state lives in a new folder `packages/mls/src/engine/`. `GroupHandle` and `group-state.ts` call it. No existing public signature changes. Moving the other 29 ts-mls-importing files and the lint rule is Slice 2.

**Tech Stack:** TypeScript, ts-mls 2.0.0, vitest, pnpm/turbo, Biome.

**Spec:** `docs/superpowers/specs/2026-12-02-engine-boundary-design.md` (§2, §4 "Merge", Slices).

**Branch:** `feat/engine-boundary` in `/Users/paul/dev/yulsi/kumiai.worktrees/engine-boundary`, stacked on unmerged PR #113 (`feat/ts-mls-2.0.0`). Rebase onto `main` once #113 merges.

## Global Constraints

- Follow `kigu:conventions`: `type` not `interface`, `Array<T>`, `#private`, `ID` casing, terse comments, no plan labels in code or test names.
- No existing public signature in any `@kumiai/*` package changes. Additions only.
- New `src/` code that imports `ts-mls` goes under `packages/mls/src/engine/`. Do not move existing files there in this slice.
- Map keys of `receiveGenerations()` and `receiveUnusedGenerations()` are tree NODE indices (leaf index × 2), matching Kubun's helpers.
- Accessor results are fresh copies. Mutating a returned `Map`, `Set` or array never changes handle state.
- `ProposalSender = { kind: 'member'; leafIndex: number } | { kind: 'nonMember' }`. ts-mls stores `senderLeafIndex: number | undefined`. `undefined` maps to `nonMember`.
- `GroupExtension = { type: number; data: Uint8Array }`, mapped from ts-mls `{ extensionType, extensionData }`.
- No `Reflect`, `defineProperty`, `Proxy`, deep-path or `createRequire` access. No `/testing` exports. Tests may import `../src/...` and `ts-mls` directly (owner-package tests).
- Run repo scripts as `rtk proxy pnpm run <script>`. Use `/usr/bin/grep`. No `sed -i`. No `--no-verify`.
- Each task's gate, before its commit: `rtk proxy pnpm exec turbo run test:types test:unit --filter=@kumiai/mls --force`, green with `Cached: 0`. Pair every vitest step with `test:types`.
- Single-file vitest runs use `rtk proxy pnpm exec vitest run --root packages/mls <file>`.
- Lint before staging: `rtk proxy pnpm run lint`.

## Rulings in this plan (from the spec's open edges)

- A reservation whose `epoch` differs from its state's epoch is **dropped** by the merge, not rejected. Every handshake commit moves the epoch, and ts-mls spreads unknown state fields on some paths, so stale-epoch rows can exist today.
- A reservation whose `generation` is above its OWN side's own handshake ratchet generation **throws** `GroupStateMismatchError` with field `'reservation'`. `reserveHandshakeGeneration` never writes that, so it is a corrupt row.
- One new error class covers merge preconditions and the summary epoch check: `GroupStateMismatchError`, field `'groupID' | 'epoch' | 'treeHash' | 'leafIndex' | 'reservation' | 'serializedEpoch'`.
- `pendingProposals()` reports a pending Add or Update (refused since ts-mls 2.0.0, so unreachable) as `{ kind: 'other', proposalType }` rather than throwing from a read.
- `readGroupStateSummary` decodes with today's v3 decode and adds the `SerializedGroupState.epoch` check. `deserializeGroupState` gains that check in Slice 2.

## Review Focus

1. Kubun merges a row and a live snapshot of the same epoch that came from different commits (a fork). Expect a `GroupStateMismatchError('treeHash')`, never a silent secret-tree fold across forks. Test in Task 1.
2. The live handle consumed a reservation but the consume persist failed, then a merge runs. Expect the merged reservation to stay consumed. Test in Task 1 (the repro).
3. A state with no own-leaf ratchet yet (fresh joiner that never sent). Expect `senderGeneration()` = 0 and a receive map without the own node. Test in Task 2.
4. A caller mutates a returned map. Expect handle state unchanged. Test in Task 2.
5. `SerializedGroupState.epoch` is `NaN`, fractional or above `Number.MAX_SAFE_INTEGER`. Expect `readGroupStateSummary` to throw `GroupStateMismatchError('serializedEpoch')`. Test in Task 4.

---

### Task 1: Same-member merge with a monotonic reservation

**Files:**
- Create: `packages/mls/src/engine/reservation.ts`
- Modify: `packages/mls/src/group-state.ts` (`mergeReceiveState`, lines 54-72)
- Modify: `packages/mls/src/errors.ts` (add `GroupStateMismatchError` after `ClientStateReservationError`)
- Modify: `packages/mls/src/index.ts` (export `GroupStateMismatchError` and `type GroupStateMismatchField`)
- Test: `packages/mls/test/group-state-merge.test.ts` (new)

**Interfaces:**
- Produces:
  - `type HandshakeReservation = { epoch: bigint; generation: number; consumed: boolean }` in `engine/reservation.ts` (same shape as `ClientState['handshakeReservation']` in `codec.ts`; import that type, do not redeclare it).
  - `ownHandshakeGeneration(state: ClientState): number` in `engine/reservation.ts`: `secretTree.leafNodes[leafIndex * 2]?.handshake.generation ?? 0`.
  - `mergeReservations(params: { epoch: bigint; durable: ClientState; volatile: ClientState; mergedGeneration: number }): HandshakeReservation | undefined` in `engine/reservation.ts`.
  - `type GroupStateMismatchField = 'groupID' | 'epoch' | 'treeHash' | 'leafIndex' | 'reservation' | 'serializedEpoch'`; `class GroupStateMismatchError extends Error` with `get field(): GroupStateMismatchField` and `get code(): 'GROUP_STATE_MISMATCH'`. Message: `` `Group state mismatch: ${field}` ``. Name `'GroupStateMismatchError'`.

- [ ] **Step 1: Write the failing tests**

Reuse the `twoMemberGroup` and `soloGroup` helper shapes from `test/group-state.test.ts` (copy them into the new file). Build crafted states by `deserializeGroupState(...).state`, setting or deleting `handshakeReservation`, then `encodeClientState`. Use `restoreGroup` to turn a crafted state into a handle when a test needs one. Persist callbacks capture `serializeGroupState(handle)`.

Tests (names verbatim) and their assertions:

```ts
test('a consumption that failed to persist stays consumed after merge', async () => {
  // alice: reserve (persist captures `durable`), then consume with a persist that throws.
  // volatile = serializeGroupState(alice).mlsState (in-memory consumed: true).
  const merged = deserializeGroupState(mergeReceiveState(durable, volatile)).state
  expect(merged.handshakeReservation).toEqual({ epoch: alice.epoch, generation: 1, consumed: true })
})
test('consumed on the durable side wins over an unconsumed volatile copy', ...)
  // durable = captured after a successful consume; volatile = captured at reserve time.
  // expect consumed: true, generation 1
test('a higher fresh reservation replaces a lower consumed one', ...)
  // reserve+consume (durable captured after consume, generation 1), reserve again (volatile, generation 2)
  // expect { generation: 2, consumed: false }
test('a reservation behind the merged handshake ratchet is dropped', ...)
  // durable: after first reserve (generation 1, unconsumed).
  // volatile: after consume + second reserve, with handshakeReservation deleted (ratchet at 2).
  // expect merged.handshakeReservation toBeUndefined(); ownHandshakeGeneration(merged) === 2
test('a reservation on one side only is kept', ...)
  // both orders: (durable has it, volatile not) and (volatile has it, durable not), ratchets equal
test('a reservation from another epoch is dropped', ...)
  // volatile reservation epoch set to state epoch - 1n (state at epoch >= 1)
  // expect merged.handshakeReservation toBeUndefined()
test('a reservation ahead of its own ratchet is refused', ...)
  // durable reservation generation = ownHandshakeGeneration(durable) + 1
  // expect(() => mergeReceiveState(...)).toThrow(GroupStateMismatchError), field === 'reservation'
test('states of different members are refused', ...)
  // alice durable, bob volatile (same group and epoch) -> field 'leafIndex'
test('states of different epochs are refused', ...)
  // bob before and after a commit -> field 'epoch'
test('states of different groups are refused', ...)
  // two solo groups -> field 'groupID'
test('forked states of the same epoch are refused', ...)
  // alice.clone() twice; each commits a different invite from the same epoch
  // -> equal epoch, different tree hash -> field 'treeHash'
```

The existing two merge tests in `test/group-state.test.ts` must stay green unchanged.

- [ ] **Step 2: Run to verify the new tests fail**

Run: `rtk proxy pnpm exec vitest run --root packages/mls test/group-state-merge.test.ts`
Expected: FAIL (`GroupStateMismatchError` missing; the first test sees `consumed: false`).

- [ ] **Step 3: Implement**

`mergeReceiveState` in `group-state.ts`:
1. Decode both sides with `decodeState` (unchanged error on undecodable bytes).
2. Compare, in this order, throwing `GroupStateMismatchError` on the first difference: `groupContext.groupId` (bytes) → `'groupID'`, `groupContext.epoch` → `'epoch'`, `groupContext.treeHash` (bytes) → `'treeHash'`, `privatePath.leafIndex` → `'leafIndex'`.
3. Fold secret trees as today.
4. Set `state.handshakeReservation = mergeReservations(...)` (delete the field when `undefined`), with `mergedGeneration` read from the folded tree.

`mergeReservations` algorithm:
1. For each side, take its reservation. Drop it if `reservation.epoch !== epoch`.
2. For each kept one, throw `GroupStateMismatchError('reservation')` if `generation > ownHandshakeGeneration(thatSide)`.
3. One left: keep it. Two: keep the higher `generation`; at equal generation, `consumed = a.consumed || b.consumed`.
4. Drop the result if `generation < mergedGeneration`.

Use `@sozai/*` byte comparison if one exists (check `kigu:stack-packages`). Otherwise reuse the module's existing equal-bytes helper.

- [ ] **Step 4: Run to verify the tests pass, then the gate**

Run: `rtk proxy pnpm exec vitest run --root packages/mls test/group-state-merge.test.ts test/group-state.test.ts`
Expected: PASS.
Then run the package `test:unit` and `test:types` gate (Global Constraints). Expected: green.

- [ ] **Step 5: Mutation check**

a. Temporarily make equal-generation merges keep the durable `consumed` flag instead of the OR.
b. Run the new test file. Expected: `a consumption that failed to persist stays consumed after merge` FAILS.
c. Restore the OR, rerun, expect PASS. Record both outputs in the task report.

- [ ] **Step 6: Commit**

```bash
git add packages/mls/src/engine/reservation.ts packages/mls/src/group-state.ts packages/mls/src/errors.ts packages/mls/src/index.ts packages/mls/test/group-state-merge.test.ts
git commit -m "fix(mls): keep handshake reservations monotonic across state merges"
```

---

### Task 2: Sender and receive accessors on GroupHandle

**Files:**
- Create: `packages/mls/src/engine/state-facts.ts`
- Modify: `packages/mls/src/group-handle.ts` (getters next to `get treeHash()`, around line 850)
- Test: `packages/mls/test/state-accessors.test.ts` (new)

**Interfaces:**
- Produces, in `engine/state-facts.ts` (each takes `state: ClientState`):
  - `ownLeafIndex(state): number`
  - `ownSenderGeneration(state): number` (own leaf's APPLICATION generation, 0 when the leaf has no node yet)
  - `receiveGenerations(state): Map<number, number>` (every non-null leaf node, own included: node index → application generation)
  - `receiveUnusedGenerations(state): Map<number, Set<number>>` (node index → keys of `application.unusedGenerations`)
  - `canAdvanceSender(state): boolean` (`groupActiveState.kind === 'active'` and no unapplied proposals)
- Produces on `GroupHandle`: `get ownLeafIndex(): number`, `senderGeneration(): number`, `receiveGenerations(): Map<number, number>`, `receiveUnusedGenerations(): Map<number, Set<number>>`, `get canAdvanceSender(): boolean`. Each delegates to the engine function over `this.#state`. Add a one-line doc comment to each; `canAdvanceSender`'s says a lapsed leaf still reports `true` and `advanceSenderGeneration` throws `LeafLapsedError` for it.

- [ ] **Step 1: Write the failing tests**

```ts
test('own leaf index is the member\'s leaf', ...)          // alice 0, bob 1
test('sender generation counts application frames sent', ...)
  // bob.senderGeneration() === 0 before sending; alice encrypts twice -> alice.senderGeneration() === 2
test('receive generations are keyed by node index', ...)
  // alice encrypts m0, m1; bob decrypts both -> bob.receiveGenerations().get(0) === 2
test('a skipped frame leaves its generation unused', ...)
  // alice encrypts m0, m1; bob decrypts only m1 -> bob.receiveUnusedGenerations().get(0) contains 0
test('a member that never sent has no own receive entry', ...)
  // fresh bob: receiveGenerations().has(2) === false, senderGeneration() === 0
test('returned maps are copies', ...)
  // mutate a returned Map and its Set; a second call returns the original values
test('a pending proposal blocks sender advance', ...)
  // createProposal remove (as in group-state.test.ts) -> restoreGroup -> canAdvanceSender === false
test('an active member can advance its sender', ...)          // alice.canAdvanceSender === true
test('a removed member cannot advance its sender', ...)
  // alice removes bob; bob processes the commit -> bob.canAdvanceSender === false
```

Cross-check each accessor against the raw state in the same test (for example `bob.receiveGenerations().get(0) === bob.state.secretTree.leafNodes[0]?.application.generation`).

- [ ] **Step 2: Run to verify they fail**

Run: `rtk proxy pnpm exec vitest run --root packages/mls test/state-accessors.test.ts`
Expected: FAIL (`senderGeneration is not a function`).

- [ ] **Step 3: Implement the engine functions and the getters**

- [ ] **Step 4: Run the tests, then the package gate**

Expected: PASS, then green `test:unit` and `test:types`.

- [ ] **Step 5: Commit**

```bash
git add packages/mls/src/engine/state-facts.ts packages/mls/src/group-handle.ts packages/mls/test/state-accessors.test.ts
git commit -m "feat(mls): add sender and receive state accessors to GroupHandle"
```

---

### Task 3: Pending proposals as kumiai types

**Files:**
- Create: `packages/mls/src/engine/proposals.ts`
- Modify: `packages/mls/src/types.ts` (add the public types)
- Modify: `packages/mls/src/group-handle.ts` (method `pendingProposals()`)
- Modify: `packages/mls/src/index.ts` (export `type GroupExtension`, `type ProposalSender`, `type PendingProposal`)
- Test: `packages/mls/test/pending-proposals.test.ts` (new)

**Interfaces:**
- Produces in `types.ts`, verbatim:

```ts
export type GroupExtension = { type: number; data: Uint8Array }
// ts-mls keeps only a leaf index, or none, for a proposal's sender.
export type ProposalSender = { kind: 'member'; leafIndex: number } | { kind: 'nonMember' }
export type PendingProposal =
  | { kind: 'remove'; removed: number; sender: ProposalSender }
  | { kind: 'groupContextExtensions'; extensions: Array<GroupExtension>; sender: ProposalSender }
  | { kind: 'psk' | 'reinit' | 'externalInit'; sender: ProposalSender }
  | { kind: 'other'; proposalType: number; sender: ProposalSender }
```

- Produces in `engine/proposals.ts`: `toPendingProposals(proposals: UnappliedProposals): Array<PendingProposal>`. Order: `Object.values` order of the record. Mapping by `proposalType`: 3 → `remove`, 7 → `groupContextExtensions`, 4 → `psk`, 5 → `reinit`, 6 → `externalInit`, anything else (including 1 and 2) → `other`. Extension `data` is a copy.
- Produces on `GroupHandle`: `pendingProposals(): Array<PendingProposal>`.

- [ ] **Step 1: Write the failing tests**

```ts
test('a pending remove reports its target and member sender', ...)
  // soloGroup at leaf 0 + createProposal remove { removed: 0 } -> restoreGroup
  // expect(handle.pendingProposals()).toEqual([{ kind: 'remove', removed: 0, sender: { kind: 'member', leafIndex: 0 } }])
test('a pending group context extensions proposal reports its extensions', ...)
  // createProposal group_context_extensions with one custom extension (type 0xf1ff, data [1,2,3])
  // expect extensions toEqual([{ type: 0xf1ff, data: new Uint8Array([1, 2, 3]) }])
test('a proposal without a sender leaf is a non-member proposal', ...)
  // toPendingProposals({ ref: { proposal: <remove>, senderLeafIndex: undefined } })
  // expect sender toEqual({ kind: 'nonMember' })
test('psk, reinit and external init map to their kinds', ...)          // toPendingProposals with constructed records
test('unknown proposal types are reported as other', ...)               // proposalType 0xf0f0 -> { kind: 'other', proposalType: 0xf0f0 }
test('no pending proposals is an empty list', ...)
test('extension data is a copy', ...)                                   // mutate returned data; state unchanged
```

Constructed records for the unit tests satisfy the ts-mls `ProposalWithSender` type (check `test:types`); use real field shapes from ts-mls `proposal.d.ts`.

- [ ] **Step 2: Run to verify they fail**

Run: `rtk proxy pnpm exec vitest run --root packages/mls test/pending-proposals.test.ts`
Expected: FAIL.

- [ ] **Step 3: Implement**

- [ ] **Step 4: Run the tests, then the package gate**

- [ ] **Step 5: Commit**

```bash
git add packages/mls/src/engine/proposals.ts packages/mls/src/types.ts packages/mls/src/group-handle.ts packages/mls/src/index.ts packages/mls/test/pending-proposals.test.ts
git commit -m "feat(mls): report pending proposals as kumiai types"
```

---

### Task 4: readGroupStateSummary

**Files:**
- Modify: `packages/mls/src/group-state.ts`
- Modify: `packages/mls/src/index.ts` (export `readGroupStateSummary`, `type GroupStateSummary`)
- Modify: `packages/mls/test/exports.test.ts` (import every new export of Tasks 1-4 from `../src/index.js`)
- Test: `packages/mls/test/group-state-summary.test.ts` (new)

**Interfaces:**
- Consumes: `GroupStateMismatchError` (Task 1).
- Produces: `type GroupStateSummary = { groupID: Uint8Array; epoch: bigint; treeHash: Uint8Array }` and `readGroupStateSummary(serialized: SerializedGroupState): GroupStateSummary`. Byte fields are copies.

- [ ] **Step 1: Write the failing tests**

```ts
test('the summary matches the handle it was serialized from', ...)
  // s = serializeGroupState(bob); summary.epoch === bob.epoch; treeHash bytes === bob.treeHash;
  // groupID bytes === bob.state.groupContext.groupId
test('undecodable state is refused', ...)          // mlsState = new Uint8Array([3, 9]) -> toThrow('Could not decode ClientState')
test('an epoch column that disagrees with the state is refused', ...)
  // { ...s, epoch: s.epoch + 1 } -> GroupStateMismatchError, field 'serializedEpoch'
test('a non-integer epoch column is refused', ...)
  // epoch NaN, 1.5 and Number.MAX_SAFE_INTEGER + 2 -> each GroupStateMismatchError('serializedEpoch')
test('summary bytes are copies', ...)              // mutate summary.treeHash; bob.treeHash unchanged
```

Add the new names to `exports.test.ts` so a missing export fails there.

- [ ] **Step 2: Run to verify they fail**

- [ ] **Step 3: Implement** — `decodeState`, then `Number.isSafeInteger(serialized.epoch) && BigInt(serialized.epoch) === state.groupContext.epoch`, else throw.

- [ ] **Step 4: Run the tests, then the package gate**

- [ ] **Step 5: Commit**

```bash
git add packages/mls/src/group-state.ts packages/mls/src/index.ts packages/mls/test/exports.test.ts packages/mls/test/group-state-summary.test.ts
git commit -m "feat(mls): add readGroupStateSummary for commit adoption"
```

---

### Task 5: Change intent, README and repo-wide gate

**Files:**
- Create: `.changeset/engine-boundary-accessors.md`
- Modify: `packages/mls/README.md` (the state section: the new accessors, `readGroupStateSummary`, and the merge's same-member rule and `GroupStateMismatchError`)

- [ ] **Step 1: Write the change intent**

Frontmatter `'@kumiai/mls': minor`. Body, two or three sentences: new accessors and `readGroupStateSummary`; `mergeReceiveState` now refuses states of another member, group, epoch or fork with `GroupStateMismatchError` and never un-consumes a handshake reservation.

- [ ] **Step 2: Update the README** — document the surface only, terse.

- [ ] **Step 3: Lint**

Run: `rtk proxy pnpm run lint`
Expected: no errors.

- [ ] **Step 4: Repo-wide gate (heavy run)**

a. Send "heavy run request" to the busy sessions and wait for "go" from each.
b. Run: `rtk proxy pnpm exec turbo run test:types test:unit --force` (it builds `lib/` first). Expected: every task green, `Cached: 0`.
c. Run: `rtk proxy pnpm exec vitest run --root tests/integration`, because `mergeReceiveState` changed behaviour. Expected: green.
d. Send "heavy run done".

- [ ] **Step 5: Commit**

```bash
git add .changeset/engine-boundary-accessors.md packages/mls/README.md
git commit -m "docs(mls): document the state accessors and the merge rule"
```

## Not in this plan

- Moving the other ts-mls-importing files into `engine/`, clone by codec round trip, the lint rule (Slice 2).
- Envelope v4, public API changes, Welcome-only tree, `.d.ts` check (Slice 2).
- Standards mapping doc (§6), which lands with Slice 2.
- Kubun adoption: B4c ports the registry and commit adoption onto these accessors after this merges.
