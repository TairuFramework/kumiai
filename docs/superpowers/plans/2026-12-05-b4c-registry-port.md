# B4c Group Handle Registry Port Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Port the generic group handle registry, its `HandleAccess` adapter and its `GroupCrypto` fast path into `@kumiai/mls-rpc`. The port is behaviour-exact, and every Kubun-specific step leaves through new ports.

**Architecture:** The registry becomes `GroupHandleRegistry<TScope>` over four new seams. `GroupStateScopes<TScope>` is a passthrough adapter over the host's transaction scope (never a wrapper around it). `GroupStateStore.saveOpened` is the one missing row call. `GroupStateHooks<TScope>` sits at today's Kubun call points, and `GroupStatePrecondition<TScope>` replaces the recovery-head check. Doubles live in `@kumiai/mls-rpc-testing`, contract suites in `@kumiai/rpc-conformance`, and the dependency stays one-way: registry, then access, then crypto fast path.

**Tech Stack:** TypeScript, vitest, `@kumiai/mls` handles, `@sozai/async` mutex, `@sozai/event`, `@sozai/log`, `@sozai/runtime`, pnpm and turbo.

**Spec:** none; the brief is inlined under Global Constraints.

## Global Constraints

- One kumiai PR. Port Kubun's `group-handle-registry.ts`, `group-handle-access.ts` and `group-crypto.ts` into `@kumiai/mls-rpc`. Copy behaviour exactly, with no redesign or improvements.
- Kubun source baseline: commit `4e711835` (`git -C /Users/paul/dev/yulsi/kubun show 4e711835:<path>`). The local checkout is behind, so never read the working tree. Every `file:line` cite in this plan is at `4e711835`. Source paths start `packages/plugin-p2p/src/groups/` and test paths start `packages/plugin-p2p/test/`.
- New ports: `GroupStateScopes<TScope>`, `GroupStateStore.saveOpened`, `GroupStateHooks<TScope>` (save, seed and delete, including `beforeDelete`), `GroupStatePrecondition<TScope>`, public `settled(groupID)` and `refresh(groupID)`, and `beforeWrap` on the crypto fast path.
- ABSOLUTE: no Kubun concept enters kumiai in names, types, tests, doubles, docs or the changeset. The ban covers KubunDB, store-p2p, projection, binding evidence, group kind, own-agents, ledger custody (ruling 17), custody, catalog, Hozon and the word Kubun. Only the adoption brief (Task 12) may name them.
- Tests: rewrite every K-bucket case from the triage, grouped by behaviour, against the ports and the memory double. Test each new port surface. Add a `GroupStateScopes` conformance suite that the memory double passes. Run the crypto, pending-crypto and GroupMLS conformance suites over the registry.
- Do NOT add tests for the triage's other gaps (G1-G13: `awaitRowOwner`, `isPersistedEpoch`, handle lineage, decrypt-failure fan-out, the 15 s backoff cap, scope variants, Postgres conformance, lock order, the error code, `#restoreShared`, `#loadRow` publish, the dispose timer).
- The scopes double reproduces base-scope identity, `onCommit` running at once on base, rollback discarding writes, and reads isolated to the transaction. A double may be stricter than the real implementation, never more permissive.
- Doubles live in private `*-testing` packages. No `/testing` subpath exports.
- No internal-access hacks: no `createRequire` or `require(...)`, no Reflect or Proxy reach-ins, and no deep import path in any form (static or dynamic `import`, `export ... from`, `require`). A test that needs a seam gets a typed, exported one owned by the package.
- Conventions: `type` not `interface`; `Array<T>`; no `any`; `#private` fields; no `readonly`, `private` or `protected`.
- Any function, method, constructor or callback with 3 or more parameters takes one `<Name>Params` object, except where an existing kumiai contract fixes the signature (`MLSEncryptorRegistry`).
- Named exported types, never `ReturnType<typeof ...>` (platform values such as `setTimeout` excepted). No blank lines inside objects, types or class-field runs. `ID`, `MLS`, `DID` casing.
- NO code comments. The ratchet is 0 and `pnpm run check:comments` fails on any comment.
- Prefer `@sozai/*` utilities in new code (fixtures, doubles).
- Cross-package imports go through package exports only.
- Release: kumiai is in dev mode until 0.14. Append a section to `.changeset/sweet-bears-sing.md`. Do not create a new changeset. Remove nothing Kubun imports today.
- The last task writes `docs/agents/plans/next/2026-12-05-b4c-kubun-adoption.md`. It must not reference `docs/superpowers/`.
- Per-task gate: `pnpm exec turbo run build:types test:types --filter=@kumiai/mls-rpc...`, then `pnpm exec turbo run test:unit --filter=@kumiai/mls-rpc --force` (expect `Cached: 0 cached`).
- Full gate (Tasks 3, 6, 9, 12): `pnpm exec turbo run build:types build:js test:types --force --concurrency=4`, `rtk proxy pnpm run lint`, `pnpm run check:comments`, `pnpm exec turbo run test:unit --concurrency=2` (includes `tests/integration`). Before a full gate, follow the heavy-run protocol: send "heavy run request" to busy kubun, kumiai and sakui sessions, wait for go, then send "heavy run done".

## Rulings settled in this plan

These are decisions the brief left open or the recon got wrong. Each is binding for the implementer.

1. **Generic parameter names.** The brief writes `<S>`. Code uses `TScope`, per the descriptive-generic rule. The ported `T` result parameter becomes `TResult` everywhere, including the signatures this plan writes as `T` for brevity.
2. **Fast-path names.** mls-rpc already exports `createGroupCrypto` and `GroupCryptoParams`. The fast path is `createRegistryGroupCrypto` with `RegistryGroupCryptoParams<TScope>`. `DecryptFailure` reuses the existing `encryptor.ts` type.
3. **`ControlSnapshot.effectiveOwnAgents`** (registry 201) is dropped. The registry never sets it. Kubun's wrapper re-adds the field on its own type.
4. **No `deviceID` on the registry.** Kubun uses it for rows (bound by the store adapter now) and for log fields (registry 1703, 1918, 2232, 2278). The port drops those log fields, and the host binds device context on the injected logger (`getLogger(category, { deviceID })`, which applies logtape `with`).
5. **Kubun-only members stay in Kubun:** `backfillBindingEvidence`, `groupKind`, `invalidateGroupAccessDefaultProjections`, `#retainAccessDefaultRevocations`, `#bindingEvidence`, and the `controllerHeads` and `recomputeAccessDefaults` params.
6. **Hook payloads.** `saveNeedsTransaction` gets the same info object as `beforeSave`, since today's choice depends on whether a handle is passed (registry 2405-2407 with 1474-1481). `beforeSave` carries `epoch`, because the dirty-mark key (2382) needs it on handle-less saves. Kubun's `eligibilityChanged` becomes `ledgerChanged`.
7. **Params objects.** All 3+ parameter methods and callbacks convert (table in Task 3). `withSenderHandle`, `withReceiveHandle`, `groupEpoch`, `onEpochChanged` and `reportDecryptFailure` keep their positional shape, because `MLSEncryptorRegistry` fixes it.
8. **Hand-rolled deferreds in ported code stay as written.** Port exactness wins over the sozai preference there. New fixture and double code uses `@sozai/async` `defer`.
9. **Durable-open cases** become mls-rpc unit tests over the memory world, not an rpc-conformance contract suite.
10. **The app-lane retry case** (durable-open 696-745) drives the lane through the public `createGroupPeer` with the existing `FakeHub` fixture. No new export is needed, because `createGroupPeer` is already the typed seam.
11. **The access refusal message.** Kubun's `'Recovery head condition refused'` (access 49) names a Kubun concept (the controller-head condition, caught by the `head.?condition` ban), so it cannot be kept verbatim. kumiai throws `'Group state precondition refused'`. The adoption brief tells Kubun to translate that error back to its own message in the wrapper.
12. **Default logger category:** `['kumiai', 'mls-rpc', 'group-handle-registry']`.
13. **One memory implementation, no public row-store seam.** The group-state memory logic exists once, in `packages/mls-rpc-testing/src/memory-group-state-cells.ts`, a module internal to mls-rpc-testing that the index never re-exports. It holds the committed values, the opened records, the group locks and the CAS. Two factories build on it:
    - `createMemoryGroupStateStore()`, which is fresh cells plus the base writer;
    - `createMemoryGroupStateWorld()`, which shares one cells object between its base store and every transaction.

    Task 1 moves `createMemoryGroupStateStore` out of rpc-conformance into mls-rpc-testing, because doubles belong in a `*-testing` package. That deletes the second copy. Kubun does not import it at `4e711835` (only `testGroupStateStoreConformance`), and in dev mode the removal is a changeset line. Only factories and port-typed values are exported. The Task 3 leak check bans `row` and `table` in exported identifiers of the three packages.
14. **Memory world write semantics are at least as strict as SQL.** Every writer, base or transaction, waits on a group another open transaction has written, and that transaction's rollback releases the lock as its commit does. After the wait, the CAS is evaluated against the latest value at write time, as the version predicate inside the SQL `UPDATE` is (Kubun `store-p2p/src/ops/mls.ts` 92-113). Two transactions at the same expected version can never both succeed. A wait past `lockTimeoutMs` rejects with `MemoryLockTimeoutError`. If a ported case hits that timeout, it is waiting on itself: check the case against the real-backend outcome before changing either side.
15. **The SQLite-only `skipIf` cases** (group-crypto 406, 849, 1097, 1235) port as plain unit cases. The pre-strip source (`0a3c3503^`) gives no reason. That the skip is a harness limit is an inference: each body spies on one shared store instance.
16. **Red phase for ported cases.** Tasks 5-11 write tests against code already ported in Tasks 3-4, so they cannot fail first. Each of those tasks replaces the fail-first step with a mutation check: break the named line, see the named test fail, restore it.
17. **"ledger" stays allowed.** It is a kumiai concept (`LedgerEntrySlot`, `HandleCallOptions.onLedgerEntries`, `ledgerChanged`). The ban covers Kubun's ledger custody, not the word itself.
18. **Options bags.** Kubun's `withHandle`, `readHandle` and `withHandleReplacing` options carry only `stores` (registry 578-592, 987-995, 1215-1231), so `scope?` is their whole replacement. Only `withHandleReplacingInTransaction` carries `HandleCallOptions`.

## Review Focus

1. **A throwing `afterSave` hook inside a forced transaction.** Expect the transaction to roll back, the row and `groupEpoch` to stay put, and the error to reach the caller. Test: Task 5, `a throwing afterSave rolls back a forced transaction and publishes nothing`.
2. **A precondition called with a scope already bound to a transaction.** Expect it to run inline in the caller's transaction, with that exact scope and no nested transaction. Test: Task 5, `a precondition inside a caller transaction runs on that transaction`.
3. **A rejecting `beforeWrap`.** Expect the wrap to reject with that error, with no sender reservation and no generation spent. Test: Task 5, `a rejecting beforeWrap reserves and spends nothing`.
4. **`settled` and `refresh` on a group the registry never loaded, or whose row is gone.** Expect `settled` to resolve at once in both cases. For `refresh`, expect a group never loaded to stay unloaded (`groupEpoch` null), and a deleted row to publish absence (`readControlSnapshot` throws `MissingGroupMLSStateError`). Tests: Task 5, `settled and refresh on a group never loaded` and `settled and refresh on a group whose row was deleted`.
5. **A duplicate frame ID through `saveOpened`.** Expect the state to advance and the first record to be kept. Test: Task 1, conformance case `a saveOpened with a known frame ID keeps the first record`.

---

## File Structure

