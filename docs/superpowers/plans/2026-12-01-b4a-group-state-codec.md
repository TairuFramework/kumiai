# B4a Group State Codec Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Port Kubun's persisted group-state codec and restore wrapper into `@kumiai/mls`, so Kubun can delete `mls-group-handle.ts` and the generic half of `mls-state.ts`.

**Architecture:** One new module, `packages/mls/src/group-state.ts`. It is built on the existing ClientState codec v2 (`encodeClientState`/`decodeClientState`), `mergeReceiveSecretTree` and `restoreGroup`, with no new codec. This is a port, not a redesign: behaviour and error strings match Kubun origin/main f7895ec4. The only rename drops the `MLS` prefix, because the package is already `mls`.

**Tech Stack:** TypeScript, vitest, ts-mls 2.0.0-rc.13 through `@kumiai/mls`.

**Spec:** milestone reassessment row B4 (`kumiai.worktrees/spec-i/.superpowers/sdd/milestone-reassessment.md:273`). The user ruled on 2026-12-01:
- B4 splits into B4a (codec), B4b (`GroupStateStore` port), then one PR for the registry.
- Sender-zero is closed by #67, so B4a adds a regression test only.

Port source: `kubun` origin/main f7895ec4, files `packages/plugin-p2p/src/groups/mls-state.ts` and `mls-group-handle.ts`, plus `test/mls-group-handle.test.ts`.

## Global Constraints

- The change is a patch to `@kumiai/mls`: additive exports only, no breaking change.
- Keep these error strings verbatim:
  - `'Could not decode ClientState'`
  - `'Could not decode persisted control-ledger tokens'`