| File | Responsibility |
| --- | --- |
| `packages/mls-rpc/src/group-state-store.ts` (modify) | add `SaveOpenedGroupStateParams` and `saveOpened` |
| `packages/mls-rpc/src/group-state-scopes.ts` (create) | `GroupStateScopes`, hook info types, `GroupStateHooks`, `GroupStatePrecondition` |
| `packages/mls-rpc/src/group-handle-registry.ts` (create) | the ported registry class, its errors and types |
| `packages/mls-rpc/src/group-handle-access.ts` (create) | `createRegistryHandleAccess` |
| `packages/mls-rpc/src/registry-crypto.ts` (create) | `createRegistryGroupCrypto`, `DisplacedGroupHandleError` |
| `packages/mls-rpc/src/index.ts` (modify) | exports |
| `packages/mls-rpc/package.json` (modify) | add `@kokuin/crypto`, `@sozai/event`, `@sozai/log` (all `catalog:`) |
| `packages/rpc-conformance/src/group-state-store.ts` (modify) | `saveOpened` in the mirror type, `listOpened` param, three cases |
| `packages/rpc-conformance/src/memory-group-state-store.ts` (delete) | moved to mls-rpc-testing (ruling 13) |
| `packages/rpc-conformance/src/group-state-scopes.ts` (create) | `ConformanceGroupStateScopes` and `testGroupStateScopesConformance` |
| `packages/rpc-conformance/src/index.ts` (modify) | export the scopes suite and mirrors; drop the memory store export |
| `packages/mls-rpc-testing/src/memory-group-state-cells.ts` (create, internal) | the single memory implementation: committed values, opened records, group locks, CAS |
| `packages/mls-rpc-testing/src/memory-group-state-store.ts` (create) | `createMemoryGroupStateStore()` over fresh cells |
| `packages/mls-rpc-testing/src/memory-group-state-world.ts` (create) | `createMemoryGroupStateWorld()`, the memory scopes double over shared cells |
| `packages/mls-rpc/test/fixtures/registry-world.ts` (create) | registry group factory, store probe, manual scheduler |
| `packages/mls-rpc/test/registry-*.test.ts` (create, 11 files) | `smoke`, `ports-conformance`, `hooks`, `cache`, `transactions`, `epochs`, `access`, `sender`, `receive`, `crypto`, `durable-open` |
| `packages/mls-rpc/test/encryptor.test.ts` (modify) | the two roster cases |
| `packages/mls-rpc/README.md`, `.changeset/sweet-bears-sing.md` (modify) | surface docs and release intent |
| `docs/agents/plans/next/2026-12-05-b4c-kubun-adoption.md` (create) | the Kubun adoption brief |

---

### Task 1: `GroupStateStore.saveOpened`

**Files:**
- Modify: `packages/mls-rpc/src/group-state-store.ts`, `packages/mls-rpc/src/index.ts`
- Modify: `packages/rpc-conformance/src/group-state-store.ts`, `packages/rpc-conformance/src/index.ts`
- Delete: `packages/rpc-conformance/src/memory-group-state-store.ts`
- Create: `packages/mls-rpc-testing/src/memory-group-state-cells.ts` (internal), `packages/mls-rpc-testing/src/memory-group-state-store.ts`
- Modify: `packages/mls-rpc-testing/src/index.ts`, `packages/mls-rpc-testing/package.json` (add `@kumiai/rpc-conformance: workspace:^` and `@sozai/async: catalog:` to `dependencies`)
- Test: `packages/mls-rpc/test/group-state-store.test.ts`

**Interfaces:**
- Produces, in mls-rpc:

```ts
export type SaveOpenedGroupStateParams = {
  groupID: string
  serialized: SerializedGroupState
  stateVersion: number
  expected: GroupStateVersion
  record: PendingAppFrame
}

export type GroupStateStore = {
  get(groupID: string, options?: { includeDeleted?: boolean }): Promise<StoredGroupState | undefined>
  save(params: SaveGroupStateParams): Promise<boolean>
  saveOpened(params: SaveOpenedGroupStateParams): Promise<boolean>
  delete(params: DeleteGroupStateParams): Promise<boolean>
  listGroupIDs(): Promise<Array<string>>
  reserveSenderGenerations(params: ReserveSenderGenerationsParams): Promise<number | null>
}
```

- Produces, in mls-rpc-testing (the cells module itself is not exported):

```ts
export type MemoryGroupStateStore = ConformanceGroupStateStore & {
  listOpened(groupID: string): Promise<Array<ConformancePendingAppFrame>>
  completeOpened(groupID: string, frameID: string): Promise<void>
}

export function createMemoryGroupStateStore(): MemoryGroupStateStore
```

- Produces, in rpc-conformance (structural mirrors):

```ts
export type GroupStateStoreConformanceParams<TStore extends ConformanceGroupStateStore> = {
  label: string
  createStore(): TStore | Promise<TStore>
  listOpened(store: TStore, groupID: string): Promise<Array<ConformancePendingAppFrame>>
}
```

`ConformanceGroupStateStore` gains `saveOpened(params: { groupID; serialized: ConformanceGroupState; stateVersion; expected: ConformanceGroupStateVersion; record: ConformancePendingAppFrame }): Promise<boolean>`.

- [ ] **Step 1: Write the failing conformance cases** in `testGroupStateStoreConformance`:

Add a module-level `record(frameID: string, byte: number): ConformancePendingAppFrame` helper beside `state()`. It fills every field of the mirror type, with `payload: new Uint8Array([byte])`.

```ts
test('a saveOpened at the expected version stores the state and the record together', async () => {
  const store = await params.createStore()
  await store.save({ groupID: 'g', serialized: state(1, 10), stateVersion: 0, expected: null })
  await store.reserveSenderGenerations({ groupID: 'g', epoch: 1, current: 0, size: 64, expectedHWM: 0 })
  const r1 = record('f1', 1)
  expect(
    await store.saveOpened({ groupID: 'g', serialized: state(1, 20), stateVersion: 1, expected: { epoch: 1, stateVersion: 0 }, record: r1 }),
  ).toBe(true)
  expect(await store.get('g')).toMatchObject({ deleted: false, serialized: state(1, 20), stateVersion: 1, senderGenerationHWM: 64 })
  expect(await params.listOpened(store, 'g')).toEqual([r1])
})
test('a saveOpened at a stale version stores neither the state nor the record', async () => {
  const store = await params.createStore()
  await store.save({ groupID: 'g', serialized: state(1, 10), stateVersion: 0, expected: null })
  expect(
    await store.saveOpened({ groupID: 'g', serialized: state(1, 20), stateVersion: 6, expected: { epoch: 1, stateVersion: 5 }, record: record('f1', 1) }),
  ).toBe(false)
  expect(await store.get('g')).toMatchObject({ serialized: state(1, 10), stateVersion: 0 })
  expect(await params.listOpened(store, 'g')).toEqual([])
})
test('a saveOpened with a known frame ID keeps the first record', async () => {
  const store = await params.createStore()
  await store.save({ groupID: 'g', serialized: state(1, 10), stateVersion: 0, expected: null })
  const first = record('f1', 1)
  expect(
    await store.saveOpened({ groupID: 'g', serialized: state(1, 20), stateVersion: 1, expected: { epoch: 1, stateVersion: 0 }, record: first }),
  ).toBe(true)
  expect(
    await store.saveOpened({ groupID: 'g', serialized: state(1, 30), stateVersion: 2, expected: { epoch: 1, stateVersion: 1 }, record: record('f1', 2) }),
  ).toBe(true)
  expect(await store.get('g')).toMatchObject({ serialized: state(1, 30), stateVersion: 2 })
  expect(await params.listOpened(store, 'g')).toEqual([first])
})
```

`biome format` reflows the long lines. The memory store copies every record's `payload` on store, as `save` copies `mlsState`.

- [ ] **Step 2: Add the type tests** in `packages/mls-rpc/test/group-state-store.test.ts`. Keep the mutual `toExtend` pair (`GroupStateStore` and `ConformanceGroupStateStore`). Change the suite call to `createStore: () => createMemoryGroupStateStore()` and `listOpened: (store, groupID) => store.listOpened(groupID)`.

- [ ] **Step 3: Run and confirm the red phase, at runtime and at type level.** vitest strips types, so the type gate alone proves nothing at runtime.
Run: `pnpm exec turbo run test:unit --filter=@kumiai/mls-rpc --force`
Expected: FAIL at runtime, with `store.saveOpened is not a function` in the three new cases (the import of the not-yet-moved factory may fail first; either failure counts).
Run: `pnpm exec turbo run build:types test:types --filter=@kumiai/mls-rpc...`
Expected: FAIL with `saveOpened` missing on the port or the double.

- [ ] **Step 4: Implement.**
  - Add the port type.
  - Move the existing memory logic from `rpc-conformance/src/memory-group-state-store.ts` into the internal `memory-group-state-cells.ts` as `createGroupStateCells()`. It holds the committed values, the opened records and the CAS (`save`, `saveOpened`, `delete`, `reserveSenderGenerations` on the committed values).
  - `memory-group-state-store.ts` exports `createMemoryGroupStateStore()`, built as a store over fresh cells.
  - `saveOpened` runs the same validation and CAS as `save` with a non-null `expected`. On success it stores the record, ignoring a frame ID it already holds. `listOpened` returns copies, and `completeOpened` deletes.
  - Delete the rpc-conformance file and its index export. Point `group-state-store.test.ts` at `@kumiai/mls-rpc-testing`.
  - No row, table or cells type is exported (ruling 13).

- [ ] **Step 5: Run the per-task gate, plus repo-wide `pnpm exec turbo run test:types`** for the breaking port change. A repo grep at `fe592734` finds no other `GroupStateStore` implementer or suite caller, so this is a guard. Expected: PASS, with `Cached: 0 cached` on test:unit.

- [ ] **Step 6: Commit**

```bash
git add packages/mls-rpc packages/rpc-conformance packages/mls-rpc-testing pnpm-lock.yaml
git commit -m "feat(mls-rpc): GroupStateStore.saveOpened with conformance cases"
```

### Task 2: `GroupStateScopes` port, conformance suite and memory world

**Files:**
- Create: `packages/mls-rpc/src/group-state-scopes.ts` (port types only in this task; hooks join in Task 3)
- Create: `packages/rpc-conformance/src/group-state-scopes.ts`
- Create: `packages/mls-rpc-testing/src/memory-group-state-world.ts` (exported factory)
- Modify: `packages/mls-rpc-testing/src/memory-group-state-cells.ts` (internal; add group locks, writers and transaction overlays), `packages/mls-rpc-testing/src/index.ts`
- Modify: `packages/rpc-conformance/src/index.ts` (export `ConformanceGroupStateScopes`, `GroupStateScopesConformanceParams`, `testGroupStateScopesConformance`)
- Test: `packages/mls-rpc/test/group-state-scopes.test.ts`

**Interfaces:**
- Consumes: Task 1's `MemoryGroupStateStore` type and the `saveOpened` conformance cases.
- Produces, in mls-rpc:

```ts
export type GroupStateScopes<TScope> = {
  base: TScope
  isTransactionBound(scope: TScope): boolean
  withTransaction<TResult>(scope: TScope, fn: (tx: TScope) => Promise<TResult>): Promise<TResult>
  onCommit(scope: TScope, fn: () => void): void
  onRollback(scope: TScope, fn: () => void): void
  store(scope: TScope): Promise<GroupStateStore>
}
```

- Produces, in rpc-conformance:

```ts
export type ConformanceGroupStateScopes<TScope, TStore extends ConformanceGroupStateStore = ConformanceGroupStateStore> = {
  base: TScope
  isTransactionBound(scope: TScope): boolean
  withTransaction<TResult>(scope: TScope, fn: (tx: TScope) => Promise<TResult>): Promise<TResult>
  onCommit(scope: TScope, fn: () => void): void
  onRollback(scope: TScope, fn: () => void): void
  store(scope: TScope): Promise<TStore>
}

export type GroupStateScopesConformanceParams<TScope, TStore extends ConformanceGroupStateStore> = {
  label: string
  createScopes(): ConformanceGroupStateScopes<TScope, TStore> | Promise<ConformanceGroupStateScopes<TScope, TStore>>
  listOpened(store: TStore, groupID: string): Promise<Array<ConformancePendingAppFrame>>
  concurrentBaseReads: boolean
  concurrentTransactions: boolean
}

export function testGroupStateScopesConformance<TScope, TStore extends ConformanceGroupStateStore>(
  params: GroupStateScopesConformanceParams<TScope, TStore>,
): void
```

- Produces, in mls-rpc-testing:

```ts
export type MemoryScope = { kind: 'base' } | { kind: 'transaction'; id: number }

export class MemoryLockTimeoutError extends Error {}

export type MemoryGroupStateWorld = {
  scopes: ConformanceGroupStateScopes<MemoryScope, MemoryGroupStateStore>
}

export type MemoryGroupStateWorldParams = { lockTimeoutMs?: number }

export function createMemoryGroupStateWorld(params?: MemoryGroupStateWorldParams): MemoryGroupStateWorld
```

The world's semantics, which the plan fixes:
- `base` is one constant object. `isTransactionBound(base)` is false, and every transaction scope is a fresh object for which it is true.
- `onCommit(base, fn)` calls `fn()` at once, and a throw reaches the caller. `onRollback(base, fn)` never calls `fn`. Both match the Hozon base provider (hozon `packages/db/src/db.ts` 266-271).
- `withTransaction(base, fn)` creates a transaction scope with a private overlay. Its reads see its own writes, otherwise the latest committed value (read committed).
- Writes (`save`, `saveOpened`, `delete`, `reserveSenderGenerations`) follow one rule for every writer, base and transaction alike (ruling 14):
  - A transaction's first write to a group takes that group's lock until the transaction settles. A base write takes the lock only for its own duration.
  - A writer that finds the group locked by another transaction waits until that transaction commits or rolls back. Rollback releases the lock exactly as commit does.
  - After the wait, the write re-reads the latest value (committed, or the writer's own overlay) and evaluates its CAS against that, never against a value read earlier. This mirrors the version predicate inside the SQL `UPDATE` (Kubun `store-p2p/src/ops/mls.ts` 92-113).
  - A wait longer than `lockTimeoutMs` (default 1000) rejects with `MemoryLockTimeoutError`, the analogue of a lock timeout, so a self-blocking test fails instead of hanging.
- On resolve, it applies rows, opened-record additions and completions, then runs commit callbacks in order. Each callback is isolated: a throw is swallowed and the rest still run, matching Hozon `#runHooks`. Then it returns the result.
- On reject, it discards the overlay, runs the rollback callbacks (isolated in the same way) and rethrows.
- `withTransaction(tx, fn)` runs `fn(tx)` inline.
- After a transaction settles, `onCommit`, `onRollback`, `withTransaction` and `store` on its scope throw (stricter).
- Sharing between the store double and the scopes double goes through `memory-group-state-cells.ts`, the single implementation (ruling 13), which mls-rpc-testing uses internally only. It provides:
  - `createGroupStateCells()`, which returns one object holding the committed values, the opened records, the group locks and the CAS;
  - `cellsStore({ cells, writer })`, which returns a `MemoryGroupStateStore` whose `writer` is the base writer or a transaction (its overlay and lock set).

  `createMemoryGroupStateStore()` is `cellsStore({ cells: createGroupStateCells(), writer: base })`. `createMemoryGroupStateWorld` creates one cells object, and `store(scope)` returns `cellsStore` over it for the scope's writer. Neither function nor the cells type is re-exported from `src/index.ts`. Beyond Task 1's names, the package exports only `createMemoryGroupStateWorld`, `MemoryScope`, `MemoryGroupStateWorld`, `MemoryGroupStateWorldParams` and `MemoryLockTimeoutError`.

- [ ] **Step 1: Write the conformance cases** in `testGroupStateScopesConformance`. Never touch the base store while a transaction callback is open, except in the case gated by `concurrentBaseReads`. Never keep two transactions open at once, except in the cases gated by `concurrentTransactions`. On SQLite's single connection, a second transaction cannot start until the first settles, so those cases would hang there.

| Test | Key assertions |
| --- | --- |
| `the base scope is not transaction-bound and a transaction hands out a distinct bound scope` | `isTransactionBound(base)` false; inside `withTransaction(base, ...)`: `tx !== base`, `isTransactionBound(tx)` true; two transactions get different scopes |
| `an onCommit callback on the base scope runs before onCommit returns` | a flag is set synchronously after `onCommit(base, ...)`; a throwing callback throws out of `onCommit` |
| `an onRollback callback on the base scope never runs` | after `onRollback(base, fn)`, a later rolled-back transaction, and a commit, `fn` has 0 calls |
| `a nested withTransaction on a transaction scope runs inline with the same scope` | nested `fn` receives `tx` itself; its result returns; a nested `onCommit` has not run before the outer commit and has run once after it |
| `commit callbacks run once, in order, after commit and before withTransaction resolves` | order `[1, 2, 3]`; none ran while `fn` was pending; a throwing second callback does not stop the third and does not reject `withTransaction`; rollback callbacks have 0 calls |
| `a rejected transaction keeps none of its writes and runs only its rollback callbacks` | a save in the transaction, then `fn` throws `boom`: rejects with `boom`; after it, base `get` is undefined; rollback ran once; commit callbacks 0 |
| `a transaction store reads rows committed before the transaction` | base insert, then `store(tx).get` returns it |
| `a committed transaction write reaches the base store` | `save` in tx, after resolve base `get` matches |
| `a transaction write is invisible to the base store until commit` (`test.runIf(params.concurrentBaseReads)`) | base `get` inside the open callback still shows the old row |
| `a rolled-back saveOpened leaves neither the state nor the record` | `saveOpened` in a transaction that then throws: base row unchanged; `listOpened(baseStore, 'g')` is `[]` |
| `a second writer at a stale version loses after the first commits` (every configuration) | transaction A saves at `expected {e, 0}` and commits. Then transaction B saves at `expected {e, 0}` and resolves false, and the row stays at A's state with version 1 |
| `concurrent transactions writing one group at the same expected version: one wins` (`test.runIf(params.concurrentTransactions)`) | A and B both see version 0. A saves at `expected {e, 0}`; B's save at `expected {e, 0}` starts while A is open; A commits. B's save resolves false, the row is at A's state with version 1, and the two saves never both return true |
| `a writer blocked by a transaction that rolls back proceeds against the committed value` (`test.runIf(params.concurrentTransactions)`) | A saves at `expected {e, 0}`; transaction B's save at `expected {e, 0}` starts while A is open; A throws. B's save resolves true, and after B commits the row is at B's state with version 1 |
| `a blocked writer's compare-and-swap is evaluated after the lock is released` (`test.runIf(params.concurrentTransactions)`) | transaction B waits at `expected {e, 1}` while A saves version 1; A commits. B's save resolves true, so its CAS ran against the value after release, not the value at the start of the wait |

- [ ] **Step 2: Write the mls-rpc test** `packages/mls-rpc/test/group-state-scopes.test.ts`:
  - `testGroupStateScopesConformance({ label: 'memory world', createScopes: () => createMemoryGroupStateWorld().scopes, listOpened: (store, groupID) => store.listOpened(groupID), concurrentBaseReads: true, concurrentTransactions: true })`.
  - `testGroupStateStoreConformance` over `world.scopes.store(world.scopes.base)` (label `memory world, base scope`, `listOpened: (store, groupID) => store.listOpened(groupID)`).
  - A second run over a store from an open transaction (label `memory world, transaction scope`, with the same `listOpened`). `createStore` opens `withTransaction(base, ...)`, resolves a `defer()` with `store(tx)`, and holds the callback open on a `release` deferred. The registration keeps every `release` in an array, and an `afterEach` resolves them and awaits each transaction promise, so every transaction settles before the next case. Each case also runs under the default vitest timeout, so a hang fails explicitly.
  - Test `the conformance scopes shape and the port accept each other`, with mutual `toExtend` between `GroupStateScopes<MemoryScope>` and `ConformanceGroupStateScopes<MemoryScope>`.
  - Test `a write that waits past lockTimeoutMs rejects with MemoryLockTimeoutError`: with `lockTimeoutMs: 20`, open transaction A and save in it, then save the same group on base from inside A's callback. Expect `MemoryLockTimeoutError`. Then resolve A and expect A's row to be committed.

- [ ] **Step 3: Run and confirm the red phase.** Run the per-task gate. Expected: FAIL on the missing modules.

- [ ] **Step 4: Implement** the port type file, the conformance suite with its index exports, and the memory world.

- [ ] **Step 5: Run the per-task gate.** Expected: PASS.

- [ ] **Step 6: Mutation check.** Make each change below, confirm the named case fails, then restore it:
  - Run base `onCommit` callbacks on a microtask. Expected: the base-`onCommit` case fails.
  - Make transaction writes go straight to the committed values instead of the overlay. Expected: `a transaction write is invisible to the base store until commit` and `a rejected transaction keeps none of its writes ...` fail.
  - Make transaction reads skip their own overlay. Expected: the `memory world, transaction scope` store-suite run fails (`a compare-and-swap save replaces only the expected row` reads back the old row).
  - Evaluate the CAS against the value read before the wait. Expected: `concurrent transactions ... one wins` fails.
  - Keep the lock after a rollback. Expected: `a writer blocked by a transaction that rolls back ...` fails.

- [ ] **Step 7: Commit**

```bash
git add packages/mls-rpc packages/rpc-conformance packages/mls-rpc-testing pnpm-lock.yaml
git commit -m "feat(mls-rpc): GroupStateScopes port, conformance suite and memory world"
```

### Task 3: Port the registry source

**Files:**
- Create: `packages/mls-rpc/src/group-handle-registry.ts` (from `group-handle-registry.ts` 1-2409)
- Modify: `packages/mls-rpc/src/group-state-scopes.ts` (add hooks and precondition), `packages/mls-rpc/src/index.ts`, `packages/mls-rpc/package.json`
- Create: `packages/mls-rpc/test/fixtures/registry-world.ts`
- Test: `packages/mls-rpc/test/registry-smoke.test.ts`, `packages/mls-rpc/test/dependency-boundary.test.ts` (modify)

**Interfaces:**
- Consumes: `GroupStateScopes`, `GroupStateStore.saveOpened`, `DecryptFailure` (`./encryptor.js`), `LedgerEntrySlot` (`./mls.js`), `createMemoryGroupStateWorld`, `MemoryScope`.
- Produces, in `group-state-scopes.ts`:

```ts
export type GroupStateSaveInfo = {
  groupID: string
  epoch: number
  stateVersion: number
  epochAdvanced: boolean
  ledgerChanged: boolean
  handle?: GroupHandle
}

export type GroupStateSeedInfo = { groupID: string; handle: GroupHandle }

export type GroupStateSeededInfo = GroupStateSeedInfo & { previous: () => GroupHandle | null }

export type GroupStateDeleteInfo = { groupID: string; handle: GroupHandle }

export type GroupStateHooks<TScope> = {
  saveNeedsTransaction?(scope: TScope, info: GroupStateSaveInfo): boolean
  beforeSave?(tx: TScope, info: GroupStateSaveInfo): Promise<void>
  afterSave?(tx: TScope, info: GroupStateSaveInfo): Promise<void>
  beforeSeedSave?(tx: TScope, info: GroupStateSeedInfo): Promise<void>
  afterSeedSave?(tx: TScope, info: GroupStateSeededInfo): Promise<void>
  beforeDelete?(tx: TScope, info: GroupStateDeleteInfo): Promise<void>
}

export type GroupStatePrecondition<TScope> = (tx: TScope, next: GroupHandle) => Promise<boolean>
```

- Produces, in `group-handle-registry.ts` (public surface; private methods convert per the table below):

```ts
export type StateMismatch = { groupID: string; field: GroupStateMismatchError['field'] }
export class MissingGroupMLSStateError extends Error {}
export class GroupHandleConflictError extends Error {}
export class GroupStateUncertainError extends Error {}
export class NoPublishedAdmissionError extends Error {}
export type HandleCallOptions = { entrySlot?: LedgerEntrySlot; resolveLedgerEntries?: LedgerEntryResolver; onLedgerEntries?: LedgerEntrySink }
export type MutexTimeoutScheduler = (callback: () => void, delayMs: number) => { cancel(): void }
export type ScheduledTask = { cancel(): void }
export type ReceiveFlushScheduler = (callback: () => void | Promise<void>, delayMs: number) => ScheduledTask
export type ControlSnapshot = {
  anchor: GroupAnchor | null
  roster: RosterState
  ledger: ReadonlyArray<LedgerLogEntry>
  bindings: ReadonlyMap<string, LeafBinding>
  revokedDIDs: ReadonlySet<string>
  terminalRevokedDIDs: ReadonlySet<string>
  memberLongForms: ReadonlyMap<string, string>
}
export type RegistryHandleEvents = { [Event in keyof GroupHandleEvents]: { groupID: string; data: GroupHandleEvents[Event] } }
export type OpenStagedFn<T> = (handle: GroupHandle, persistOpened: (state: Uint8Array, record: PendingAppFrame) => Promise<void>) => Promise<T>

export type GroupHandleRegistryParams<TScope> = {
  runtime: Runtime
  scopes: GroupStateScopes<TScope>
  crypto?: CryptoProvider
  hooks?: GroupStateHooks<TScope>
  onAppOpenFailure?: (failure: DecryptFailure) => void
  logger?: Logger
  mutexTimeoutMs?: number
  scheduleMutexTimeout?: MutexTimeoutScheduler
  scheduleReceiveFlush?: ReceiveFlushScheduler
}
export type WithHandleParams<T, TScope> = {
  groupID: string
  fn: (handle: GroupHandle, persist: (handle: GroupHandle) => Promise<void>) => Promise<T>
  scope?: TScope
}
export type ReadHandleParams<T, TScope> = { groupID: string; fn: (handle: GroupHandle) => Promise<T> | T; scope?: TScope }
export type WithHandleReplacingParams<T, TScope> = {
  groupID: string
  fn: (handle: GroupHandle, persist: (handle: GroupHandle) => Promise<void>) => Promise<{ result: T; updated: GroupHandle }>
  scope?: TScope
}
export type InTransactionMutation<TScope> = { handle: GroupHandle; scope: TScope; expected: GroupStateVersion }
export type WithHandleReplacingInTransactionParams<T, TScope> = {
  groupID: string
  scope: TScope
  fn: (mutation: InTransactionMutation<TScope>) => Promise<{ result: T; updated: GroupHandle; persist?: boolean }>
  options?: HandleCallOptions
}
export type IsPersistedEpochParams<TScope> = { groupID: string; epoch: number; scope: TScope }
export type ReplaceHandleParams<TScope> = {
  groupID: string
  handle: GroupHandle
  scope?: TScope
  requireNewerEpoch?: boolean
  precondition?: GroupStatePrecondition<TScope>
  guard?: (live: GroupHandle) => void | Promise<void>
}
export type DeleteHandleParams<TScope> = {
  groupID: string
  scope: TScope
  expected?: GroupStateVersion
  authoritativeHandle?: GroupHandle
}
export type SeedParams<TScope> = { groupID: string; handle: GroupHandle; scope: TScope; replace?: boolean }

export class GroupHandleRegistry<TScope> {
  constructor(params: GroupHandleRegistryParams<TScope>)
  onHandleEvent<Event extends keyof RegistryHandleEvents>(name: Event, listener: (event: RegistryHandleEvents[Event]) => void): () => void
  openStaged<T>(groupID: string, fn: OpenStagedFn<T>): Promise<T>
  withHandle<T>(params: WithHandleParams<T, TScope>): Promise<T>
  withReceiveHandle<T>(groupID: string, fn: (handle: GroupHandle) => Promise<{ result: T; accepted: number }>): Promise<T>
  flushReceives(groupID: string): Promise<void>
  dispose(): Promise<void>
  withSenderHandle<T>(groupID: string, fn: (handle: GroupHandle) => Promise<T>): Promise<T>
  awaitRowOwner(groupID: string): Promise<void>
  readHandle<T>(params: ReadHandleParams<T, TScope>): Promise<T>
  isPersistedEpoch(params: IsPersistedEpochParams<TScope>): Promise<boolean>
  readControlSnapshot(groupID: string, options?: { scope?: TScope }): Promise<ControlSnapshot>
  withHandleReplacing<T>(params: WithHandleReplacingParams<T, TScope>): Promise<T>
  withHandleReplacingInTransaction<T>(params: WithHandleReplacingInTransactionParams<T, TScope>): Promise<T>
  groupEpoch(groupID: string): number | null
  handleLineage(groupID: string): number
  onHandleDisplaced(listener: (groupID: string) => void): () => void
  groupAdmission(groupID: string): SendAdmission
  onEpochChanged(listener: (groupID: string, epoch: number, members?: ReadonlySet<string>) => void): () => void
  onDecryptFailure(listener: (failure: DecryptFailure) => void): () => void
  reportDecryptFailure(failure: DecryptFailure): void
  onStateMismatch(listener: (mismatch: StateMismatch) => void): () => void
  reportStateMismatch(mismatch: StateMismatch): void
  invalidate(groupID: string): void
  replaceHandle(params: ReplaceHandleParams<TScope>): Promise<boolean>
  deleteHandle(params: DeleteHandleParams<TScope>): Promise<void>
  seed(params: SeedParams<TScope>): Promise<void>
  settled(groupID: string): Promise<void>
  refresh(groupID: string): Promise<void>
}
```

The four error classes keep their Kubun constructors (`groupID: string`), messages and `name` assignments. `MissingGroupMLSStateError` keeps its `code` getter (`'GROUP_MLS_STATE_MISSING'`). Private classes (`OpenCASConflictError`, `SenderLeaseSupersededError`, `SenderLeaseRequiredError`) stay unexported. `PublishedVersion` becomes `GroupStateVersion`.

- Produces, in `test/fixtures/registry-world.ts`:

```ts
export type StoreProbe = {
  count(method: keyof GroupStateStore, scope?: MemoryScope): number
  intercept<TMethod extends keyof GroupStateStore>(
    method: TMethod,
    wrap: (next: GroupStateStore[TMethod], scope: MemoryScope) => GroupStateStore[TMethod],
  ): () => void
}
export type ManualScheduler = {
  schedule: ReceiveFlushScheduler
  pending: Array<{ delayMs: number; cancelled: boolean }>
  runNext(): Promise<void>
}
export type RegistryMember = {
  did: string
  world: MemoryGroupStateWorld
  store: StoreProbe
  registry: GroupHandleRegistry<MemoryScope>
  restart(overrides?: RegistryOverrides): GroupHandleRegistry<MemoryScope>
}
export type RegistryOverrides = Partial<Omit<GroupHandleRegistryParams<MemoryScope>, 'scopes'>>
export type CreateRegistryGroupParams = { id: string; size: number; registry?: RegistryOverrides }
export type RegistryGroup = { groupID: string; real: RealGroup; members: Array<RegistryMember> }
export function createRegistryGroup(params: CreateRegistryGroupParams): Promise<RegistryGroup>
export function createManualScheduler(): ManualScheduler
```

`createRegistryGroup` builds a real group with `createRealGroupFactory(createLedgerEntrySlot)`. Each member gets its own world, so rows are per device, as Kubun keys them by `deviceID`. The world's `scopes.store` is wrapped by the probe, and each member is seeded through `registry.seed({ scope: world.scopes.base, ... })`. `restart` builds a second registry over the same world and probe.

**Port procedure.** Copy 1-2409 and apply these edits in order. Each line range names the Kubun code it replaces.

| Kubun | Port |
| --- | --- |
| imports 3-8, 36-46; `BINDING_EVIDENCE_BACKFILLED_KEY` 59 | delete; import `GroupStateScopes`, `GroupStateHooks`, `GroupStatePrecondition`, `GroupStateStore`, `StoredGroupState`, `GroupStateVersion` locally |
| `getKubunLogger('plugin-p2p:group-handle-registry')` 320 | `getLogger(['kumiai', 'mls-rpc', 'group-handle-registry'])` from `@sozai/log` |
| `#stores` / `params.stores` | `#scopes` / `params.scopes`; `this.#stores` as a scope becomes `this.#scopes.base` |
| `stores: StoreProvider` everywhere (params, `intent.stores`, `#restoring` entries) | `scope: TScope` (`intent.scope`) |
| `stores === this.#stores` | `scope === this.#scopes.base` |
| `stores.isTransactionBound` | `this.#scopes.isTransactionBound(scope)` |
| `stores.withTransaction(fn)`, `stores.onCommit(fn)`, `stores.onRollback(fn)` | `this.#scopes.withTransaction(scope, fn)`, `this.#scopes.onCommit(scope, fn)`, `this.#scopes.onRollback(scope, fn)` |
| `await getP2PStore(x)` | `await this.#scopes.store(x)` |
| `store.getMLSState(groupID, deviceID[, { includeDeleted: true }])` | `store.get(groupID[, { includeDeleted: true }])` |
| `GroupMLSState` | `StoredGroupState` |
| `row.is_deleted === 1` / `!== 1` | `row.deleted` / `!row.deleted` |
| `row.epoch` | `storedEpoch(row)`, a module helper returning `row.deleted ? row.epoch : row.serialized.epoch` |
| `row.state_version` | `row.stateVersion` |
| `row.sender_generation_hwm` | `row.senderGenerationHWM` (after a `!row.deleted` narrowing that the code already implies) |
| `fromMLSStateRow(row)` | `row.serialized` |
| `store.saveMLSState({ state: toMLSStateInsert(s, groupID, deviceID, v), nowMS, expected })` | `store.save({ groupID, serialized: s, stateVersion: v, expected })` |
| `p2pStore.deleteMLSState({ groupID, deviceID, nowMS, expected })` 1956-1966, 2011-2020 | `store.delete({ groupID, expected })` |
| `store.reserveSenderGenerations({ groupID, deviceID, ... })` 923 | drop `deviceID` |
| `#deviceID` field 274, 318 and the `deviceID` log fields 1703, 1918, 2232, 2278 | delete (ruling 4) |
| `store.saveOpenedAppFrame({...})` 398-416 | `store.saveOpened({ groupID, serialized: { ...captured.serialized, mlsState: staged.state }, stateVersion: captured.expected.stateVersion + 1, expected: captured.expected, record: staged.record })` |
| `effectiveOwnAgents` 201; params `controllerHeads`, `recomputeAccessDefaults` 83-84 and their fields | delete |
| `#bindingEvidence`, `backfillBindingEvidence`, `groupKind` 2030-2067; `invalidateGroupAccessDefaultProjections` and `#retainAccessDefaultRevocations` 2307-2361 | delete |
| `replaceHandle` head-condition block 1894-1912 | `if (precondition != null && !(await precondition(tx, handle))) return { result: false, updated: held, persist: false }`; the forced-transaction test 1887 uses `precondition != null` |
| `deleteHandle` 1953-1955 | `await this.#hooks?.beforeDelete?.(scope, { groupID, handle })` |
| `seed` 2133-2136 | `await this.#hooks?.beforeSeedSave?.(tx, { groupID, handle })` before the save |
| `seed` 2146-2155 | after the conflict check, `await this.#hooks?.afterSeedSave?.(tx, { groupID, handle, previous: () => (displacing ? (restored as RestoredHandle).handle : null) })` |
| `#persist` 2362-2408 | build `info: GroupStateSaveInfo = { groupID, epoch: serialized.epoch, stateVersion, epochAdvanced: serialized.epoch > expected.epoch, ledgerChanged, handle }`. Inside `persist(tx)`: uncertain check, store, `beforeSave?.(tx, info)`, `save`, conflict throw, `afterSave?.(tx, info)`, debug log. Return `this.#hooks?.saveNeedsTransaction?.(scope, info) === true ? withTransaction(scope, persist) : persist(scope)` |
| `#durableMutation` final save 1470-1482 | pass `ledgerChanged: updated.ledger.some(...)` and `handle: updated`; drop the kind argument |

`settled(groupID)` ports the waits at 2340-2341: `const entry = this.#entries.get(groupID)`, then `await entry?.writeGate` if set, then `await entry?.intent?.settled` if set. `refresh(groupID)` ports 2342: `await this.#loadRow({ scope: this.#scopes.base, groupID, generation: this.#generation(groupID) })`, discarding the result.

**Params conversions** (Rule 7). Body logic is unchanged and only the argument shapes change.

| Method | New shape |
| --- | --- |
| `withHandle`, `readHandle`, `withHandleReplacing`, `withHandleReplacingInTransaction`, `replaceHandle`, `deleteHandle`, `isPersistedEpoch`, `seed` | the `*Params` types above |
| `#durableMutation(groupID, stores, fn, options)` and its `fn(working, stores, expected, persist)` | `#durableMutation({ groupID, scope, fn, options })` with `fn({ handle, scope, expected, persist })` |
| `#withLockedHandle(groupID, options, fn, keepOnPersistError)` | `#withLockedHandle({ groupID, scope?, fn, keepOnPersistError? })` |
| `#persist(8 args)` | `#persist({ scope, groupID, serialized, stateVersion, expected, ledgerChanged?, handle? })` |
| `#restoreShared`, `#loadRequired`, `#loadRow` `(stores, groupID, generation)` | `({ scope, groupID, generation })` |
| `#mergeReceiveState(groupID, durable, volatile)` | `({ groupID, durable, volatile })` |
| `#publishEpoch(groupID, handle, members?)` | `({ groupID, handle, members? })` |
| `#restoredSenderTarget(groupID, epoch, hwm)` | `({ groupID, epoch, hwm })` |
| `#runLocked(groupID, entry, fn)` | `({ groupID, entry, fn })` |
| `#senderStateSnapshot(groupID, entry, epoch)`, `#renewSenderLease(groupID, entry, reservation)`, `#awaitRowOwner(groupID, entry, conflict)`, `#installCommittedIntent(groupID, entry, intent)` | `({ groupID, entry, epoch })` and the like, one object each |

Keep the raw `setTimeout` at 762-766 and 896-901, the `uncertainOpenDelay` backoff (505-509) and every constant (93-99) verbatim.

- [ ] **Step 1: Write the smoke test** `packages/mls-rpc/test/registry-smoke.test.ts`:

```ts
test('a seeded group reads back through the registry and persists a mutation', async () => {
  const group = await createRegistryGroup({ id: 'smoke', size: 2 })
  const [alice] = group.members
  expect(alice.registry.groupEpoch(group.groupID)).toBe(Number(group.real.committer.handle.epoch))
  const epoch = await alice.registry.readHandle({ groupID: group.groupID, fn: (handle) => Number(handle.epoch) })
  expect(epoch).toBe(alice.registry.groupEpoch(group.groupID))
  const savesBefore = alice.store.count('save')
  await alice.registry.withHandle({ groupID: group.groupID, fn: async () => undefined })
  expect(alice.store.count('save')).toBe(savesBefore + 1)
})

test('the registry satisfies the encryptor registry contract', () => {
  expectTypeOf<GroupHandleRegistry<MemoryScope>>().toExtend<MLSEncryptorRegistry>()
})
```

Extend `dependency-boundary.test.ts` with two tests. Both extract every module specifier with one regex that covers static `import ... from`, `export ... from`, side-effect `import '...'`, dynamic `import(...)` and `require(...)`:

```ts
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\brequire\s*\(\s*|^\s*import\s+)['"]([^'"]+)['"]/gm
const specifiers = (source: string): Array<string> => [...source.matchAll(SPECIFIER)].map((match) => match[1])
```

- `the registry stays above access and the GroupMLS port`: for `src/access.ts`, `src/mls.ts` and `src/crypto.ts`, no specifier matches `/group-handle-registry|registry-crypto|group-handle-access/`.
- `registry tests reach nothing internal`: for every file in `test/` whose name starts with `registry-` (plus `test/fixtures/registry-world.ts`):
  - no specifier matches `/^(node:)?module$|\/(src|lib)\/|^(\.\.\/){2,}/`;
  - the source matches neither `/\bcreateRequire\b/` nor `/\brequire\s*\(/`.

- [ ] **Step 2: Run and confirm the red phase.** Expected: FAIL on the missing modules.
- [ ] **Step 3: Port** per the tables. Add `@kokuin/crypto`, `@sozai/event` and `@sozai/log` (`catalog:`) to mls-rpc `dependencies`. Export every public name above from `src/index.ts`.
- [ ] **Step 4: Run the per-task gate.** Expected: PASS.
- [ ] **Step 5: Run the concept-ban check** over this task's added lines. Stage first, because new files are untracked: `git add packages/mls-rpc pnpm-lock.yaml`. Expected: no output.

```bash
git diff --cached -U0 -- . ':!docs/agents/plans/next/2026-12-05-b4c-kubun-adoption.md' ':!docs/superpowers' \
  | grep '^+' | grep -inE 'kubun|store-p2p|plugin-p2p|projection|binding.?evidence|group.?kind|own.?agents|custody|catalog[^:]|hozon|access.?default|head.?condition|getP2PStore|StoreProvider'
rtk proxy grep -rnE '^export .*(row|table)' -i packages/mls-rpc/src packages/rpc-conformance/src packages/mls-rpc-testing/src
```

The second command is the row-store leak check (ruling 13). It must also print nothing, as it does at `fe592734`.

- [ ] **Step 6: Run the full gate** (heavy-run protocol first). Expected: all green; `check:comments` reports 0.
- [ ] **Step 7: Commit**

```bash
git add packages/mls-rpc pnpm-lock.yaml
git commit -m "feat(mls-rpc): port the group handle registry over scopes, hooks and precondition"
```

### Task 4: Port the handle access and the crypto fast path, then run the conformance suites over them

**Files:**
- Create: `packages/mls-rpc/src/group-handle-access.ts` (from `group-handle-access.ts` 1-54), `packages/mls-rpc/src/registry-crypto.ts` (from `group-crypto.ts` 1-250)
- Modify: `packages/mls-rpc/src/index.ts`
- Test: `packages/mls-rpc/test/registry-ports-conformance.test.ts`

**Interfaces:**
- Consumes: Task 3's registry API and fixture. Also consumes `createGroupCrypto`, `deriveEntryKey`, `ENTRY_SEAL_LABEL`, `sealEntries` and `openEntries` from `./crypto.js`.
- Produces:

```ts
export type AdoptHandleParams<TScope> = {
  handle: GroupHandle
  guard: (live: GroupHandle) => void | Promise<void>
  precondition?: GroupStatePrecondition<TScope>
}
export type RegistryHandleAccessParams<TScope> = {
  registry: GroupHandleRegistry<TScope>
  groupID: string
  scope: TScope
  initialEpoch: number
  adoptHandle?: (params: AdoptHandleParams<TScope>) => Promise<void>
  precondition?: (next: GroupHandle) => GroupStatePrecondition<TScope> | undefined
}
export function createRegistryHandleAccess<TScope>(params: RegistryHandleAccessParams<TScope>): HandleAccess

export class DisplacedGroupHandleError extends Error {}
export type RegistryPendingAppFrames<TScope> = PendingAppFrames & { scope: TScope }
export type RegistryGroupCryptoParams<TScope> = {
  registry: GroupHandleRegistry<TScope>
  groupID: string
  initialEpoch: number
  runtime: Runtime
  beforeWrap?: () => Promise<void>
  pending?: RegistryPendingAppFrames<TScope>
}
export function createRegistryGroupCrypto<TScope>(
  params: RegistryGroupCryptoParams<TScope> & { pending: RegistryPendingAppFrames<TScope> },
): GroupCrypto & { pending: PendingAppFrames }
export function createRegistryGroupCrypto<TScope>(params: RegistryGroupCryptoParams<TScope>): GroupCrypto
```

Port notes:
- Access 41-50: `const precondition = params.precondition?.(next)`. With `adoptHandle`, call `adoptHandle({ handle: next, guard, precondition })`. Otherwise call `registry.replaceHandle({ groupID, handle: next, scope, precondition, guard })`, and throw `new Error('Group state precondition refused')` when a precondition was set and the call returned false.
- Crypto 53-97: the durable path builds `createGroupCrypto({ access: createRegistryHandleAccess({ registry, groupID, scope: pending.scope, initialEpoch }), runtime, pending: { persistOpened, list, complete } })`. `persistOpened` throws `'durable open persistence requires HandleAccess.open'` as at 62-64. `list` and `complete` call `pending.list()` and `pending.complete(id)` inside the same `AppFrameStorageError` wrapping as 65-94.
- Crypto 117-121 becomes `await params.beforeWrap?.()`, at the same point, before the lineage check at 122.
- Everything else (unwrap batch, cache key, `RECEIVE_DECRYPT_CHUNK`, `frameEpoch`, entry seals) ports verbatim. Imports become local (`./crypto.js`, `./group-handle-access.js`, `./group-handle-registry.js`).

- [ ] **Step 1: Write `registry-ports-conformance.test.ts`.** It holds the K-reg row and group-mls-conformance 702-707 (the 2 K rows owned here).
  - `testGroupCryptoConformance({ label: 'createRegistryGroupCrypto over the memory world', ... })`. Each member's crypto is `createRegistryGroupCrypto({ registry, groupID, initialEpoch, runtime })`. `setEpochHintOffset` shifts `initialEpoch` for a fresh crypto, mirroring the existing `ports-conformance.test.ts` pattern.
  - `testGroupCryptoConformance({ label: 'createGroupCrypto over registry HandleAccess', ... })`, using `createGroupCrypto({ access: createRegistryHandleAccess({ registry, groupID, scope: world.scopes.base, initialEpoch }) })`.
  - `testPendingGroupCryptoConformance({ label: 'createRegistryGroupCrypto with pending over the memory world', isStorageError: isAppFrameStorageError, createFixture })`. `pending` is `{ scope: base, list: () => baseStore.listOpened(groupID), complete: (id) => baseStore.completeOpened(groupID, id) }`. `failPersist` intercepts `saveOpened` to throw. `persistCalls` counts `saveOpened`. `restore()` builds a crypto over `member.restart()`.
  - `testGroupMLSConformance({ label: 'createGroupMLS over registry HandleAccess', ... })`, reusing `createRealBoundAdmission` and `createRealBoundRecovery` from `fixtures/bound-group.ts`.
- [ ] **Step 2: Run and confirm the red phase.** Expected: FAIL on the missing modules.
- [ ] **Step 3: Port both files** and export their names.
- [ ] **Step 4: Run the per-task gate.** Expected: PASS. A failing conformance clause is a port defect. Diff the code against the cited Kubun range, and do not edit the suites.
- [ ] **Step 5: Commit**

```bash
git add packages/mls-rpc
git commit -m "feat(mls-rpc): registry HandleAccess and GroupCrypto fast path with conformance runs"
```

### Task 5: Tests for the new port surfaces

**Files:**
- Test: `packages/mls-rpc/test/registry-hooks.test.ts`

**Interfaces:**
- Consumes: the Task 3 registry, Task 4 crypto, and the fixture.

- [ ] **Step 1: Write the tests.** They cover restore 514-540 and 541-591 (2 K rows) through `beforeDelete`, plus the new surfaces.

| Test | Key assertions |
| --- | --- |
| `beforeSave and afterSave bracket the row write with the save info` | a mutation advancing the epoch on base: a recorder hook sees `beforeSave`, the store `save` (via probe intercept), then `afterSave`, in that order; `info` equals `{ groupID, epoch: newEpoch, stateVersion: previous + 1, epochAdvanced: true, ledgerChanged: false, handle: updated }` |
| `a checkpoint save carries no handle` | `withHandleReplacing` calling `persist` mid-way: the checkpoint `info.handle` is undefined; the final save has `handle` |
| `a receive flush save carries no handle and runs the save hooks` | wrap two frames on Bob, unwrap them on Alice, then `flushReceives(groupID)`: `beforeSave` and `afterSave` run once each with `info.handle` undefined, `epochAdvanced` false, `ledgerChanged` false and `stateVersion` = previous + 1; `saveNeedsTransaction` receives the same info |
| `a sender lease renewal writes through the reservation and runs no save hook` | wraps past the renewal threshold (48 of 64): `count('reserveSenderGenerations')` rises by 1 with the dirty receive state in `senderState`, and `beforeSave`, `afterSave` and `saveNeedsTransaction` are not called (registry 909-965 writes only through `reserveSenderGenerations`) |
| `ledgerChanged is true only when the updated ledger gains an entry` | a mutation adding a ledger entry vs one that does not |
| `saveNeedsTransaction decides whether the save opens a transaction` | the hook returning true: `beforeSave` receives a scope with `isTransactionBound` true; returning false or absent: it receives `world.scopes.base` |
| `a throwing afterSave rolls back a forced transaction and publishes nothing` | the hook returns true; `afterSave` throws `boom`: the mutation rejects with `boom`; the stored row keeps its old version; `groupEpoch` is unchanged |
| `seed calls beforeSeedSave and afterSeedSave inside its transaction` | both receive the same transaction scope; `previous()` returns null on a first seed and the displaced handle on `seed({ replace: true })` over a live row |
| `a rolled-back seed discards the seed hooks' transaction` | `afterSeedSave` throws: no row, no cache entry, `groupEpoch` null |
| `beforeDelete receives the handle being deleted before the tombstone` | `deleteHandle` on base: the hook sees the row still live and `info.handle.epoch` equals the stored epoch |
| `a cached row copy continues within the locally held sender lease` (restore 514-540) | `beforeDelete` captures the handle copy; the sender lease continuity assertions of 514-540 hold on it |
| `a storage copy continues within the local sender lease` (restore 541-591, `test.each` dirty receives / moved row) | same seam, the 541-591 assertions |
| `replaceHandle with a precondition forces a transaction and passes it the offered handle` | precondition spy receives `(tx, next)` with `isTransactionBound(tx)` true and `next` the offered handle |
| `a refusing precondition leaves the held handle and row untouched` | precondition returns false: `replaceHandle` resolves false; row version unchanged |
| `a precondition inside a caller transaction runs on that transaction` | `withTransaction(base, (tx) => replaceHandle({ scope: tx, precondition }))`: the precondition receives that exact `tx` |
| `registry access forwards its precondition and refuses when it fails` | `createRegistryHandleAccess({ precondition: () => async () => false })`: `replace` rejects `'Group state precondition refused'`; with `adoptHandle`, it receives `{ handle, guard, precondition }` |
| `settled waits for an open transaction intent` | a mutation inside an open transaction: `settled` is pending until the transaction commits |
| `refresh publishes a row changed outside the registry` | an external save through the world bumps the epoch: after `refresh`, `groupEpoch` shows it |
| `settled and refresh on a group never loaded` | `settled('none')` and `refresh('none')` both resolve; `groupEpoch('none')` stays null; `count('save')` unchanged |
| `settled and refresh on a group whose row was deleted` | after an external `delete` through the world's base store, `settled(groupID)` resolves; `refresh(groupID)` makes `readControlSnapshot` throw `MissingGroupMLSStateError` and `groupEpoch` null |
| `refresh after an external tombstone and same-epoch revival publishes the revived row` | external delete, then an external compare-and-swap revival at a higher version: after `refresh`, `readHandle` returns the revived state |
| `beforeWrap runs before every wrap` | spy called once per wrap, before `reserveSenderGenerations` |
| `a rejecting beforeWrap reserves and spends nothing` | wrap rejects with that error; `count('reserveSenderGenerations')` unchanged; the next wrap seals at the same sender generation |
| `the durable open saves through saveOpened` | `unwrap({ frame })`: `count('saveOpened')` is 1 and `count('save')` is 0 |

- [ ] **Step 2: Run the per-task gate.** Expected: PASS. A FAIL is a port defect, so fix the port, not the test.
- [ ] **Step 3: Mutation check.** Make each change below, confirm a named test fails, then restore it:
  - Drop the `afterSave` call. Expected: `beforeSave and afterSave bracket ...` fails.
  - Ignore `saveNeedsTransaction`. Expected: `saveNeedsTransaction decides ...` fails.
  - Skip the precondition call. Expected: `a refusing precondition ...` fails.
  - Make `settled` return at once. Expected: `settled waits ...` fails.
  - Make `refresh` a no-op. Expected: `refresh publishes ...` fails.
  - Drop `beforeWrap`. Expected: `beforeWrap runs ...` fails.
  - Drop `beforeDelete`. Expected: `beforeDelete receives ...` fails.
  - Drop `afterSeedSave`. Expected: `seed calls ...` fails.
- [ ] **Step 4: Commit**

```bash
git add packages/mls-rpc/test/registry-hooks.test.ts
git commit -m "test(mls-rpc): pin the registry hooks, precondition, settled/refresh and beforeWrap"
```

### Task 6: Cache, read and basic mutation behaviour

**Files:**
- Test: `packages/mls-rpc/test/registry-cache.test.ts`

These are 20 K rows. Every row cites `group-handle-registry.test.ts` unless another file is named. Port each case's assertions over the fixture, using the probe in place of `vi.spyOn(store, ...)`.

| Test (port vocabulary) | Kubun source | Key assertion |
| --- | --- | --- |
| `a first acquire reads the store once and caches` | 969-988 | `count('get')` 1 after two `withHandle` calls |
| `concurrent first acquires share one store read` | 989-1015 | `count('get')` 1 |
| `the per-group mutex runs callbacks in order` | 1016-1040 | order `[1, 2, 3]` |
| `withHandle saves after a successful callback` | 1041-1058 | `count('save')` 1, version +1 |
| `a lost compare-and-swap rejects the operation` | 1059-1078 | rejects `GroupHandleConflictError`, result not returned |
| `an identical later row cannot authorise an older failed save` | 1079-1098 | CAS by version |
| `a throwing callback saves nothing` | 1099-1120 | `count('save')` 0 |
| `invalidate forces a store read` | 1121-1139 | `count('get')` +1 |
| `a missing row raises MissingGroupMLSStateError` | 1140-1153 | `instanceof` |
| `seed saves and primes the cache` | 1154-1173 | no `get` on the first `withHandle` |
| `a seed inside a rolled-back transaction leaves no cache entry` | 1174-1213 | after rollback, `groupEpoch` null and a read throws Missing |
| `withHandleReplacing saves and publishes the returned handle` | 1611-1635 | |
| `a throwing replacing callback saves nothing` | 1789-1806 | |
| `a failed save neither publishes nor persists the staged ledger` | 1807-1871 | intercept `save` to throw: `readControlSnapshot().ledger` and the stored row both lack the entry |
| `readHandle hands out a clone without restoring` | restore 152-163 | `count('get')` 0 for a cached read; mutating the clone leaves the next read intact |
| `private reads and mutations keep ledger callbacks` | restore 164-182 | |
| `a mutation works on a clone without restoring` | restore 183-193 | |
| `readHandle never saves` | group-handle-read 94-113 | `count('save')` 0 |
| `readControlSnapshot returns a copy` | group-mutex-db-deadlock 112-124 | mutating the returned maps does not change the next snapshot |
| `a mutex wait times out on the injected timer, not wall time` | runtime-clock-groups 167-195 | `scheduleMutexTimeout` fires: rejects with the lock message; with a frozen clock it still fires |

- [ ] **Step 1: Write the tests.**
- [ ] **Step 2: Run the per-task gate.** Expected: PASS. Fix the port on a failure.
- [ ] **Step 3: Mutation check.** Remove the `#restoreShared` in-flight reuse, and the concurrent-acquire case must fail. Remove the `entry.mutex.run` wrapper, and the ordering case must fail. Restore both.
- [ ] **Step 4: Run the full gate** (heavy-run protocol first).
- [ ] **Step 5: Commit** `test(mls-rpc): registry cache, read and mutation behaviour`.

### Task 7: Transaction-scope behaviour

**Files:**
- Test: `packages/mls-rpc/test/registry-transactions.test.ts`

These are 28 K contract rows. Each uses `world.scopes.withTransaction(world.scopes.base, ...)` where Kubun used `db.withTransaction`. Rollback is a thrown sentinel caught by the test.

| Test | Kubun source | Key assertion |
| --- | --- | --- |
| `committed deletion clears an unavailable roster snapshot before a same-epoch observation` | registry 496-577 | listener re-notified once |
| `a delayed seed commit hook cannot publish an older epoch over a newer base seed` | registry 715-765 | `groupEpoch` stays newer |
| `a delayed delete hook cannot hide a newer committed rejoin` | registry 766-803 | |
| `a rolled-back replace never moves the published epoch ahead of the row` | registry 804-968 | both sub-flows: `groupEpoch` and snapshot unchanged |
| `a transactional seed is private to its scope and gone after rollback` | registry 1214-1249 | |
| `seed then replace in one transaction publishes nothing before commit or after rollback` | registry 1250-1291 | |
| `seed then replace in one transaction publishes only the final epoch on commit` | registry 1292-1387 | |
| `a cold transactional load keeps the committed snapshot readable on base` | registry 1388-1434 | |
| `a base snapshot read during an open transactional mutation resolves to the committed snapshot` (`test.each` rollback / commit) | registry 1435-1528 | resolves before the transaction ends |
| `a transactional delete keeps the prior snapshot until commit` (`test.each`) | registry 1529-1571 | |
| `a transactional teardown leaves the committed row until commit` | registry 1572-1610 | |
| `a caller-owned replacement stays private until commit` | registry 1636-1673 | |
| `an older same-epoch save cannot overwrite a committed ledger` | registry 1674-1735 | |
| `a failed second replacement leaves the transaction intent guarded` | registry 1736-1788 | rollback publishes nothing |
| `a transaction reads the saved row while a base write sits between save and publish` (`test.each` receive flush / staged open / durable mutation) | restore 194-321 | |
| `a transaction refresh takes advanced control state and skips reserved sender generations` | restore 322-430 | |
| `a caller transaction cannot publish a sender behind intervening live sends` | restore 622-638 | |
| `a rolled-back cold delete restores once and leaves restartable state` (`test.each` restore count / restart state) | restore 787-811 | |
| `two restored registries get disjoint sender leases` | group-crypto 451-487 | `member.restart()` twice: leases do not overlap |
| `a wrap after a rolled-back transactional replace seals at the committed epoch` | group-crypto 585-631 | |
| `a base wrap during an open transactional replace neither waits on nor sees it` | group-crypto 658-698 | |
| `a transactional replace carries dirty receives into its own save` | group-crypto 977-1015 | |
| `after a transactional replace that flushed receives, the published version matches the row` | group-crypto 1016-1046 | |
| `withHandleReplacingInTransaction stays private to its scope` | group-handle-concurrency 226-262 | |
| `a base persist racing a transactional one conflicts within the mutex timeout` | group-handle-concurrency 289-332 | rejects `GroupHandleConflictError` |
| `an epoch is never published before the row that carries it` | group-handle-concurrency 333-411 | |
| `admission changes only after the transactional replace commits` | handle-access-admission 88-153 | |
| `adoption confirms only after the outermost transaction commits` (`test.each` durableAdoptions) | handle-access-admission 245-316 | |

- [ ] **Step 1: Write the tests.**
- [ ] **Step 2: Run the per-task gate.** Expected: PASS. If `MemoryLockTimeoutError` surfaces, apply ruling 14: compare against the real-backend outcome before changing either side.
- [ ] **Step 3: Mutation check.** Make the registry's intent `onCommit` publish at once instead of on commit, and the private-until-commit cases must fail. Drop the `onRollback` intent clear, and the failed-second-replacement case must fail. Restore both.
- [ ] **Step 4: Commit** `test(mls-rpc): registry transaction-scope behaviour`.

### Task 8: Epochs, mismatch, admission and access adoption

**Files:**
- Test: `packages/mls-rpc/test/registry-epochs.test.ts`, `packages/mls-rpc/test/registry-access.test.ts`

These are 20 K rows.

| Test | Kubun source | Key assertion |
| --- | --- | --- |
| `a same-epoch fork drops the live handle and reports one mismatch without merging` (`test.each` staged open / transaction refresh / receiver drain) | registry 226-302 | one `onStateMismatch`; no CAS merge save |
| `a commit received during a merged save drops the incompatible live handle` | registry 303-343 | `GroupStateMismatchError`; the next read reloads |
| `epoch events carry the committed roster across removal and re-add` | registry 344-421 | |
| `an unavailable committed roster publishes no members and allows same-epoch recovery` | registry 422-495 | |
| `a newer Welcome seeds over a removed row with one save` | registry 578-662 | |
| `restore resumes the sender at the stored high-water mark` | registry 663-679 | |
| `delete then same-epoch seed revives the tombstone` (`test.each` missing-row load false / true) | registry 680-714 | |
| `a read racing a replace does not republish the older epoch` | group-handle-concurrency 188-225 | |
| `a replace with an older handle is refused after a newer commit` | group-handle-concurrency 263-288 | |
| `groupAdmission is synchronous and published with the epoch` | handle-access-admission 35-87 | |
| `an unpublished admission raises NoPublishedAdmissionError` | handle-access-admission 154-171 | |
| `adoption emits each revocation event once` | handle-access-admission 172-244 | `onHandleEvent('deviceRevoked')` once |
| `access replace runs the guard before the save` (registry-access file) | group-handle-access 73-92 | |
| `a throwing guard leaves the cached handle and the row untouched` | group-handle-access 93-109 | |
| `guardedReplace accepts the registry access` | group-handle-access 110-116 | |
| `the guard runs when replace is refused as stale` | group-handle-access 117-125 | |
| `access mutate's persist checkpoint saves before the mutation resolves` | recovery 184-216 | probe `save` count during the callback |
| `access replace forwards its bound scope and the guard` | recovery 217-232 | |
| `composed recovery refuses a stale reply that drops a known root denial` (composed row only) | group-mls-conformance 709-750 | |
| `composed adoption refuses a candidate that lost a denial learnt meanwhile` | group-mls-conformance 752-772 | |

- [ ] **Step 1: Write the tests.**
- [ ] **Step 2: Run the per-task gate.** Expected: PASS.
- [ ] **Step 3: Mutation check.** Remove `reportStateMismatch` from `#mergeReceiveState`, and the fork case must fail. Remove the guard call in `replaceHandle`, and the guard-order case must fail. Restore both.
- [ ] **Step 4: Commit** `test(mls-rpc): registry epochs, admission and access adoption`.

### Task 9: Restore and the sender lease

**Files:**
- Test: `packages/mls-rpc/test/registry-sender.test.ts`

These are 23 K rows.

| Test | Kubun source | Key assertion |
| --- | --- | --- |
| `a staged open clones the held handle without restoring` | restore 431-438 | |
| `merging dirty receives into a moved row restores no handle` | restore 439-513 | |
| `a staged open racing a live send keeps the local sender lease` | restore 592-621 | |
| `a restore after a crash starts past the reserved generations` | restore 639-757 | |
| `replacing a cached handle restores nothing and leaves restartable state` (`test.each`) | restore 758-786 | |
| `a newer row version beats a warm cache` | restore 866-904 | |
| `a row matching the local handle triggers no restore` (`test.each`) | restore 905-943 | |
| `each row-versus-handle mismatch falls back to a store restore` (`test.each` epoch / tree hash / crash replay / corrupt epoch / unsafe epoch) | restore 944-999 | |
| `an obsolete state row surfaces UnsupportedStateVersionError` | restore 1000-1025 | registry assertion only |
| `restore fast-forwards a sender far behind its mark without encrypting` | sender-ratchet-restore 175-208 | |
| `a state with unapplied proposals restores without advancing` | sender-ratchet-restore 209-229 | |
| `a lapsed leaf restores as stored and wrap raises LeafLapsedError` | sender-ratchet-restore 230-271 | |
| `a renewal whose receive flush loses its compare-and-swap still sends` | sender-ratchet-restore 272-325 | |
| `a renewal that keeps losing its compare-and-swap still sends` | sender-ratchet-restore 326-380 | |
| `a renewal that never wins gives up without encrypting` | sender-ratchet-restore 381-448 | `GroupHandleConflictError`; no generation spent |
| `each restart consumes one lease` | sender-ratchet-restore 449-486 | |
| `a reopened sender never reuses an application generation` | group-crypto 250-285 | |
| `a crash mid-lease resumes at the mark and the receiver accepts the gap` | group-crypto 286-334 | |
| `a reserved but unused lease is skipped after a crash` | group-crypto 335-374 | |
| `one reservation covers many wraps without state saves` | group-crypto 375-405 | |
| `concurrent wraps share one lease and one restore` | group-crypto 406-450 | `count('reserveSenderGenerations')` 1, `count('get')` 0, mark 64 |
| `a sender reserves 64 generations and the receiver opens the next frame` | group-crypto 488-512 | |
| `a restore inside a transaction does not use the timer yield` | mls-write-yield 232-264 | `restoreGroupState` gets `yield: false` under a transaction scope; assert through the time a `vi.useFakeTimers` clock sees no scheduled timer |

- [ ] **Step 1: Write the tests.**
- [ ] **Step 2: Run the per-task gate.** Expected: PASS.
- [ ] **Step 3: Mutation check.** Set `SENDER_LEASE_SIZE` to 32, and the 64-generation case must fail. Skip `advanceRestoredSender` in `#loadRow`, and the crash-restore case must fail. Restore both.
- [ ] **Step 4: Run the full gate** (heavy-run protocol first).
- [ ] **Step 5: Commit** `test(mls-rpc): registry restore and sender lease`.

### Task 10: Receive batching and the crypto fast path

**Files:**
- Test: `packages/mls-rpc/test/registry-receive.test.ts`, `packages/mls-rpc/test/registry-crypto.test.ts`
- Modify: `packages/mls-rpc/test/encryptor.test.ts`

These are 27 K rows. Use `createManualScheduler()` for `scheduleReceiveFlush` wherever Kubun used timers.

| Test | Kubun source | Key assertion |
| --- | --- | --- |
| `a persisted receive is not replayable after restart` | group-crypto 513-547 | |
| `replacing with a same-epoch older handle keeps consumed receives` | group-crypto 548-584 | |
| `concurrent unwraps of one ciphertext share one open` | group-crypto 722-749 | |
| `a burst is one receive save and handles a duplicate generation` | group-crypto 750-788 | |
| `the 64th accepted frame flushes at once` | group-crypto 789-819 | |
| `a 128-frame delivery saves at each 64-frame boundary` | group-crypto 820-848 | `count('save')` 2 |
| `overlapping flush requests save once per 64 frames` | group-crypto 849-910 | |
| `a lone frame flushes on the 250 ms schedule` | group-crypto 911-939 | `pending[0].delayMs` 250 |
| `a replace folds dirty receives into its own save` | group-crypto 940-976 | |
| `dispose awaits an in-flight receive save` | group-crypto 1047-1096 | |
| `a replace waits for the in-flight save and the receive queued behind it` | group-crypto 1097-1173 | |
| `a failed receive save stays dirty and the next flush retries` | group-crypto 1174-1204 | |
| `lease renewal writes dirty receives with it` | group-crypto 1205-1234 | |
| `renewal waits for the in-flight receive save` | group-crypto 1235-1311 | |
| `a delayed save does not fail an earlier receive` | group-crypto 1312-1369 | |
| `concurrent receive saves merge consumed generations` | group-crypto 1370-1424 | |
| `a flush losing to a newer epoch reloads that epoch` | group-crypto 1425-1495 | |
| `composed crypto over access keeps lease and flush save counts` | handle-access-composition 174-246 | |
| `the v1 entry seal keeps its known-answer bytes` (registry-crypto file) | group-crypto 157-226 | Check `standalone-helpers.test.ts` first; if it already pins the same vector, assert through `createRegistryGroupCrypto.sealEntries` only |
| `the unwrap cache key includes the expected AAD` | group-crypto 1530-1560 | |
| `a refused decrypt rejects only its caller, with no unhandled rejection` | group-crypto 1561-1583 | |
| `exportSecret equals the handle exporter under the caller label` | group-crypto 1616-1630 | |
| `a stale-epoch frame is refused without consuming a receive key` | group-crypto 1643-1703 | rejects `FrameEpochError` with `{ frameEpoch, handleEpoch: frameEpoch + 1 }`; the serialized `mlsState` read through `readHandle` before and after is equal. The check runs inside the `withReceiveHandle` callback (Kubun `group-crypto.ts` 145-155), so the test must not assert that the callback is never entered |
| `two entry seals of the same bytes differ` | group-crypto 1737-1754 | |
| `a tampered entry blob is refused without the unsupported-version error` | group-crypto 1755-1777 | |
| `an epoch event with no roster clears outstanding dialer requests` (encryptor.test.ts) | mls-encryptor 715-726 | over `EncryptorTestRegistry` |
| `a throwing roster lookup clears outstanding dialer requests` (encryptor.test.ts) | mls-encryptor 727-741 | |

- [ ] **Step 1: Write the tests.**
- [ ] **Step 2: Run the per-task gate.** Expected: PASS.
- [ ] **Step 3: Mutation check.** Set `RECEIVE_FLUSH_FRAMES` to 65, and the 64th-frame case must fail. Drop `expectedAAD` from the unwrap cache key, and the AAD case must fail. Restore both.
- [ ] **Step 4: Commit** `test(mls-rpc): registry receive batching and crypto fast path`.

### Task 11: Durable open and the uncertain open

**Files:**
- Test: `packages/mls-rpc/test/registry-durable-open.test.ts`

These are 31 K rows from `support/durable-open-registry-suite.ts`. The registry is built with a `createManualScheduler()` and `mutexTimeoutMs: 250`. Where Kubun spied on `saveOpenedAppFrame`, intercept `saveOpened`.

| Test | Lines | Key assertion |
| --- | --- | --- |
| `a durable open saves the pending frame and the consumed ratchet in one saveOpened` | 257-271 | |
| `a framed open needs the pending port before consuming a key` | 272-292 | |
| `pending list and complete faults surface as storage errors` | 293-318 | `isAppFrameStorageError` |
| `a delayed older save cannot restore a consumed key` | 319-350 | |
| `a staged open retries from a newer row after losing its compare-and-swap` | 351-376 | |
| `an external compare-and-swap miss keeps dirty receives` | 377-418 | |
| `a drain after an open leaves the cache at the row` | 419-448 | |
| `a wrap between staging and publish keeps a unique generation` | 449-466 | |
| `a fault after the staged write recovers in the same process` | 494-528 | |
| `failed writes keep spent keys spent` | 529-547 | |
| `a committed open plus a failed flush reloads before the next open` | 548-572 | |
| `an uncertain open refuses every access without reading the store` | 573-605 | `GroupStateUncertainError`; `count('get')` 0 |
| `an uncertain group in a transaction rejects before any base read` | 606-617 | `count('get', base)` 0 |
| `an intent installed during an uncertain open does not publish` | 618-638 | |
| `the scheduled status check resolves an uncertain open` (`test.each` committed false / true) | 639-666 | |
| `a failed status read keeps the group uncertain and reschedules` | 667-682 | |
| `invalidate does not clear an uncertain open` | 683-695 | |
| `the app lane retries a frame received while its group is uncertain` | 696-745 | drive through `createGroupPeer` with `FakeHub` from `fixtures/fake-hub.ts` and the registry crypto with `pending`: the first delivery fails with a storage error and the cursor stays put; after `scheduler.runNext()`, a later delivery stores one pending record |
| `renewal reserves nothing when the group turns uncertain mid-flush` | 746-766 | |
| `dispose cancels the scheduled status check` | 767-779 | |
| `dispose bounds a hanging status read and logs the unsaved generations` | 780-799 | inject `logger` with `vi.fn` methods; `error` called with `'dispose: unpersisted receive generations'` |
| `dispose logs dirty generations when its final status read fails` | 800-817 | |
| `dispose logs a generation spent after the last receive save` | 818-842 | |
| `an invalidating open saves later dirty receives before reloading` | 843-862 | |
| `a mutex timeout after the commit invalidates the cache` | 863-933 | `scheduleMutexTimeout` injected |
| `a failed recovery invalidates and rethrows` | 934-960 | |
| `an invalidating open keeps keys for untouched sender branches` | 961-1049 | |
| `a flush losing to the staged write merges its dirty generations` | 1050-1068 | |
| `a send renewing during a caller transaction waits for it, then sends` | 1069-1088 | |
| `a send renewing during a staged open waits for it, then sends` | 1089-1114 | |
| `a renewal with unflushed receives leaves their keys in the stored row` | 1115-1138 | |

- [ ] **Step 1: Write the tests.** No test file may use `node:module`, `createRequire` or `require(...)`, or reach into another package's `src/` or `lib/` through any import form, static, dynamic or re-export. The Task 3 `registry tests reach nothing internal` test enforces this.
- [ ] **Step 2: Run the per-task gate.** Expected: PASS.
- [ ] **Step 3: Mutation check.** Remove `#throwIfUncertainOpen` from `readHandle`, and the refuse-every-access case must fail. Skip setting `uncertainOpen` after a non-CAS write fault, and the recover-in-process case must fail. Restore both.
- [ ] **Step 4: Commit** `test(mls-rpc): registry durable and uncertain open`.

### Task 12: Docs, changeset, Kubun adoption brief and the final gate

**Files:**
- Modify: `packages/mls-rpc/README.md` (`## Exports` list, plus a new `## GroupHandleRegistry` section)
- Modify: `.changeset/sweet-bears-sing.md` (append a section)
- Create: `docs/agents/plans/next/2026-12-05-b4c-kubun-adoption.md`

- [ ] **Step 1: README.** Add the registry, access and fast-path exports to `## Exports`. Add a section of 15-25 lines that describes the surface:
  - what `GroupStateScopes` must guarantee (the scopes suite clauses);
  - when each hook runs and inside which scope;
  - that a precondition forces a transaction;
  - that `settled` and `refresh` exist for host work after commit.

  Describe the surface only, not the history. Do not use Kubun names.
- [ ] **Step 2: Changeset.** Append one section. Do not change the frontmatter, because `@kumiai/mls-rpc` and `@kumiai/rpc-conformance` are already `minor`. Do not use the word Kubun. Cover these points:
  - New `GroupHandleRegistry<TScope>`, `createRegistryHandleAccess`, `createRegistryGroupCrypto`, `DisplacedGroupHandleError`, the four registry errors, and the port types `GroupStateScopes`, `GroupStateHooks`, `GroupStatePrecondition` and the hook info types.
  - BREAKING: `GroupStateStore` requires `saveOpened`, which atomically saves the state and the opened pending record. A known frame ID keeps its first record.
  - BREAKING: `GroupStateStoreConformanceParams` requires `listOpened` and is generic over the store. `ConformanceGroupStateStore` gains `saveOpened`. BREAKING: `createMemoryGroupStateStore` and `MemoryGroupStateStore` leave `@kumiai/rpc-conformance`, and the memory double now lives in the private `@kumiai/mls-rpc-testing`, with `listOpened` and `completeOpened`. `GroupHandleRegistryParams` has no `deviceID`: bind device context on the injected `logger`.
  - New `testGroupStateScopesConformance` with `concurrentBaseReads` and `concurrentTransactions`.
  - New dependencies of `@kumiai/mls-rpc`: `@kokuin/crypto`, `@sozai/event`, `@sozai/log`.
  - The registry's public signatures that take params objects: `readHandle`, `withHandle`, `withHandleReplacing`, `withHandleReplacingInTransaction`, `replaceHandle`, `deleteHandle`, `isPersistedEpoch`, `seed`, and `adoptHandle` on the access.
- [ ] **Step 3: Write the adoption brief** in the B4b brief's shape: title, a context paragraph, the port tables, `## Steps`, `## Verify`. Write it in normal prose with ` - ` dashes. Do not reference `docs/superpowers/`. Contents:
  1. **Context.** Kubun swaps its registry, handle access and crypto fast path for the `@kumiai/mls-rpc` ones, in the linked Yosura dev stack, after B4a and B4b. It stays dev-mode until 0.14.
  2. **Port implementations.** Each implementation runs over `KubunDB` and store-p2p:
     - `GroupStateScopes<StoreProvider>`: `base: db`; the other members delegate to the provider; `store(scope)` is `createGroupStateStore({ store: await getP2PStore(scope), deviceID, now })`.
     - `saveOpened` maps to `saveOpenedAppFrame` (record fields `frameID`, `topicID`, `protocol`, `segment`, `position`, `payload`, `senderDID`).
     - The hooks, in a table from hook to the Kubun code it now holds:
       - `saveNeedsTransaction`: `(info.handle != null && info.epochAdvanced) || (scope.hasStore('graph') && (info.epochAdvanced || info.ledgerChanged))`.
       - `beforeSave`: projection invalidation when `epochAdvanced || ledgerChanged`, then `markGroupProjectionsDirty` at `${epoch}:${stateVersion}` when `epochAdvanced`, then `recordBindingEvidence` when `handle` is set.
       - `afterSave`: `setGroupKind` when `handle != null && epochAdvanced`.
       - `beforeSeedSave`: `recordBindingEvidence`.
       - `afterSeedSave`: the kind lookup with `previous()`, projections and the kind write.
       - `beforeDelete`: projections plus `#retainAccessDefaultRevocations` for an `ownAgents` group.
     - The precondition built from `controllerHeads` (the old 1894-1912 body, including `ControllerHeadAuthorityUnavailableError`).
     - The crypto `beforeWrap` own-agents check, and `pending` over `listPendingAppFrames` and `completePendingAppFrame`.
  3. **The wrapper class** that keeps the S-bucket behaviour. It holds a `GroupHandleRegistry<StoreProvider>` and adds:
     - `backfillBindingEvidence`;
     - `groupKind`;
     - `invalidateGroupAccessDefaultProjections`, rebuilt on `readControlSnapshot`, `settled` and `refresh`;
     - `effectiveOwnAgents` on its `ControlSnapshot` type;
     - re-exports of kumiai's error classes, because Kubun relies on `instanceof`;
     - a translation of the access error `'Group state precondition refused'` back to Kubun's `'Recovery head condition refused'`;
     - a registry `logger` built as `getKubunLogger('plugin-p2p:group-handle-registry').with({ deviceID })`, because the kumiai registry takes no `deviceID`.

     It must also cover the params-object signature changes (list them), the call-site migration count, and the `test-p2p-integration` import re-point.
  4. **A-bucket tests, about 0.9k lines:**
     - the `GroupStateScopes` conformance suite over SQLite (`concurrentBaseReads: false`, `concurrentTransactions: false`) and Postgres (both `true`). The stale-version case runs on both;
     - `GroupStateStore` conformance with `listOpened` on both backends;
     - the kept real-DB cases: deadlock 77, 175, 203, 241, 277 and 301; durable-open 467; durable-delivery-e2e 482; receive-drain-intent-race; mls-write-yield 152; group-state-store 36; group-crypto 1829; the bench; the pending-crypto runners.
     - The durable-open runners shrink to these.
  5. **D-bucket deletions, listed by file and line range** from the triage (`group-handle-registry.test.ts` 1872; group-crypto 227, 699, 1496, 1584, 1631, 1704, 1778, 1791, 1811; sender-ratchet-restore 141; handle-access-composition 118, 247; group-handle-read 114; the `group-crypto-conformance` registrations). Also list the 17 `mls-encryptor*` deletions (`mls-encryptor.test.ts` except 715 and 727, `mls-encryptor-duplicate.test.ts`, `mls-encryptor-multi.test.ts`).
  6. **Delete** `group-handle-registry.ts`, `group-handle-access.ts` and `group-crypto.ts`, plus the K-bucket test cases that now live in kumiai.
  7. **Verify:** `pnpm run lint`, repo-wide `test:types`, plugin-p2p `test:unit`, and the 110 fixture-only files green as the acceptance gate.
  8. **If a conformance clause fails,** report the clause to the kumiai session. Do not change the suite or the adapter to pass it.
- [ ] **Step 4: Run the concept-ban check** from Task 3 over the whole branch and the working tree. `git diff main -U0` covers commits plus uncommitted tracked changes. Mark untracked files intent-to-add first (`git add -N .`), so they appear in the diff too. Use the same filters as Task 3, then run the Task 3 row/table leak grep. Also check that `git status --porcelain` lists nothing outside this task's files. Expected: no output from either grep. Confirm by eye that the changeset section and README are free of the banned words.
- [ ] **Step 5: Run the full gate** (heavy-run protocol, and rebuild `lib/` first). Expected: all green, `check:comments` 0, integration green.
- [ ] **Step 6: Commit** `docs: registry surface, 0.14 changeset section and Kubun adoption brief`.

---

## Self-review record

- **Spec coverage.** Ports: Tasks 1-3. Access and crypto: Task 4. New-surface tests: Task 5. Scopes suite and double: Task 2. Conformance runs over the registry: Task 4. Docs, changeset and brief: Task 12. The no-hacks seam is ruling 10 plus the Task 3 boundary test.
- **K-row coverage** (triage, 153 rows):

  | Task | Rows |
  | --- | --- |
  | 4 | 2 (K-reg, group-mls-conformance 702) |
  | 5 | 2 (restore 514, 541) |
  | 6 | 20 |
  | 7 | 28 |
  | 8 | 20 |
  | 9 | 23 |
  | 10 | 27 |
  | 11 | 31 |
  | **Total** | **153** |

  By source file: registry 35 = 14 + 14 + 7; restore 18 = 3 + 4 + 2 + 9; crypto 35 = 5 + 6 + 24; durable-open 31; concurrency 5; admission 5; sender-ratchet 7; access 4; recovery 2; group-mls-conformance 3; composition 1; read 1; deadlock 1; runtime-clock 1; mls-write-yield 1; encryptor 2; K-reg 1.
- **Type consistency.** These names are used identically across tasks: `TScope`, `MemoryScope`, `GroupStateSaveInfo`, `createRegistryGroupCrypto`, `createRegistryHandleAccess`, `RegistryPendingAppFrames`, `listOpened`, `completeOpened` and `StoreProbe.count`.
- **Triage diff.** A script matched every K row's start line in `b4c-test-triage.md` against this plan. It flagged only three D rows whose notes name a K target (sender-ratchet-restore 141, handle-access-composition 247, group-handle-read 114). Every K row is cited.
- **Review round 1 (Codex).** Applied:
  - the frame-epoch case now asserts that no key is consumed;
  - the world's write semantics follow SQL (lock wait, release on rollback, CAS at write time), with three new scopes cases;
  - no exported row or table seam, enforced by a leak grep;
  - `listOpened` is supplied in every store-suite run;
  - `deviceID` dropped in favour of the logger;
  - the access message is generic, and Kubun translates it.

  A re-run of the triage diff after the edits still cites every K row.
- **Pre-flight scan (12 items).** Applied:
  - real assertions in the Task 1 snippets;
  - a runtime red phase in Task 1;
  - one memory implementation in the cells module;
  - transaction-scope suite callbacks released in `afterEach`;
  - the overlay mutation check targets the guard the test pins;
  - `scope` as the field name everywhere;
  - smoke save counted as a delta;
  - the boundary regex covers dynamic `import`, `export ... from` and `require`;
  - receive-flush, lease-renewal and split `settled`/`refresh` cases;
  - the final check covers the working tree;
  - 11 registry test files in the inventory;
  - the conformance index edit listed in Task 2.

  The new Task 5 cases are new-surface tests, not K rows.
- **Proportion.** Ported bodies are cited by line range, never transcribed.