- An empty `ledgerEntries` string (`''`) parses to `[]`.
- `mergeReceiveState` changes only `secretTree` and `epoch`. `credential` and `ledgerEntries` pass through byte-identical.
- Tests take the clock from `now: Date.now` only where the existing `createGroup` tests already do. No new `Date.now` in `src` (kubun #233).
- Follow the `kigu:conventions` rules: `type` not `interface`, `Array<T>`, terse comments, no plan labels in code or test names.

## Review Focus

1. A ledger column holding JSON that is not an array of strings (for example `'{"a":1}'` or `'[1]'`) must throw the ledger error, not restore a handle with a wrong roster.
2. Bytes that are not a ClientState must throw `'Could not decode ClientState'` from deserialize and from merge alike. Neither may return `undefined` state.
3. A pending proposal sent by leaf 0 must keep `senderLeafIndex === 0` through serialize, merge and deserialize.
4. A merge must not let the volatile side's credential or ledger leak into the result.
5. A restore must forward `resolveLedgerEntries` and `onLedgerEntries` only when they are given, the same as in Kubun.

Each line has its test in Task 1.

---

### Task 1: Group state codec and restore

**Files:**
- Create: `packages/mls/src/group-state.ts`
- Modify: `packages/mls/src/index.ts` (add the exports next to the `restoreGroup` export)
- Test: `packages/mls/test/group-state.test.ts`
- Create: `.changeset/mls-group-state-codec.md` (`pnpm change` intent, patch for `@kumiai/mls`, one line: "Add the persisted group-state codec and restore helper ported from Kubun.")

**Interfaces (produces, all exported from `@kumiai/mls`):**

```ts
export type SerializedGroupState = {
  mlsState: Uint8Array
  credential: string        // JSON MemberCredential
  epoch: number
  ledgerEntries: string     // JSON Array<token>
}
export type DeserializedGroupState = {
  state: ClientState
  credential: MemberCredential
  ledgerEntries: Array<string>
}
export type LedgerEntryResolver = (ids: Array<string>) => Promise<Array<string>>
export type LedgerEntrySink = (entries: Array<VerifiedLedgerEntry>) => void
export type RestoreGroupStateParams = {
  crypto?: CryptoProvider
  yield?: boolean
  serialized: SerializedGroupState
  resolveLedgerEntries?: LedgerEntryResolver
  onLedgerEntries?: LedgerEntrySink
}
export function serializeGroupState(group: GroupHandle): SerializedGroupState
export function deserializeGroupState(serialized: SerializedGroupState): DeserializedGroupState
export function mergeReceiveState(durable: SerializedGroupState, volatile: Uint8Array): SerializedGroupState
export async function restoreGroupState(params: RestoreGroupStateParams): Promise<GroupHandle>
```

Bodies are ported from Kubun's `serializeMLSGroupState`, `deserializeMLSGroupState`, `mergeReceiveState`, `parseLedgerEntries` (kept private) and `restoreMLSGroupHandle`. Carry Kubun's doc comments over and shorten them per the terse-comments rule. Keep the "why": tokens are the ledger's only export form, the resolver answer is untrusted, and the sink is synchronous and collect-only. `LedgerEntryResolver` and `LedgerEntrySink` must be assignable both ways to `GroupOptions['resolveLedgerEntries']` and `GroupOptions['onLedgerEntries']`, so define them and use them in `GroupOptions` only if that is a no-op change. Otherwise just export them as aliases.

The fixtures come from `createGroup({ now: Date.now, identity: randomIdentity(), groupID })`, as in `test/codec.test.ts:204`.

- [ ] **Step 1: Write the failing tests** in `packages/mls/test/group-state.test.ts` (describe `'group state codec'`):
  - `'restoreGroupState rebuilds a handle with the same group, epoch and roster'`: assert equal `groupID`, `Number(epoch)` and `memberCount`.
  - `'a restored handle can encrypt'`: `await restored.encrypt({ plaintext })` returns a `Uint8Array`.
  - `'serialize round-trips credential and ledger tokens'`: `deserializeGroupState(serializeGroupState(g))` has `credential` equal to `g.credential` and `ledgerEntries` equal to `g.ledgerTokens`.
  - `'an empty ledger column restores an empty ledger'`: with `ledgerEntries: ''`, `deserializeGroupState(...).ledgerEntries` equals `[]`.
  - `test.each(['{"a":1}', '[1]', '"x"'])('a ledger column %s is refused')`: the call throws `'Could not decode persisted control-ledger tokens'`.
  - `'undecodable state bytes are refused'`: with `mlsState: new Uint8Array([1, 2, 3])`, both `deserializeGroupState` and `mergeReceiveState(valid, bytes)` throw `'Could not decode ClientState'`.
  - `'merge takes the volatile secret tree and keeps the durable credential and ledger'`:
    1. Make a two-member group, A and B, with the existing two-member helper in `packages/mls/test` (grep `addMember\|joinGroup` in test support and reuse it).
    2. A encrypts a frame. A durable snapshot of B is taken before B decrypts it. B decrypts, giving the volatile `B.state`.
    3. Assert that `merged.credential === durable.credential` and `merged.ledgerEntries === durable.ledgerEntries`.
    4. Assert that a handle restored from `merged` refuses to decrypt the same frame again (`isGenerationExpired(error)` is true), while a handle restored from `durable` decrypts it.
  - `'a leaf-zero proposal keeps its sender through serialize, merge and restore'`:
    1. Build `newState` as in `codec.test.ts:211-215`.
    2. Run `restoreGroup({ state: newState, credential: group.credential, ledgerEntries: group.ledgerTokens })`, then `serializeGroupState`.
    3. Run `mergeReceiveState(s, s.mlsState)`, then `deserializeGroupState`.
    4. Expect every `unappliedProposals` value to have `senderLeafIndex` `0`.
  - `'restore forwards ledger hooks only when given'`: restoring without the hooks and with both hooks gives a working handle in each case. For the hooks case, call `restored.clone()` and assert no throw. The intent is that the conditional spread is not dropped, so type-check that `RestoreGroupStateParams` accepts each hook alone.

- [ ] **Step 2: Run the tests and confirm they fail**
  Run: `rtk proxy pnpm --filter @kumiai/mls exec vitest run test/group-state.test.ts`
  Expected: FAIL, with a module-not-found error for `../src/group-state.js` or missing exports.

- [ ] **Step 3: Implement `packages/mls/src/group-state.ts` and its exports** as in the Interfaces block.

- [ ] **Step 4: Run the focused tests, the package suite and the types**
  Run: `rtk proxy pnpm --filter @kumiai/mls exec vitest run test/group-state.test.ts`. Expected: PASS.
  Run: `rtk proxy pnpm --filter @kumiai/mls run test:unit`. Expected: all pass. The baseline is 1472 tests, so this should show 1472 plus the new ones.
  Run: `rtk proxy pnpm exec turbo run test:types --force`. Expected: 30/30 and `Cached: 0`.
  Run: `rtk proxy pnpm run lint`. Expected: clean.

- [ ] **Step 5: Commit**
  ```bash
  git add packages/mls/src/group-state.ts packages/mls/src/index.ts packages/mls/test/group-state.test.ts .changeset/mls-group-state-codec.md
  git commit -m "feat(mls): port Kubun's persisted group-state codec"
  ```

### Task 2: Kubun adoption brief

**Files:**
- Create: `docs/agents/plans/next/2026-12-01-b4a-kubun-adoption.md`, in the same shape as `2026-12-01-b3-kubun-adoption.md`.

Contents:

1. Bump the `@kumiai/mls` catalog entry to the release that carries this change.
2. In `src/groups/mls-state.ts`:
   - delete `SerializedMLSGroupState`, `serializeMLSGroupState`, `mergeReceiveState`, `deserializeMLSGroupState`, `MLSGroupState` and `parseLedgerEntries`;
   - keep `fromMLSStateRow` and `toMLSStateInsert`, re-typed on `SerializedGroupState` from `@kumiai/mls`.
3. Delete `src/groups/mls-group-handle.ts`. Its callers use `restoreGroupState`, `LedgerEntryResolver` and `LedgerEntrySink` from `@kumiai/mls`. `MLSGroupHandle` becomes `GroupHandle`.
4. Call sites to migrate, from `git grep "mls-state.js\|mls-group-handle.js"` on Kubun origin/main:
   - src: commit-adoption, group-handle-registry, group-peer-manager, manager, index.
   - tests: the 27 files that grep lists. `test/mls-group-handle.test.ts` is deleted, because its cases moved to kumiai.
5. Add the app-lane witness test the user approved on 2026-12-01:
   a. Crash after `pending.complete`, before the cursor save.
   b. Restart.
   c. Assert one delivery and an advanced cursor.
6. Verify, in order:
   1. lint;
   2. repo-wide `test:types`;
   3. plugin-p2p `test:unit`;
   4. the heavy-run protocol, before any full-suite run.

- [ ] **Step 1: Write the brief.**
- [ ] **Step 2: Commit** with `git commit -m "docs: add the Kubun adoption brief for the group-state codec port"`.
